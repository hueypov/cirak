import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { NodeServices } from '@effect/platform-node';
import { Cause, Effect, Layer } from 'effect';
import { Command } from 'effect/cli';
import { afterEach, expect, it, vi } from 'vitest';
import { command } from './command.ts';
import { defaults, rulesOf } from './config.ts';
import { Forge, type PrInfo } from './forge.ts';
import type { Event, Lane } from './lane.ts';
import { Lean } from './lean.ts';
import { laneRef, workspace } from './local.ts';
import { reviewForm } from './review.ts';
import { Store, layer as storeLayer } from './store.ts';
import { branchOf, built, claim, fixed, next, status, type Target } from './work.ts';

const live = vi.hoisted(() => ({ forge: undefined as import('./forge.ts').Forge['Service'] | undefined }));
vi.mock('./forge.ts', async original => {
  const actual = await original<typeof import('./forge.ts')>();
  const { Effect: E, Layer: L } = await import('effect');
  return { ...actual, layer: L.effect(actual.Forge, E.sync(() => live.forge!)) };
});
vi.mock('./strays.ts', async original => ({
  ...await original<typeof import('./strays.ts')>(), stopLeftIn: () => 0,
}));

const dirs: string[] = [];
afterEach(() => {
  live.forge = undefined;
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

const repo = { owner: 'acme', name: 'delivery' };
const issue = 74;
const report = { summary: 'Prevent duplicate posts', deviations: [], notes: [] };
const git = (cwd: string, ...args: string[]) => execFileSync('git', ['-C', cwd, ...args], {
  encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'],
}).trim();
const commit = (cwd: string, path: string, text: string) => {
  writeFileSync(join(cwd, path), text + '\n');
  git(cwd, 'add', path);
  git(cwd, 'commit', '-qm', text);
  return git(cwd, 'rev-parse', 'HEAD');
};

const reporter = String.raw`
import { readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
const testResults = readdirSync('src').filter(f => f.endsWith('.test.ts')).map(f => {
  const name = resolve('src', f);
  const text = readFileSync(name, 'utf8');
  const assertionResults = [...text.matchAll(/it\("([^"]+)"/g)].map(([, title]) => ({
    title, fullName: title, ancestorTitles: [], status: 'failed',
    failureMessages: ['AssertionError: expected 2 to be 1']
  }));
  return { name, message: '', status: 'failed', assertionResults };
});
writeFileSync(process.argv[2], JSON.stringify({ testResults }));
process.exitCode = 1;
`;

const draft = (mark: string) => {
  const path = `src/${mark}.test.ts`;
  const name = `${mark} delivers a post once`;
  return {
    files: [{ path, text: `import { it, expect } from 'vitest';\nimport { post } from './posts';\nit("${name}", () => expect(post()).toBe(1));\n` }],
    answers: [{ property: 'p1', kind: 'test', file: path, name, why: null }],
    plants: [], gaps: [],
  };
};
const failedReview = {
  rows: [{ id: 'c1', grade: 'fail', where: [], says: 'Posting sends two copies.', limit: null }],
  findings: [{ kind: 'code', source: 'criterion', ref: 'c1', file: null,
    fault: 'Posting sends two copies', at: { file: 'src/posts.ts', first: 1, last: 1 },
    proof: 'post returns 2', wants: 'Deliver one copy', seen: 'read', blocking: true }],
  skipped: [], gaps: [],
};
const agent = (mark: string, onDraft = () => {}) => Lean.of({
  run: ask => Effect.sync(() => {
    const review = ask.form === reviewForm;
    if (!review) onDraft();
    return { session: mark, form: review ? failedReview : draft(mark), usd: 0.01,
      usage: { input: 10, output: 2, cacheRead: 0, cacheWrite: 0 } };
  }),
});

const world = async () => {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'cirak-accepted-work-')));
  dirs.push(dir);
  vi.stubEnv('HOME', dir);
  vi.stubEnv('CIRAK_HOME', join(dir, '.cirak'));
  vi.stubEnv('XDG_CONFIG_HOME', join(dir, 'config'));
  vi.stubEnv('CLAUDE_CODE_SESSION_ID', undefined);
  vi.stubEnv('CODEX_THREAD_ID', undefined);
  const origin = join(dir, 'github.com', repo.owner, `${repo.name}.git`);
  mkdirSync(join(dir, 'github.com', repo.owner), { recursive: true });
  const root = join(dir, 'project');
  git(dir, 'init', '-q', '--bare', '-b', 'main', origin);
  git(dir, 'init', '-q', '-b', 'main', root);
  git(root, 'config', 'user.name', 'Test Builder');
  git(root, 'config', 'user.email', 'builder@example.invalid');
  git(root, 'config', 'commit.gpgsign', 'false');
  mkdirSync(join(root, 'src'));
  const base = commit(root, 'src/posts.ts', 'export const post = () => 0;');
  git(root, 'remote', 'add', 'origin', origin);
  git(root, 'push', '-q', 'origin', 'main');
  const runner = join(dir, 'report.mjs');
  writeFileSync(runner, reporter);
  const t: Target = { root, repo, issue, config: {
    ...defaults, rounds: 4, within: 60,
    tests: { includes: ['**/*.test.ts'], run: ['node', runner, '{out}'] },
    mutation: { ...defaults.mutation, on: false },
    checks: [{ name: 'local', run: ['true'] }],
  } };
  const rules = rulesOf(t.config);
  const branch = branchOf(t);
  const ref = `refs/heads/${branch}`;
  const remote = () => git(origin, 'rev-parse', ref);
  const exists = () => git(origin, 'for-each-ref', '--format=%(refname)', ref) === ref;
  const tip = () => git(root, 'rev-parse', laneRef(issue));
  const info = { title: 'Deliver posts', body: 'Deliver each post once.', open: true, url: 'https://example.invalid/issues/74' };
  const pr: { state: PrInfo['state']; head: string; reads: number } = { state: 'open', head: base, reads: 0 };
  const unused = () => Effect.die('Unexpected forge operation');
  const forge = Forge.of({
    canonical: name => Effect.succeed(name), defaultBranch: () => Effect.succeed('main'),
    issue: () => Effect.sync(() => { pr.reads++; return { ...info }; }),
    pr: () => Effect.sync(() => ({ branch, url: 'https://example.invalid/pull/91', state: pr.state,
      head: exists() ? remote() : pr.head, merged: pr.state === 'merged' ? pr.head : null })),
    comment: () => Effect.succeed({ url: info.url }), setLabel: () => Effect.void,
    openPr: unused, prFor: unused, issues: unused, closeIssue: unused,
    login: unused, reviews: unused, checkRuns: unused, merge: unused,
  });
  live.forge = forge;
  const silent = Lean.of({ run: () => Effect.die('Unexpected agent run') });
  const run = <A, E>(effect: Effect.Effect<A, E, Store | Forge | Lean>, lean = silent) =>
    Effect.runPromise(effect.pipe(Effect.provideService(Forge, forge), Effect.provideService(Lean, lean), Effect.provide(storeLayer)));
  const read = () => run(status(t));
  const append = (...events: Event[]) => run(Effect.gen(function* () {
    const store = yield* Store;
    let kept = yield* store.read(repo, issue, rules);
    for (const event of events) kept = yield* store.append(repo, issue, kept, event, rules);
    return kept;
  }));
  await append(
    { _tag: 'Triaged', doneWhen: ['Each post arrives once'] },
    { _tag: 'Planned', plan: 'Deliver posts once' },
    { _tag: 'PlanApproved' },
  );
  const seed = async (published: boolean, findings: boolean) => {
    const sha = commit(root, 'src/posts.ts', 'export const post = () => 2;');
    git(root, 'update-ref', laneRef(issue), sha);
    if (published) {
      git(root, 'push', '-q', 'origin', `${sha}:${ref}`);
      pr.head = sha;
    }
    await append({ _tag: 'Built', summary: 'Implement posting', sha });
    if (published) {
      await append({ _tag: 'ChecksPassed', sha }, { _tag: 'ReviewPassed', sha }, { _tag: 'Published', pr: 91 });
      if (findings) {
        const changed = commit(root, 'owner.txt', 'Owner update before review');
        git(root, 'push', '-q', 'origin', `${changed}:${ref}`);
        pr.head = changed;
        await append({ _tag: 'HeadMoved', sha: changed });
      } else {
        await append({ _tag: 'CiFailed', sha, output: 'Duplicate delivery' });
      }
    }
    if (findings) {
      const head = published ? remote() : sha;
      await append({ _tag: 'ChecksPassed', sha: head },
        { _tag: 'ReviewFailed', sha: head, findings: ['[bug] Duplicate posts reach the queue'] });
      expect((await read()).lane._tag).toBe('TestFindings');
    }
    return sha;
  };
  const copy = async (step: 'Build' | 'Fix', published = false) => {
    const kept = await read();
    return workspace(root, repo, issue, step, step === 'Build' ? { _tag: 'Default' }
      : { _tag: 'Lane', home: { issue, branch, published } }, kept.revision);
  };
  return { root, origin, t, ref, remote, exists, tip, info, pr, run, read, seed, copy };
};

type World = Awaited<ReturnType<typeof world>>;
const acceptedTests = async (w: World, mark: string) => {
  const kept = await w.read();
  const written = kept.events.filter(e => e._tag === 'TestsWritten');
  expect(written).toHaveLength(1);
  const accepted = written[0]!;
  expect(accepted.files).toContain(`src/${mark}.test.ts`);
  expect(kept.lane).toMatchObject({ _tag: 'Fix', problem: { tests: { sha: accepted.sha, files: accepted.files } } });
  return accepted.sha;
};

const runWorkspace = async (root: string, message: string) => {
  const match = /`cirak (workspace\s+[^`]+)`/.exec(message);
  if (!match) throw new Error('Missing workspace command in fixer assignment');
  const args = match[1]!.trim().split(/\s+/);
  const here = vi.spyOn(process, 'cwd').mockReturnValue(root);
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

it('a takeover after the last lease read preserves the winning findings commit and fixer files', async () => {
  const w = await world();
  await w.seed(false, true);
  let drafted = false;
  let replaced = false;
  let winner = '';
  const original = Effect.gen(function* () {
    const store = yield* Store;
    const delayed = Store.of({ ...store,
      // Return the lease snapshot already read by the original invocation. The replacement
      // runs before that invocation can act on its successful ownership check.
      lease: (r, n) => store.lease(r, n).pipe(Effect.tap(() => Effect.promise(async () => {
        if (!drafted || replaced) return;
        replaced = true;
        await w.run(claim(w.t, 'replacement', true));
        const assignment = await w.run(next(w.t, 'replacement'), agent('winning'));
        expect(assignment.step).toBe('Fix');
        winner = await acceptedTests(w, 'winning');
        expect(w.tip()).toBe(winner);
      }))),
    });
    return yield* next(w.t).pipe(Effect.provideService(Store, delayed));
  });
  await w.run(Effect.exit(original), agent('losing', () => { drafted = true; }));
  expect(replaced).toBe(true);
  expect(winner).not.toBe('');
  expect(await acceptedTests(w, 'winning')).toBe(winner);
  expect.soft(w.tip()).toBe(winner);
  const cwd = await w.copy('Fix');
  expect.soft(git(cwd, 'rev-parse', 'HEAD')).toBe(winner);
  expect.soft(existsSync(join(cwd, 'src/losing.test.ts'))).toBe(false);
  const winning = draft('winning').files[0]!;
  expect(existsSync(join(cwd, winning.path))).toBe(true);
  expect(readFileSync(join(cwd, winning.path), 'utf8')).toBe(winning.text);
}, 60000);

it('a rewritten published branch cannot give the assigned fixer a checkout missing accepted findings tests', async () => {
  const w = await world();
  await w.seed(true, true);
  const assignment = await w.run(next(w.t), agent('published'));
  if (assignment.mover !== 'agent' || assignment.step !== 'Fix') throw new Error('Expected published Fix');
  const accepted = await acceptedTests(w, 'published');
  expect(w.remote()).toBe(accepted);
  const sibling = commit(w.root, 'replacement.txt', 'Owner replaces the branch');
  expect(git(w.root, 'rev-parse', `${sibling}^`)).toBe(git(w.root, 'rev-parse', `${accepted}^`));
  git(w.root, 'push', '-q', '--force', 'origin', `${sibling}:${w.ref}`);
  expect(w.remote()).toBe(sibling);
  const message = assignment.followUp?.message ?? assignment.brief;
  const result = await runWorkspace(w.root, message);
  const file = draft('published').files[0]!;
  if (result.exit._tag === 'Failure') {
    const reason = Cause.pretty(result.exit.cause);
    expect(reason).toMatch(/test|finding|branch|head|reconcil|diverg/i);
    expect(reason).toMatch(/retry|again|restore|reconcil|merge|rebase|resume|recover|fresh|next|bring back/i);
    expect(result.output).toBe('');
    expect(w.remote()).toBe(sibling);
    const kept = await w.read();
    expect(['Fix', 'Parked']).toContain(kept.lane._tag);
    expect(kept.events.some(e => e._tag === 'Fixed')).toBe(false);
    return;
  }
  expect(result.output).not.toBe('');
  const path = join(result.output, file.path);
  expect(existsSync(path), 'the directory printed for the fixer contains the accepted test').toBe(true);
  expect(readFileSync(path, 'utf8')).toBe(file.text);
}, 60000);

const publishedFix = async () => {
  const w = await world();
  const parent = await w.seed(true, false);
  const assignment = await w.run(next(w.t));
  if (assignment.mover !== 'agent' || assignment.step !== 'Fix') throw new Error('Expected published Fix');
  const cwd = await w.copy('Fix', true);
  const child = commit(cwd, 'deduplication.txt', 'Fixer change');
  expect(git(cwd, 'rev-parse', `${child}^`)).toBe(parent);
  const finish = () => w.run(Effect.exit(fixed(w.t, cwd, report, assignment.attempt)));
  return { ...w, parent, child, finish };
};

const explained = (lane: Lane, state: 'closed' | 'merged') => {
  if (state === 'merged' && lane._tag === 'Done') {
    expect(lane.pr).toBe(91);
    return;
  }
  const reason = lane._tag === 'Closed' || lane._tag === 'Parked' ? lane.reason : '';
  expect(reason).toMatch(/PR\b|pull request|#91/i);
  expect(reason).toMatch(state === 'closed' ? /clos|no longer open|not open/i : /merg|no longer open|not open/i);
};

it('a completed fix explains closure or merger even when the retained PR branch has a competing commit', async () => {
  for (const state of ['closed', 'merged'] as const) {
    const w = await publishedFix();
    const owner = commit(w.root, 'owner.txt', 'Independent owner change');
    expect(git(w.root, 'rev-parse', `${owner}^`)).toBe(w.parent);
    expect(git(w.root, 'merge-base', owner, w.child)).toBe(w.parent);
    git(w.root, 'push', '-q', 'origin', `${owner}:${w.ref}`);
    w.pr.head = owner;
    w.pr.state = state;
    const result = await w.finish();
    const kept = await w.read();
    expect(w.remote()).toBe(owner);
    if (result._tag === 'Failure') {
      const error = Cause.pretty(result.cause);
      expect.soft(error, state).not.toMatch(/git rebase/i);
      expect.soft(error, state).toMatch(/clos|merg|not open|no longer open/i);
    }
    explained(kept.lane, state);
  }
}, 60000);

it('a missing closed PR branch still records the body edit that superseded the fixer', async () => {
  const w = await publishedFix();
  const before = await w.read();
  const reads = w.pr.reads;
  w.info.body = 'Do not deliver archived posts.';
  w.pr.state = 'closed';
  git(w.origin, 'update-ref', '-d', w.ref);
  expect(w.exists()).toBe(false);
  await w.finish();
  const kept = await w.read();
  const events = kept.events.slice(before.events.length);
  expect.soft(w.pr.reads).toBeGreaterThan(reads);
  expect.soft(events).toContainEqual(expect.objectContaining({ _tag: 'IssueChanged', step: 'Fix', changed: 'body', retry: 1 }));
  expect(events.some(e => e._tag === 'Fixed')).toBe(false);
  expect(w.exists()).toBe(false);
  if (kept.lane._tag === 'Fix') {
    const after = await w.run(Effect.exit(next(w.t)));
    if (after._tag === 'Success') expect(after.value.step).not.toBe('Fix');
    explained((await w.read()).lane, 'closed');
  } else {
    explained(kept.lane, 'closed');
  }
  expect(w.exists()).toBe(false);
}, 60000);

it('delayed local build delivery cannot rewind a newer accepted findings commit after recovery', async () => {
  const w = await world();
  const assignment = await w.run(next(w.t));
  if (assignment.mover !== 'agent' || assignment.step !== 'Build') throw new Error('Expected Build');
  const cwd = await w.copy('Build');
  const build = commit(cwd, 'src/posts.ts', 'export const post = () => 2;');
  let recovered = false;
  let tests = '';
  const original = Effect.gen(function* () {
    const store = yield* Store;
    const delayed = Store.of({ ...store,
      // The intent is durable. Run recovery using a separate store connection before
      // the original invocation returns from writing that intent and sends the commit.
      wrote: (r, n, row) => store.wrote(r, n, row).pipe(Effect.tap(() => Effect.promise(async () => {
        if (row.kind !== 'intent' || recovered) return;
        recovered = true;
        const before = await w.read();
        expect(before.lane._tag).toBe('Check');
        expect(before.events.at(-1)).toMatchObject({ _tag: 'Built', sha: build });
        const replacement = await w.run(next(w.t), agent('recovered'));
        expect(replacement.step).toBe('Fix');
        tests = await acceptedTests(w, 'recovered');
        expect(git(w.root, 'merge-base', build, tests)).toBe(build);
        expect(tests).not.toBe(build);
        expect(w.tip()).toBe(tests);
      }))),
    });
    return yield* built(w.t, cwd, report, assignment.attempt).pipe(Effect.provideService(Store, delayed));
  });
  await w.run(Effect.exit(original));
  expect(recovered).toBe(true);
  expect(tests).not.toBe('');
  expect(await acceptedTests(w, 'recovered')).toBe(tests);
  expect.soft(w.tip()).toBe(tests);
  const fixer = await w.copy('Fix');
  expect.soft(git(fixer, 'rev-parse', 'HEAD')).toBe(tests);
  const file = draft('recovered').files[0]!;
  expect(existsSync(join(fixer, file.path))).toBe(true);
  expect(readFileSync(join(fixer, file.path), 'utf8')).toBe(file.text);
}, 60000);
