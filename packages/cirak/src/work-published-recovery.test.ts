import { execFileSync, spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { NodeServices } from '@effect/platform-node';
import { Effect, Layer } from 'effect';
import { Command } from 'effect/cli';
import { afterEach, expect, it, vi } from 'vitest';
import * as checks from './check.ts';
import { command } from './command.ts';
import { defaults, rulesOf } from './config.ts';
import { layer as forgeLayer, type Forge } from './forge.ts';
import type { Event } from './lane.ts';
import { Lean } from './lean.ts';
import { laneRef, workspace } from './local.ts';
import { Store, layer as storeLayer } from './store.ts';
import { branchOf, fixed, next, say, status, type Target } from './work.ts';

const pr = vi.hoisted(() => ({
  branch: '',
  head: (): string => '',
  state: 'open' as 'open' | 'closed' | 'merged',
}));

vi.mock('./strays.ts', async original => ({
  ...await original<typeof import('./strays.ts')>(),
  stopLeftIn: () => 0,
}));

vi.mock('./forge.ts', async original => {
  const actual = await original<typeof import('./forge.ts')>();
  const { Effect: E, Layer: L } = await import('effect');
  const unused = () => E.die('Unexpected forge operation');
  const url = 'https://example.invalid/issues/74';
  const service = actual.Forge.of({
    canonical: repo => E.succeed(repo),
    defaultBranch: () => E.succeed('main'),
    issue: () => E.succeed({ title: 'Deliver posts', body: 'Deliver each post once.', open: true, url }),
    pr: () => E.sync(() => ({
      url, branch: pr.branch, head: pr.head(), state: pr.state,
      merged: pr.state === 'merged' ? pr.head() : null,
    })),
    comment: () => E.succeed({ url }),
    setLabel: () => E.void,
    openPr: unused, prFor: unused, issues: unused, closeIssue: unused,
    login: unused, reviews: unused, checkRuns: unused, merge: unused,
  });
  return { ...actual, layer: L.succeed(actual.Forge, service) };
});

const dirs: string[] = [];
afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

const git = (cwd: string, ...args: string[]) =>
  execFileSync('git', ['-C', cwd, ...args], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();

const commit = (cwd: string, file: string, value: string) => {
  writeFileSync(join(cwd, file), value + '\n');
  git(cwd, 'add', file);
  git(cwd, 'commit', '-qm', value);
  return git(cwd, 'rev-parse', 'HEAD');
};

const repo = { owner: 'acme', name: 'delivery' };
const issue = 74;
const rules = rulesOf(defaults);
const report = { summary: 'Prevent duplicate deliveries', deviations: [], notes: [] };
const services = Layer.mergeAll(storeLayer, forgeLayer, Layer.succeed(Lean, Lean.of({
  run: () => Effect.die('Unexpected agent run'),
})));
const run = <A, E>(effect: Effect.Effect<A, E, Store | Forge | Lean>) =>
  Effect.runPromise(effect.pipe(Effect.provide(services)));
const writes = () => run(Effect.gen(function* () {
  return yield* (yield* Store).writes(repo, issue);
}));

// Each invocation reopens the project's durable ledger, as a restarted operator would.
const published = async () => {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'cirak-published-recovery-')));
  dirs.push(dir);
  vi.stubEnv('HOME', dir);
  vi.stubEnv('CIRAK_HOME', join(dir, '.cirak'));
  vi.stubEnv('XDG_CONFIG_HOME', join(dir, 'config'));
  vi.stubEnv('CLAUDE_CODE_SESSION_ID', undefined);
  vi.stubEnv('CODEX_THREAD_ID', undefined);
  const root = join(dir, 'project');
  const origin = join(dir, 'github.com', repo.owner, repo.name + '.git');
  mkdirSync(join(dir, 'github.com', repo.owner), { recursive: true });
  git(dir, 'init', '-q', '--bare', '-b', 'main', origin);
  git(dir, 'init', '-q', '-b', 'main', root);
  git(root, 'config', 'user.name', 'Test Builder');
  git(root, 'config', 'user.email', 'builder@example.invalid');
  git(root, 'config', 'commit.gpgsign', 'false');
  commit(root, 'base.txt', 'base');
  git(root, 'remote', 'add', 'origin', origin);
  git(root, 'push', '-q', 'origin', 'main');
  const t: Target = { root, repo, issue, config: defaults };
  const branch = branchOf(t);
  const ref = `refs/heads/${branch}`;
  const parent = commit(root, 'delivery.txt', 'initial delivery');
  git(root, 'update-ref', laneRef(issue), parent);
  git(root, 'push', '-q', 'origin', `${parent}:${ref}`);
  const remote = () => git(origin, 'rev-parse', ref);
  pr.state = 'open';
  pr.branch = branch;
  pr.head = remote;
  const events: Event[] = [
    { _tag: 'Triaged', doneWhen: ['Each post arrives once'] },
    { _tag: 'Planned', plan: 'Deduplicate deliveries' },
    { _tag: 'PlanApproved' },
    { _tag: 'Built', summary: 'Implement delivery', sha: parent },
    { _tag: 'ChecksPassed', sha: parent },
    { _tag: 'ReviewPassed', sha: parent },
    { _tag: 'Published', pr: 91 },
    { _tag: 'CiFailed', sha: parent, output: 'Duplicate delivery' },
  ];
  await run(Effect.gen(function* () {
    const store = yield* Store;
    let kept = yield* store.read(repo, issue, rules);
    for (const event of events) kept = yield* store.append(repo, issue, kept, event, rules);
    expect(kept.lane._tag).toBe('Fix');
  }));
  const child = await run(next(t));
  if (child.mover !== 'agent' || child.step !== 'Fix') throw new Error('Expected published Fix');
  const copy = () => workspace(root, repo, issue, 'Fix', {
    _tag: 'Lane', home: { issue, branch, published: true },
  });
  return { dir, root, origin, t, ref, parent, remote, child, copy };
};

type World = Awaited<ReturnType<typeof published>>;

// Stop at the real write boundary. The Fixed event has already been accepted in both cases.
const interrupt = async (w: World, point: 'before intent' | 'after intent') => {
  const copy = w.copy();
  const fix = commit(copy, 'deduplication.txt', 'fixer change');
  let stopped = false;
  const exit = await run(Effect.gen(function* () {
    const store = yield* Store;
    const interrupted = Store.of({
      ...store,
      wrote: (repo, issue, row) => {
        if (row.kind !== 'intent') return store.wrote(repo, issue, row);
        return Effect.gen(function* () {
          if (point === 'after intent') yield* store.wrote(repo, issue, row);
          stopped = true;
          return yield* Effect.die('Simulated interruption during delivery');
        });
      },
    });
    return yield* Effect.exit(fixed(w.t, copy, report, w.child.attempt).pipe(Effect.provideService(Store, interrupted)));
  }));
  expect(stopped).toBe(true);
  expect(exit._tag).toBe('Failure');
  const kept = await run(status(w.t));
  expect(kept.lane._tag).toBe('Check');
  expect(kept.events.at(-1)).toMatchObject({ _tag: 'Fixed', sha: fix });
  expect(w.remote()).toBe(w.parent);
  const rows = await writes();
  expect(rows.map(row => row.kind)).toEqual(point === 'after intent' ? ['intent'] : []);
  return fix;
};

const cli = async (cwd: string, args: string[]) => {
  const here = vi.spyOn(process, 'cwd').mockReturnValue(cwd);
  const output: string[] = [];
  const log = vi.spyOn(console, 'log').mockImplementation((...values: unknown[]) => { output.push(values.join(' ')); });
  try {
    const program = Command.runWith(command, { version: '0.0.0' })(args) as Effect.Effect<void, unknown, never>;
    const exit = await Effect.runPromise(Effect.exit(program.pipe(Effect.provide(NodeServices.layer))));
    return { exit, output: output.join('\n').trim() };
  } finally {
    log.mockRestore();
    here.mockRestore();
  }
};

it('reconciles an accepted fix with a rewritten PR head before checking the replacement', async () => {
  const w = await published();
  const copy = w.copy();
  const fix = commit(copy, 'deduplication.txt', 'fixer change');
  expect((await run(fixed(w.t, copy, report, w.child.attempt)))._tag).toBe('Check');
  expect(w.remote()).toBe(fix);
  expect(await writes()).toContainEqual(expect.objectContaining({ kind: 'done', answer: fix }));
  const owner = commit(w.root, 'owner.txt', 'owner change');
  expect(git(w.root, 'rev-parse', `${owner}^`)).toBe(w.parent);
  expect(git(copy, 'rev-parse', `${fix}^`)).toBe(w.parent);
  git(w.root, 'push', '-q', '--force', 'origin', `${owner}:${w.ref}`);
  const checked = vi.spyOn(checks, 'checkAt');
  let assignment = await run(next(w.t));
  const assertBoth = (root: string, sha: string) => {
    expect(git(root, 'show', `${sha}:owner.txt`)).toBe('owner change');
    expect(git(root, 'show', `${sha}:deduplication.txt`)).toBe('fixer change');
  };
  for (const [root, sha] of checked.mock.calls) assertBoth(root, sha);
  const hasFix = () => git(w.origin, 'ls-tree', '--name-only', w.ref, 'deduplication.txt') === 'deduplication.txt';
  if (!hasFix() && assignment.step === 'Parked') {
    await run(say(w.t, 'resume'));
    assignment = await run(next(w.t));
  }
  if (!hasFix()) {
    if (assignment.mover !== 'agent' || assignment.step !== 'Fix') throw new Error(`No reconciliation available at ${assignment.step}`);
    expect(assignment.brief).toContain(fix.slice(0, 7));
    const fresh = w.copy();
    expect(git(fresh, 'merge-base', 'HEAD', owner)).toBe(owner);
    git(fresh, 'merge', '--no-edit', fix);
    await run(fixed(w.t, fresh, report, assignment.attempt));
  }
  for (const [root, sha] of checked.mock.calls) assertBoth(root, sha);
  expect(git(w.origin, 'merge-base', owner, w.remote())).toBe(owner);
  assertBoth(w.origin, w.remote());
}, 60000);

it('fixed succeeds from the assigned guarded worktree and publishes its accepted commit', async () => {
  const w = await published();
  const args = ['--issue', String(issue), '--attempt', w.child.attempt];
  const placed = await cli(w.root, ['workspace', ...args, '--step', 'Fix']);
  expect(placed.exit._tag).toBe('Success');
  const copy = placed.output;
  expect(git(copy, 'rev-parse', 'HEAD')).toBe(w.parent);
  const fix = commit(copy, 'deduplication.txt', 'fixer change');
  const file = join(w.dir, 'report.json');
  writeFileSync(file, JSON.stringify({ summary: report.summary, deviations: [] }));
  const result = await cli(copy, ['fixed', ...args, '--report-file', file]);
  const kept = await run(status(w.t));
  expect.soft(result.exit._tag).toBe('Success');
  expect.soft(kept.lane._tag).toBe('Check');
  expect.soft(kept.events.filter(event => event._tag === 'Fixed')).toEqual([
    expect.objectContaining({ sha: fix }),
  ]);
  expect.soft(w.remote()).toBe(fix);
}, 60000);

it('resumed Check explains a closed PR without recreating its deleted branch before or after delivery intent', async () => {
  for (const point of ['before intent', 'after intent'] as const) {
    const w = await published();
    await interrupt(w, point);
    pr.state = 'closed';
    pr.head = () => w.parent;
    git(w.origin, 'update-ref', '-d', w.ref);
    const outcome = await run(Effect.exit(next(w.t)));
    const kept = await run(status(w.t));
    expect.soft(outcome._tag, point).toBe('Success');
    expect.soft(git(w.origin, 'for-each-ref', '--format=%(refname)', w.ref), point).toBe('');
    const lane = kept.lane;
    const reason = lane._tag === 'Parked' || lane._tag === 'Closed' ? lane.reason : '';
    expect.soft(reason, point).toMatch(/closed|no longer open|not open/i);
    expect.soft(reason, point).toMatch(/PR|pull request|#91/i);
  }
}, 60000);

it('a missing accepted commit leaves delivery recoverable without recording a competing tip', async () => {
  const w = await published();
  const fix = await interrupt(w, 'after intent');
  const recovery = join(w.dir, 'recovery');
  git(w.dir, 'clone', '-q', '--no-local', w.origin, recovery);
  expect(spawnSync('git', ['-C', recovery, 'cat-file', '-e', `${fix}^{commit}`]).status).not.toBe(0);
  expect(git(recovery, 'rev-parse', `origin/${pr.branch}`)).toBe(w.parent);
  const target = { ...w.t, root: recovery };
  const result = await run(Effect.result(next(target)));
  const kept = await run(status(target));
  const lane = kept.lane;
  const reason = result._tag === 'Failure'
    ? String(result.failure instanceof Error ? result.failure.message : result.failure)
    : lane._tag === 'Parked' ? lane.reason : '';
  expect.soft(reason).toMatch(/git|commit|object|ancestor|ancestry|merge-base|missing|unavailable|unknown revision/i);
  expect.soft(kept.events.some(event => event._tag === 'FixDiverged')).toBe(false);
  expect.soft((await writes()).some(row => row.kind === 'done')).toBe(false);
  expect.soft(w.remote()).toBe(w.parent);
  expect.soft(['Check', 'Parked']).toContain(lane._tag);
  // The original checkout still has the accepted commit. A retry there can finish the same delivery.
  if (lane._tag === 'Parked') await run(say(w.t, 'resume'));
  await run(Effect.exit(next(w.t)));
  expect(w.remote()).toBe(fix);
  expect((await run(status(w.t))).events.some(event => event._tag === 'FixDiverged')).toBe(false);
}, 60000);
