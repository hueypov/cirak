import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Effect, Layer } from 'effect';
import { afterEach, expect, it, vi } from 'vitest';
import * as checks from './check.ts';
import { defaults, rulesOf } from './config.ts';
import { Forge, type PrInfo } from './forge.ts';
import type { Event } from './lane.ts';
import { Lean } from './lean.ts';
import { laneRef, workspace } from './local.ts';
import { Store, layer as storeLayer } from './store.ts';
import { branchOf, fixed, next, record, say, status, type Next, type Target } from './work.ts';

vi.mock('./strays.ts', async original => ({
  ...await original<typeof import('./strays.ts')>(),
  stopLeftIn: () => 0,
}));

const dirs: string[] = [];
afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

const git = (cwd: string, ...args: string[]) =>
  execFileSync('git', ['-C', cwd, ...args], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();

const commit = (cwd: string, file: string, value: string) => {
  writeFileSync(join(cwd, file), `${value}\n`);
  git(cwd, 'add', file);
  git(cwd, 'commit', '-qm', value);
  return git(cwd, 'rev-parse', 'HEAD');
};

const report = { summary: 'Prevent duplicate deliveries', deviations: [], notes: [] };
const repo = { owner: 'acme', name: 'delivery' };
const issue = 74;
const rules = rulesOf(defaults);

const publishedFix = async () => {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'cirak-fix-lifetime-')));
  dirs.push(dir);
  vi.stubEnv('HOME', dir);
  vi.stubEnv('CIRAK_HOME', join(dir, '.cirak'));
  vi.stubEnv('XDG_CONFIG_HOME', join(dir, 'config'));
  vi.stubEnv('CLAUDE_CODE_SESSION_ID', undefined);
  vi.stubEnv('CODEX_THREAD_ID', undefined);
  const root = join(dir, 'project');
  const origin = join(dir, 'github.com', repo.owner, `${repo.name}.git`);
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
  const exists = () => git(origin, 'for-each-ref', '--format=%(refname)', ref) === ref;
  const url = 'https://example.invalid/pull/91';
  const pr: { state: PrInfo['state']; onIssue?: () => void } = { state: 'open' };
  const unused = () => Effect.die('Unexpected forge operation');
  const forge = Forge.of({
    canonical: name => Effect.succeed(name),
    defaultBranch: () => Effect.succeed('main'),
    issue: () => Effect.sync(() => {
      const callback = pr.onIssue;
      delete pr.onIssue;
      callback?.();
      return { title: 'Deliver posts', body: 'Deliver each post once.', open: true, url };
    }),
    pr: () => Effect.sync(() => ({
      branch, url, state: pr.state, head: exists() ? remote() : parent,
      merged: pr.state === 'merged' ? parent : null,
    })),
    comment: () => Effect.succeed({ url }),
    setLabel: () => Effect.void,
    openPr: unused, prFor: unused, issues: unused, closeIssue: unused,
    login: unused, reviews: unused, checkRuns: unused, merge: unused,
  });
  const services = Layer.mergeAll(storeLayer, Layer.succeed(Forge, forge), Layer.succeed(Lean, Lean.of({
    run: () => Effect.die('Unexpected agent run'),
  })));
  const run = <A, E>(effect: Effect.Effect<A, E, Store | Forge | Lean>) =>
    Effect.runPromise(effect.pipe(Effect.provide(services)));
  const append = (events: Event[]) => run(Effect.gen(function* () {
    const store = yield* Store;
    let kept = yield* store.read(repo, issue, rules);
    for (const event of events) kept = yield* store.append(repo, issue, kept, event, rules);
    return kept;
  }));
  await append([
    { _tag: 'Triaged', doneWhen: ['Each post arrives once'] },
    { _tag: 'Planned', plan: 'Deduplicate deliveries' },
    { _tag: 'PlanApproved' },
    { _tag: 'Built', summary: 'Implement delivery', sha: parent },
    { _tag: 'ChecksPassed', sha: parent },
    { _tag: 'ReviewPassed', sha: parent },
    { _tag: 'Published', pr: 91 },
    { _tag: 'CiFailed', sha: parent, output: 'Duplicate delivery' },
  ]);
  const child = await run(next(t));
  if (child.mover !== 'agent' || child.step !== 'Fix') throw new Error('Expected published Fix');
  const copy = () => workspace(root, repo, issue, 'Fix', {
    _tag: 'Lane', home: { issue, branch, published: true },
  });
  const at = copy();
  const fix = commit(at, 'deduplication.txt', 'fixer change');
  expect(git(at, 'rev-parse', `${fix}^`)).toBe(parent);
  const finish = () => run(fixed(t, at, report, child.attempt));
  // Reopen the ledger at the boundary between accepting Fixed and sending its push.
  const interrupt = async () => {
    const kept = await append([{ _tag: 'Fixed', sha: fix, summary: report.summary }]);
    expect(kept.lane._tag).toBe('Check');
    expect(remote()).toBe(parent);
  };
  const rewrite = () => {
    const owner = commit(root, 'owner.txt', 'owner change');
    expect(git(root, 'rev-parse', `${owner}^`)).toBe(parent);
    git(root, 'push', '-q', '--force', 'origin', `${owner}:${ref}`);
    expect(remote()).toBe(owner);
    return owner;
  };
  const closeAndPark = async () => {
    pr.state = 'closed';
    expect((await run(next(t))).step).toBe('Parked');
    expect((await run(status(t))).lane).toMatchObject({ _tag: 'Parked', from: { _tag: 'Check' } });
    pr.state = 'open';
  };
  return { root, origin, ref, t, pr, parent, fix, remote, exists, run, finish, interrupt, rewrite, closeAndPark, copy };
};

type World = Awaited<ReturnType<typeof publishedFix>>;

const assertBoth = (root: string, sha: string) => {
  expect(git(root, 'ls-tree', '--name-only', sha)).toContain('deduplication.txt');
  expect(git(root, 'show', `${sha}:deduplication.txt`)).toBe('fixer change');
  expect(git(root, 'show', `${sha}:owner.txt`)).toBe('owner change');
};

// A clean automatic integration and an explicit assignment to reconcile are both safe.
const reconcile = async (w: World, owner: string, assignment: Next) => {
  const delivered = () => git(w.origin, 'ls-tree', '--name-only', w.ref, 'deduplication.txt') === 'deduplication.txt';
  if (!delivered() && assignment.step === 'Parked') {
    await w.run(say(w.t, 'resume'));
    assignment = await w.run(next(w.t));
  }
  if (!delivered()) {
    if (assignment.mover !== 'agent' || assignment.step !== 'Fix') throw new Error(`Missing reconciliation at ${assignment.step}`);
    expect(assignment.brief).toContain(w.fix.slice(0, 7));
    const fresh = w.copy();
    expect(git(fresh, 'merge-base', 'HEAD', owner)).toBe(owner);
    git(fresh, 'merge', '--no-edit', w.fix);
    await w.run(fixed(w.t, fresh, report, assignment.attempt));
  }
  expect(git(w.origin, 'merge-base', owner, w.remote())).toBe(owner);
  assertBoth(w.origin, w.remote());
};

it('reconciles a sibling pushed during green checks before checking the replacement head', async () => {
  const w = await publishedFix();
  await w.finish();
  expect(w.remote()).toBe(w.fix);
  let owner = '';
  const checked = vi.spyOn(checks, 'checkAt').mockImplementation((_root, sha) => {
    if (!owner) {
      expect(sha).toBe(w.fix);
      owner = w.rewrite();
      return { _tag: 'Green', ran: ['delivery'] };
    }
    return { _tag: 'Broken', why: 'Stop after observing the replacement head' };
  });
  const assignment = await w.run(next(w.t));
  expect(owner).not.toBe('');
  for (const [root, sha] of checked.mock.calls.slice(1)) assertBoth(root, sha);
  await reconcile(w, owner, assignment);
  for (const [root, sha] of checked.mock.calls.slice(1)) assertBoth(root, sha);
}, 60000);

it('resume --recheck retains both an undelivered fix and a parked reconciliation', async () => {
  for (const parkedAt of ['Check', 'Fix'] as const) {
    const w = await publishedFix();
    await w.interrupt();
    await w.closeAndPark();
    const owner = w.rewrite();
    const checked = vi.spyOn(checks, 'checkAt').mockReturnValue({ _tag: 'Broken', why: 'Stop at checks' });
    if (parkedAt === 'Fix') {
      await w.run(say(w.t, 'resume'));
      const task = await w.run(next(w.t));
      if (task.mover !== 'agent' || task.step !== 'Fix') throw new Error('Expected a reconciliation assignment');
      expect(task.brief).toContain(w.fix.slice(0, 7));
      await w.run(record(w.t, 'Fix', { _tag: 'Stuck', reason: 'Need owner guidance' }, task.attempt));
      expect((await w.run(status(w.t))).lane).toMatchObject({ _tag: 'Parked', from: { _tag: 'Fix' } });
    }
    await w.run(say(w.t, 'recheck'));
    const assignment = await w.run(next(w.t));
    for (const [root, sha] of checked.mock.calls) assertBoth(root, sha);
    await reconcile(w, owner, assignment);
    for (const [root, sha] of checked.mock.calls) assertBoth(root, sha);
    checked.mockRestore();
  }
}, 60000);

it('resuming a reopened PR fast-forwards its unchanged parent to the accepted fix without divergence', async () => {
  const w = await publishedFix();
  await w.interrupt();
  await w.closeAndPark();
  expect(w.remote()).toBe(w.parent);
  const checked = vi.spyOn(checks, 'checkAt').mockReturnValue({ _tag: 'Broken', why: 'Stop at checks' });
  await w.run(say(w.t, 'resume'));
  const assignment = await w.run(next(w.t));
  const kept = await w.run(status(w.t));
  expect.soft(kept.events.some(event => event._tag === 'FixDiverged')).toBe(false);
  expect.soft(assignment.step).not.toBe('Fix');
  expect.soft(w.remote()).toBe(w.fix);
  expect(checked.mock.calls.map(([, sha]) => sha)).toEqual([w.fix]);
}, 60000);

it('initial fix delivery explains a closed or merged PR and leaves its deleted branch absent', async () => {
  for (const state of ['closed', 'merged'] as const) {
    const w = await publishedFix();
    let deleted = false;
    w.pr.onIssue = () => {
      w.pr.state = state;
      git(w.origin, 'update-ref', '-d', w.ref);
      deleted = !w.exists();
    };
    await w.run(Effect.exit(fixedDuringVerification(w)));
    expect(deleted).toBe(true);
    expect.soft(w.exists(), state).toBe(false);
    let kept = await w.run(status(w.t));
    if (kept.lane._tag === 'Check') {
      await w.run(Effect.exit(next(w.t)));
      kept = await w.run(status(w.t));
    }
    expect.soft(w.exists(), state).toBe(false);
    const lane = kept.lane;
    if (state === 'merged' && lane._tag === 'Done') {
      expect(lane.pr).toBe(91);
    } else {
      const reason = lane._tag === 'Closed' || lane._tag === 'Parked' ? lane.reason : '';
      expect.soft(reason, state).toMatch(/PR|pull request|#91/i);
      expect.soft(reason, state).toMatch(state === 'closed' ? /closed|no longer open|not open/i : /merged|no longer open|not open/i);
    }
  }
}, 60000);

function fixedDuringVerification(w: World) {
  return Effect.tryPromise(() => w.finish());
}
