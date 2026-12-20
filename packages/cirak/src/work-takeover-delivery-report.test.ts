import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { NodeServices } from '@effect/platform-node';
import { Effect, Layer } from 'effect';
import { Command } from 'effect/cli';
import { afterEach, expect, it, vi } from 'vitest';
import { command } from './command.ts';
import { defaults, rulesOf } from './config.ts';
import { layer as forgeLayer } from './forge.ts';
import type { Event, Lane } from './lane.ts';
import { Lean } from './lean.ts';
import { laneRef, workspace } from './local.ts';
import type { Overview } from './overview.ts';
import { Store, layer as storeLayer } from './store.ts';
import { branchOf, claim, fixed, next, say, status, type Target } from './work.ts';

const control = vi.hoisted(() => ({
  onIssue: undefined as (() => void) | undefined,
  head: (): string => '',
  branch: '',
  stop: vi.fn((_copies: readonly string[]) => 0),
}));

vi.mock('./strays.ts', async (original) => ({
  ...await original<typeof import('./strays.ts')>(),
  stopLeftIn: control.stop,
}));

vi.mock('./forge.ts', async (original) => {
  const actual = await original<typeof import('./forge.ts')>();
  const { Effect: E, Layer: L } = await import('effect');
  const unused = () => E.die('Unexpected forge operation');
  const url = 'https://example.invalid/issues/74';
  const service = actual.Forge.of({
    canonical: repo => E.succeed(repo),
    defaultBranch: () => E.succeed('main'),
    issue: () => E.sync(() => {
      control.onIssue?.();
      return { title: 'Deliver posts', body: 'Deliver each post once.', open: true, url };
    }),
    pr: () => E.sync(() => ({ url, branch: control.branch, head: control.head(), state: 'open' as const, merged: null })),
    comment: () => E.succeed({ url }),
    setLabel: () => E.void,
    openPr: unused, prFor: unused, issues: unused, closeIssue: unused,
    login: unused, reviews: unused, checkRuns: unused, merge: unused,
  });
  return { ...actual, layer: L.succeed(actual.Forge, service) };
});

const dirs: string[] = [];
afterEach(() => {
  control.onIssue = undefined;
  control.stop.mockClear();
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

const git = (cwd: string, ...args: string[]) =>
  execFileSync('git', ['-C', cwd, ...args], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();

const commit = (cwd: string, file: string, text: string) => {
  writeFileSync(join(cwd, file), text + '\n');
  git(cwd, 'add', file);
  git(cwd, 'commit', '-qm', text);
  return git(cwd, 'rev-parse', 'HEAD');
};

const repo = { owner: 'acme', name: 'delivery' };
const issue = 74;
const rules = rulesOf(defaults);
const report = { summary: 'Prevent duplicate deliveries', deviations: [], notes: [] };
const services = Layer.mergeAll(storeLayer, forgeLayer, Layer.succeed(Lean, Lean.of({ run: () => Effect.die('Unexpected agent run') })));
const run = <A, E>(effect: Effect.Effect<A, E, Store | import('./forge.ts').Forge | Lean>) =>
  Effect.runPromise(effect.pipe(Effect.provide(services)));

const append = (...events: Event[]) => run(Effect.gen(function* () {
  const store = yield* Store;
  let kept = yield* store.read(repo, issue, rules);
  for (const event of events) kept = yield* store.append(repo, issue, kept, event, rules);
  return kept;
}));

const world = async (step: 'Plan' | 'Build' | 'Fix' | 'PublishedFix') => {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'cirak-delivery-race-')));
  dirs.push(dir);
  vi.stubEnv('HOME', dir);
  vi.stubEnv('CIRAK_HOME', join(dir, '.cirak'));
  vi.stubEnv('XDG_CONFIG_HOME', join(dir, 'config'));
  vi.stubEnv('CLAUDE_CODE_SESSION_ID', undefined);
  vi.stubEnv('CODEX_THREAD_ID', undefined);
  const origin = join(dir, 'github.com', repo.owner, repo.name + '.git');
  mkdirSync(join(dir, 'github.com', repo.owner), { recursive: true });
  const root = join(dir, 'project');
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
  const remote = () => git(origin, 'rev-parse', ref);
  control.head = remote;
  control.branch = branch;
  const events: Event[] = [{ _tag: 'Triaged', doneWhen: ['Each post arrives once'] }];
  if (step !== 'Plan') events.push({ _tag: 'Planned', plan: 'Deduplicate deliveries' }, { _tag: 'PlanApproved' });
  if (step === 'Fix' || step === 'PublishedFix') {
    const accepted = commit(root, 'delivery.txt', 'initial delivery');
    git(root, 'update-ref', laneRef(issue), accepted);
    events.push({ _tag: 'Built', summary: 'Implement delivery', sha: accepted });
    if (step === 'Fix') events.push({ _tag: 'ChecksFailed', sha: accepted, output: 'Duplicate delivery' });
    else {
      git(root, 'push', '-q', 'origin', `${accepted}:${ref}`);
      events.push(
        { _tag: 'ChecksPassed', sha: accepted },
        { _tag: 'ReviewPassed', sha: accepted },
        { _tag: 'Published', pr: 91 },
        { _tag: 'CiFailed', sha: accepted, output: 'Duplicate delivery' },
      );
    }
  }
  const kept = await append(...events);
  expect(kept.lane._tag).toBe(step === 'PublishedFix' ? 'Fix' : step);
  const reportFile = join(dir, 'report.json');
  writeFileSync(reportFile, JSON.stringify({ summary: report.summary, deviations: [] }));
  return { dir, root, origin, t, branch, ref, remote, reportFile };
};

// Run the same command tree as the bin, capturing the path or JSON that a caller receives.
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

const successful = async (cwd: string, args: string[]) => {
  const result = await cli(cwd, args);
  expect(result.exit._tag, args[0]).toBe('Success');
  return result.output;
};

const workspaceArgs = (brief: string) => {
  const match = /`cirak (workspace\s+[^`]+)`/.exec(brief);
  if (!match) throw new Error('No workspace command in the assignment');
  return match[1]!.trim().split(/\s+/);
};

it('a delayed workspace command cannot interrupt or displace the replacement Build or Fix', async () => {
  for (const step of ['Build', 'Fix'] as const) {
    const w = await world(step);
    const first = await run(next(w.t, 'first-operator'));
    if (first.mover !== 'agent' || first.step !== step) throw new Error(`Expected ${step}`);
    const delayed = workspaceArgs(first.brief);
    await run(claim(w.t, 'replacement-operator', true));
    const replacement = await run(next(w.t, 'replacement-operator'));
    if (replacement.mover !== 'agent' || replacement.step !== step) throw new Error(`Expected replacement ${step}`);
    const copy = await successful(w.root, workspaceArgs(replacement.brief));
    const sha = commit(copy, 'deduplication.txt', 'replacement work');
    const before = await run(status(w.t));
    control.stop.mockClear();
    await cli(w.root, delayed);
    expect.soft(control.stop.mock.calls.flatMap(([copies]) => copies), `${step} replacement must keep running`).not.toContain(copy);
    expect.soft(await run(status(w.t)), `${step} assignment must survive`).toEqual(before);
    const completion = await cli(copy, [step === 'Build' ? 'built' : 'fixed', '--issue', String(issue), '--report-file', w.reportFile, '--attempt', replacement.attempt]);
    expect.soft(completion.exit._tag, `${step} replacement can finish in its own copy`).toBe('Success');
    const after = await run(status(w.t));
    expect.soft(after.lane._tag, step).toBe('Check');
    expect.soft(after.events.slice(before.events.length), step).toEqual([
      expect.objectContaining({ _tag: step === 'Build' ? 'Built' : 'Fixed', sha }),
    ]);
  }
}, 60000);

it('a competing push during published fix delivery leaves both changes recoverable', async () => {
  const w = await world('PublishedFix');
  const child = await run(next(w.t));
  if (child.mover !== 'agent' || child.step !== 'Fix') throw new Error('Expected published Fix');
  const place = { _tag: 'Lane', home: { issue, branch: w.branch, published: true } } as const;
  const copy = workspace(w.root, repo, issue, 'Fix', place);
  const base = w.remote();
  const fix = commit(copy, 'deduplication.txt', 'fixer change');
  const competitor = commit(w.root, 'owner.txt', 'concurrent owner change');
  expect(git(w.root, 'rev-parse', `${competitor}^`)).toBe(base);
  expect(git(copy, 'rev-parse', `${fix}^`)).toBe(base);
  let pushed = false;
  // The final issue read happens after fixed has checked the ancestry of the copy.
  control.onIssue = () => {
    control.onIssue = undefined;
    git(w.root, 'push', '-q', 'origin', `${competitor}:${w.ref}`);
    pushed = true;
  };
  await run(Effect.exit(fixed(w.t, copy, report, child.attempt)));
  expect(pushed).toBe(true);
  const containsOwner = () => git(w.origin, 'merge-base', competitor, w.remote()) === competitor;
  expect(containsOwner()).toBe(true);
  const hasFix = () => git(w.origin, 'ls-tree', '--name-only', w.ref, 'deduplication.txt') === 'deduplication.txt';
  if (!hasFix()) {
    const kept = await run(status(w.t));
    if (kept.lane._tag === 'Parked') await run(say(w.t, 'resume'));
    // Restart from the durable history. A rejected push must not trap every next at Check.
    const recovery = await run(Effect.exit(next(w.t)));
    expect(recovery._tag, 'the operator can recover after the branch diverges').toBe('Success');
    if (recovery._tag === 'Success' && !hasFix()) {
      const assignment = recovery.value;
      if (assignment.mover !== 'agent' || assignment.step !== 'Fix') throw new Error(`No way to reconcile the fix at ${assignment.step}`);
      const fresh = workspace(w.root, repo, issue, 'Fix', place);
      expect(git(fresh, 'merge-base', 'HEAD', competitor)).toBe(competitor);
      git(fresh, 'cherry-pick', fix);
      await run(fixed(w.t, fresh, report, assignment.attempt));
    }
  }
  expect(containsOwner()).toBe(true);
  expect(git(w.origin, 'show', `${w.ref}:owner.txt`)).toBe('concurrent owner change');
  expect(git(w.origin, 'show', `${w.ref}:deduplication.txt`)).toBe('fixer change');
  expect((await run(status(w.t))).lane._tag).not.toBe('Fix');
}, 60000);

it('report counts an exhausted planning edit allowance and retains its reason after resume', async () => {
  const w = await world('Plan');
  const readStatus = async () => (JSON.parse(await successful(w.root, ['status', '--issue', String(issue)])) as { lane: Lane }).lane;
  const readReport = async () => JSON.parse(await successful(w.root, ['report'])) as Overview;
  const edit = (retry: number): Event => ({ _tag: 'IssueChanged', step: 'Plan', changed: 'body', retry });
  await append(edit(1), edit(2));
  expect(await readReport()).toMatchObject({ totals: { open: 1, parked: 0 }, lanes: [{ outcome: 'open', parks: [] }] });
  await append(edit(3));
  const parked = await readStatus();
  if (parked._tag !== 'Parked') throw new Error('Three edits should park planning');
  expect.soft(await readReport()).toMatchObject({
    totals: { lanes: 1, open: 0, parked: 1 },
    lanes: [{ outcome: 'parked', parks: [parked.reason] }],
  });
  await successful(w.root, ['resume', '--issue', String(issue)]);
  expect((await readStatus())._tag).toBe('Plan');
  expect(await readReport()).toMatchObject({
    totals: { lanes: 1, open: 1, parked: 0 },
    lanes: [{ outcome: 'open', parks: [parked.reason] }],
  });
}, 60000);
