import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import * as MemoryLedger from '@kalfa/ledger/memory';
import { Effect, Layer } from 'effect';
import { afterEach, expect, it, vi } from 'vitest';
import * as checks from './check.ts';
import { defaults, rulesOf } from './config.ts';
import { Forge, type PrInfo } from './forge.ts';
import type { Event } from './lane.ts';
import { Lean } from './lean.ts';
import { laneRef, workspace } from './local.ts';
import { Store, testLayer } from './store.ts';
import { branchOf, claim, fixed, next, type Target } from './work.ts';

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
  writeFileSync(join(cwd, file), value + '\n');
  git(cwd, 'add', file);
  git(cwd, 'commit', '-qm', value);
  return git(cwd, 'rev-parse', 'HEAD');
};

const repo = { owner: 'acme', name: 'delivery' };
const issue = 74;
const report = { summary: 'Prevent duplicate deliveries', deviations: [], notes: [] };

const world = async (writer = false) => {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'cirak-delivery-boundary-')));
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
  mkdirSync(join(root, 'src'));
  commit(root, 'src/posts.ts', 'export const post = () => 1;');
  git(root, 'remote', 'add', 'origin', origin);
  git(root, 'push', '-q', 'origin', 'main');
  const parent = commit(root, 'src/accepted.test.ts', 'export const accepted = true;');
  git(root, 'update-ref', laneRef(issue), parent);
  const runner = join(dir, 'report.mjs');
  if (writer) writeFileSync(runner, `
    import { readdirSync, readFileSync, writeFileSync } from 'node:fs';
    import { resolve } from 'node:path';
    const testResults = readdirSync('src').filter(f => f.endsWith('.test.ts')).map(f => {
      const name = resolve('src', f);
      const text = readFileSync(name, 'utf8');
      const assertionResults = [...text.matchAll(/it\\("([^"]+)"/g)].map(([, title]) => ({
        title, fullName: title, ancestorTitles: [], status: 'failed',
        failureMessages: ['AssertionError: expected 1 to be 2']
      }));
      return { name, message: '', status: assertionResults.length ? 'failed' : 'passed', assertionResults };
    });
    writeFileSync(process.argv[2], JSON.stringify({ testResults }));
    process.exitCode = 1;
  `);
  const t: Target = { root, repo, issue, config: writer ? {
    ...defaults, rounds: 4, within: 60,
    tests: { includes: ['**/*.test.ts'], run: ['node', runner, '{out}'] },
    mutation: { ...defaults.mutation, on: false },
    checks: [{ name: 'local', run: ['true'] }],
  } : defaults };
  const rules = rulesOf(t.config);
  const branch = branchOf(t);
  const ref = `refs/heads/${branch}`;
  if (!writer) git(root, 'push', '-q', 'origin', `${parent}:${ref}`);
  const exists = () => git(origin, 'for-each-ref', '--format=%(refname)', ref) === ref;
  const remote = () => git(origin, 'rev-parse', ref);
  const hooks: {
    state: PrInfo['state'];
    intent?: () => void;
    issueRead?: () => Promise<void>;
  } = { state: 'open' };
  const url = 'https://example.invalid/pull/91';
  const unused = () => Effect.die('Unexpected forge operation');
  const forge = Forge.of({
    canonical: name => Effect.succeed(name),
    defaultBranch: () => Effect.succeed('main'),
    issue: () => Effect.promise(async () => {
      const callback = hooks.issueRead;
      delete hooks.issueRead;
      await callback?.();
      return { title: 'Deliver posts', body: 'Deliver each post once.', open: true, url };
    }),
    pr: () => Effect.sync(() => ({
      branch, url, state: hooks.state, head: exists() ? remote() : parent,
      merged: hooks.state === 'merged' ? parent : null,
    })),
    comment: () => Effect.succeed({ url }), setLabel: () => Effect.void,
    openPr: unused, prFor: unused, issues: unused, closeIssue: unused,
    login: unused, reviews: unused, checkRuns: unused, merge: unused,
  });
  const underlying = await Effect.runPromise(Effect.gen(function* () {
    return yield* Store;
  }).pipe(Effect.provide(testLayer.pipe(Layer.provide(MemoryLedger.layer())))));
  const store = Store.of({
    ...underlying,
    wrote: (r, n, row) => underlying.wrote(r, n, row).pipe(Effect.tap(() => Effect.sync(() => {
      if (row.kind !== 'intent') return;
      const callback = hooks.intent;
      delete hooks.intent;
      callback?.();
    }))),
  });
  const silent = Lean.of({ run: () => Effect.die('Unexpected agent run') });
  const run = <A, E>(effect: Effect.Effect<A, E, Store | Forge | Lean>, lean = silent) =>
    Effect.runPromise(effect.pipe(Effect.provideService(Store, store), Effect.provideService(Forge, forge), Effect.provideService(Lean, lean)));
  const read = () => run(store.read(repo, issue, rules));
  const append = async (...events: Event[]) => {
    let kept = await read();
    for (const event of events) kept = await run(store.append(repo, issue, kept, event, rules));
    return kept;
  };
  const copy = () => workspace(root, repo, issue, 'Fix', {
    _tag: 'Lane', home: { issue, branch, published: !writer },
  });
  await append({ _tag: 'Triaged', doneWhen: ['Each post arrives once'] });
  return { dir, root, origin, parent, t, branch, ref, hooks, remote, exists, store, run, read, append, copy };
};

const published = async () => {
  const w = await world();
  await w.append(
    { _tag: 'Planned', plan: 'Deduplicate deliveries' },
    { _tag: 'PlanApproved' },
    { _tag: 'Built', summary: 'Implement delivery', sha: w.parent },
    { _tag: 'ChecksPassed', sha: w.parent },
    { _tag: 'ReviewPassed', sha: w.parent },
    { _tag: 'Published', pr: 91 },
    { _tag: 'CiFailed', sha: w.parent, output: 'Duplicate delivery' },
  );
  const child = await w.run(next(w.t));
  if (child.mover !== 'agent' || child.step !== 'Fix') throw new Error('Expected published Fix');
  const at = w.copy();
  const fix = commit(at, 'deduplication.txt', 'accepted fix');
  expect(git(at, 'rev-parse', `${fix}^`)).toBe(w.parent);
  const finish = () => fixed(w.t, at, report, child.attempt);
  const interrupt = async () => {
    const kept = await w.append({ _tag: 'Fixed', sha: fix, summary: report.summary });
    expect(kept.lane._tag).toBe('Check');
    expect(w.remote()).toBe(w.parent);
  };
  return { ...w, fix, finish, interrupt };
};

type Published = Awaited<ReturnType<typeof published>>;

it('retains the accepted fix when a sibling replaces the PR during red checks', async () => {
  const w = await published();
  await w.run(w.finish());
  expect(w.remote()).toBe(w.fix);
  let owner = '';
  const checked = vi.spyOn(checks, 'checkAt').mockImplementation((_root, sha) => {
    if (!owner) {
      expect(sha).toBe(w.fix);
      owner = commit(w.root, 'owner.txt', 'owner change');
      expect(git(w.root, 'rev-parse', `${owner}^`)).toBe(w.parent);
      git(w.root, 'push', '-q', '--force', 'origin', `${owner}:${w.ref}`);
      return { _tag: 'Red', name: 'delivery', output: 'Delivery check failed' };
    }
    return { _tag: 'Broken', why: 'Stop after observing the next checked commit' };
  });
  let assignment = await w.run(next(w.t));
  expect(owner).not.toBe('');
  const hasFix = (cwd: string, sha: string) =>
    git(cwd, 'ls-tree', '--name-only', sha, 'deduplication.txt') === 'deduplication.txt';
  const both = (cwd: string, sha: string) => {
    expect(git(cwd, 'show', `${sha}:owner.txt`)).toBe('owner change');
    expect(git(cwd, 'show', `${sha}:deduplication.txt`)).toBe('accepted fix');
  };
  const explicit = async () => {
    const lane = (await w.read()).lane;
    if (lane._tag === 'Parked') {
      expect(lane.reason).toMatch(/reconcil|diverg|previous fix|accepted fix|branch.*(?:changed|moved|rewrit)|merge.*fix/i);
      return true;
    }
    return assignment.mover === 'agent' && assignment.step === 'Fix' &&
      assignment.brief.includes(w.fix.slice(0, 7)) && /merge|reconcil|preserv|integrat/i.test(assignment.brief);
  };
  if (!hasFix(w.origin, w.remote()) && !(await explicit())) {
    // Follow an ordinary assignment literally. It can repair the failing check without knowing F exists.
    if (assignment.mover !== 'agent' || assignment.step !== 'Fix') throw new Error('No recovery for the missing fix');
    const fresh = w.copy();
    commit(fresh, 'check-repair.txt', 'repair the failed check');
    await w.run(Effect.exit(fixed(w.t, fresh, report, assignment.attempt)));
    if ((await w.read()).lane._tag === 'Check') assignment = await w.run(next(w.t));
    else if ((await w.read()).lane._tag === 'Fix') assignment = await w.run(next(w.t));
  }
  for (const [cwd, sha] of checked.mock.calls.slice(1)) both(cwd, sha);
  expect(git(w.origin, 'show', `${w.ref}:owner.txt`)).toBe('owner change');
  if (hasFix(w.origin, w.remote())) both(w.origin, w.remote());
  else expect(await explicit(), 'Missing fix must remain an explicit reconciliation obligation').toBe(true);
}, 60000);

const deleteAtIntent = async (w: Published, state: 'closed' | 'merged', resumed: boolean) => {
  if (resumed) await w.interrupt();
  let deleted = false;
  w.hooks.intent = () => {
    expect(w.hooks.state).toBe('open');
    expect(w.remote()).toBe(w.parent);
    w.hooks.state = state;
    git(w.origin, 'update-ref', '-d', w.ref);
    deleted = !w.exists();
  };
  const checked = vi.spyOn(checks, 'checkAt').mockReturnValue({ _tag: 'Broken', why: 'Unexpected checks after PR closure' });
  if (resumed) await w.run(Effect.exit(next(w.t)));
  else await w.run(Effect.exit(w.finish()));
  expect(deleted).toBe(true);
  expect.soft(w.exists(), `${state} branch after delivery`).toBe(false);
  if ((await w.read()).lane._tag === 'Check') await w.run(Effect.exit(next(w.t)));
  expect.soft(w.exists(), `${state} branch after recovery`).toBe(false);
  const lane = (await w.read()).lane;
  if (state === 'merged' && lane._tag === 'Done') expect(lane.pr).toBe(91);
  else {
    const reason = lane._tag === 'Closed' || lane._tag === 'Parked' ? lane.reason : '';
    expect.soft(reason).toMatch(/PR|pull request|#91/i);
    expect.soft(reason).toMatch(state === 'closed' ? /clos|no longer open|not open/i : /merg|no longer open|not open/i);
  }
  checked.mockRestore();
};

it('resumed delivery leaves the PR branch deleted when the PR closes during intent recording', async () => {
  await deleteAtIntent(await published(), 'closed', true);
}, 60000);

it('initial fix delivery respects closure or merge during intent recording', async () => {
  for (const state of ['closed', 'merged'] as const) await deleteAtIntent(await published(), state, false);
}, 60000);

it('shallow recovery never mistakes a hidden descendant for a competing fix', async () => {
  for (const pending of [false, true]) {
    const w = await published();
    if (pending) await w.interrupt();
    else await w.run(w.finish());
    // Keep F independently available. Create H outside the checkout so its depth-one fetch has a real boundary.
    git(w.root, 'push', '-q', 'origin', `${w.fix}:refs/heads/accepted`);
    const full = join(w.dir, 'full');
    git(w.dir, 'clone', '-q', '-b', 'accepted', w.origin, full);
    git(full, 'config', 'user.name', 'Owner');
    git(full, 'config', 'user.email', 'owner@example.invalid');
    const head = commit(full, 'owner.txt', 'later owner work');
    git(full, 'push', '-q', 'origin', `${head}:${w.ref}`);
    expect(git(full, 'merge-base', w.fix, head)).toBe(w.fix);
    git(w.root, 'update-ref', 'refs/heads/accepted', w.fix);
    git(w.root, 'fetch', '-q', '--depth=1', 'origin', `+${w.ref}:${laneRef(issue)}`);
    expect(git(w.root, 'rev-parse', '--is-shallow-repository')).toBe('true');
    expect(git(w.root, 'cat-file', '-t', w.fix)).toBe('commit');
    expect(git(w.root, 'rev-list', '--parents', '-1', head)).toBe(head);
    const checked = vi.spyOn(checks, 'checkAt').mockReturnValue({ _tag: 'Broken', why: 'Stop after observing the recovered head' });
    const outcome = await w.run(Effect.result(next(w.t)));
    const kept = await w.read();
    const rows = await w.run(w.store.writes(repo, issue));
    expect.soft(kept.events.filter(e => e._tag === 'FixDiverged')).toEqual([]);
    expect.soft(rows.filter(r => r.kind === 'done' && r.answer === head)).toEqual([]);
    expect(w.remote()).toBe(head);
    if (checked.mock.calls.length) {
      expect(checked.mock.calls.map(([, sha]) => sha)).toEqual([head]);
    } else {
      const explanation = outcome._tag === 'Failure' ? String(outcome.failure) :
        kept.lane._tag === 'Parked' ? kept.lane.reason : '';
      expect.soft(explanation).toMatch(/shallow|ancestr|history|deepen|unshallow|cannot determine|could not determine/i);
    }
    checked.mockRestore();
  }
}, 60000);

it('a takeover during findings verification leaves the winning tests on the lane and in the fixer copy', async () => {
  const w = await world(true);
  const property = { id: 'p1', when: 'a post is submitted', result: 'it arrives once', why: 'duplicates are visible', behavior: 'new' as const, code: [] };
  const start = await w.append(
    { _tag: 'Planned', plan: 'Deliver posts once', properties: [property] },
    { _tag: 'PlanApproved' },
    { _tag: 'TestsWritten', sha: w.parent, files: ['src/accepted.test.ts'], checked: [{ property: 'p1', result: 'red' }] },
    { _tag: 'Built', summary: 'Implement posting' },
    { _tag: 'ChecksPassed', sha: w.parent },
    { _tag: 'ReviewFailed', sha: w.parent, findings: ['[bug] Duplicate posts reach the queue'] },
  );
  expect(start.lane._tag).toBe('TestFindings');
  const draft = (mark: string) => {
    const path = `src/${mark}.test.ts`;
    const name = `${mark} prevents duplicate posts`;
    return {
      files: [{ path, text: `import { it, expect } from 'vitest';\nit("${name}", () => expect(1).toBe(2));\n` }],
      answers: [{ property: 'p1', kind: 'test', file: path, name, why: null }],
      plants: [], gaps: [],
    };
  };
  const writer = (mark: string, onDraft?: () => void) => Lean.of({
    run: () => Effect.sync(() => {
      onDraft?.();
      return { session: mark, form: draft(mark), usd: 0.01, usage: { input: 10, output: 2, cacheRead: 0, cacheWrite: 0 } };
    }),
  });
  const tip = () => git(w.root, 'rev-parse', laneRef(issue));
  let winner = '';
  const losing = writer('losing', () => {
    // Suspend the old operator's final read until its replacement has accepted a different commit.
    w.hooks.issueRead = async () => {
      await w.run(claim(w.t, 'replacement', true));
      const assignment = await w.run(next(w.t, 'replacement'), writer('winning'));
      expect(assignment.step).toBe('Fix');
      const accepted = (await w.read()).events.at(-1);
      if (accepted?._tag !== 'TestsWritten') throw new Error('Replacement did not accept its tests');
      expect(accepted.files).toContain('src/winning.test.ts');
      winner = accepted.sha;
      expect(tip()).toBe(winner);
    };
  });
  await w.run(Effect.exit(next(w.t, 'original')), losing);
  expect(winner).not.toBe('');
  const kept = await w.read();
  expect(kept.events.slice(start.events.length).filter(e => e._tag === 'TestsWritten')).toHaveLength(1);
  expect(kept.lane).toMatchObject({ _tag: 'Fix', problem: { tests: { sha: winner, files: ['src/winning.test.ts'] } } });
  expect.soft(tip()).toBe(winner);
  const copy = w.copy();
  expect.soft(git(copy, 'rev-parse', 'HEAD')).toBe(winner);
  const files = git(copy, 'ls-tree', '-r', '--name-only', 'HEAD').split('\n');
  expect.soft(files).toContain('src/winning.test.ts');
  expect.soft(files).not.toContain('src/losing.test.ts');
}, 60000);
