import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Effect } from 'effect';
import { afterEach, expect, it, vi } from 'vitest';
import { defaults, rulesOf } from './config.ts';
import { Forge, type PrInfo } from './forge.ts';
import type { Event, Lane } from './lane.ts';
import { Lean } from './lean.ts';
import { laneRef } from './local.ts';
import { Store, layer as storeLayer } from './store.ts';
import { branchOf, next, status, type Target } from './work.ts';

vi.mock('./strays.ts', async original => ({
  ...await original<typeof import('./strays.ts')>(), stopLeftIn: () => 0,
}));

const dirs: string[] = [];
afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

const repo = { owner: 'acme', name: 'posts' };
const issue = 74;
const pr = 91;
const file = 'src/delivery.test.ts';
const title = 'delivers exactly once';
const source = `import { it, expect } from 'vitest';\nimport { post } from './posts';\nit("${title}", () => expect(post()).toBe(1));\n`;
const git = (cwd: string, ...args: string[]) => execFileSync('git', ['-C', cwd, ...args], {
  encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'],
}).trim();
const commit = (cwd: string, path: string, text: string) => {
  writeFileSync(join(cwd, path), text);
  git(cwd, 'add', path);
  git(cwd, 'commit', '-qm', `Update ${path}`);
  return git(cwd, 'rev-parse', 'HEAD');
};
const configure = (root: string) => {
  git(root, 'config', 'user.name', 'Test Builder');
  git(root, 'config', 'user.email', 'builder@example.invalid');
  git(root, 'config', 'commit.gpgsign', 'false');
};

// A Vitest-like report with an assertion failure, or a module-load failure for a broken draft.
const reporter = `
import { readFileSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
const name = resolve('${file}');
const broken = readFileSync(name, 'utf8').includes('@broken');
const title = '${title}';
const assertionResults = broken ? [] : [{ title, fullName: title, ancestorTitles: [], status: 'failed', failureMessages: ['AssertionError: expected 2 to be 1'] }];
const message = broken ? 'ReferenceError: Cannot access posted before initialization' : '';
writeFileSync(process.argv[2], JSON.stringify({ testResults: [{ name, status: 'failed', message, assertionResults }] }));
process.exitCode = 1;
`;

const writer = (during: () => void, broken = false) => {
  let called = false;
  return Lean.of({ run: () => Effect.sync(() => {
    if (called) throw new Error('Unexpected second writer');
    called = true;
    during();
    return {
      session: 'writer', usd: 0.01, usage: { input: 10, output: 2, cacheRead: 0, cacheWrite: 0 },
      form: {
        files: [{ path: file, text: broken ? '// @broken\nthrow new ReferenceError();\n' + source : source }],
        answers: [{ property: 'p1', kind: 'test', file, name: title, why: null }],
        plants: [], gaps: [],
      },
    };
  }) });
};

const world = async () => {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'cirak-findings-closed-')));
  dirs.push(dir);
  vi.stubEnv('HOME', dir);
  vi.stubEnv('CIRAK_HOME', join(dir, '.cirak'));
  vi.stubEnv('XDG_CONFIG_HOME', join(dir, 'config'));
  vi.stubEnv('CLAUDE_CODE_SESSION_ID', undefined);
  vi.stubEnv('CODEX_THREAD_ID', undefined);
  const origin = join(dir, 'github.com', repo.owner, repo.name + '.git');
  mkdirSync(join(dir, 'github.com', repo.owner), { recursive: true });
  git(dir, 'init', '-q', '--bare', '-b', 'main', origin);
  const seed = join(dir, 'seed');
  git(dir, 'init', '-q', '-b', 'main', seed);
  configure(seed);
  mkdirSync(join(seed, 'src'));
  commit(seed, 'README.md', 'Posts\n');
  commit(seed, 'src/posts.ts', 'export const post = () => 0;\n');
  git(seed, 'remote', 'add', 'origin', origin);
  git(seed, 'push', '-q', 'origin', 'main');
  const root = join(dir, 'project');
  git(dir, 'clone', '-q', origin, root);
  configure(root);
  const runner = join(dir, 'report.mjs');
  writeFileSync(runner, reporter);
  const t: Target = { root, repo, issue, config: {
    ...defaults, rounds: 4, within: 60,
    tests: { includes: ['**/*.test.ts'], run: ['node', runner, '{out}'] },
    mutation: { ...defaults.mutation, on: false },
    checks: [{ name: 'delivery', run: ['true'] }],
  } };
  const rules = rulesOf(t.config);
  const branch = branchOf(t);
  const ref = `refs/heads/${branch}`;
  const remote = () => git(origin, 'for-each-ref', '--format=%(objectname)', ref);
  const info = { title: 'Deliver posts', body: 'Deliver each post once.', open: true, url: 'https://example.invalid/issues/74' };
  const hooks = { state: 'open' as PrInfo['state'], stopAtComment: false };
  const unused = () => Effect.die('Unexpected forge operation');
  const parent = commit(root, 'src/posts.ts', 'export const post = () => 2;\n');
  const forge = Forge.of({
    canonical: name => Effect.succeed(name), defaultBranch: () => Effect.succeed('main'),
    issue: () => Effect.sync(() => ({ ...info })),
    pr: () => Effect.sync(() => ({ branch, url: info.url, state: hooks.state, head: remote() || parent,
      merged: hooks.state === 'merged' ? parent : null })),
    comment: () => hooks.stopAtComment ? Effect.die('Stop after the first draft delivery') : Effect.succeed({ url: info.url }),
    setLabel: () => Effect.void,
    openPr: unused, prFor: unused, issues: unused, closeIssue: unused,
    login: unused, reviews: unused, checkRuns: unused, merge: unused,
  });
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
  git(root, 'update-ref', laneRef(issue), parent);
  git(root, 'push', '-q', 'origin', `${parent}:${ref}`);
  await append(
    { _tag: 'Triaged', doneWhen: ['Each post arrives once'] },
    { _tag: 'Planned', plan: 'Deliver posts once' },
    { _tag: 'PlanApproved' },
    { _tag: 'Built', summary: 'Implement posting', sha: parent, pr } as Event,
    { _tag: 'ChecksPassed', sha: parent },
    { _tag: 'ReviewFailed', sha: parent, findings: ['[bug] Duplicate posts reach the queue'] },
  );
  expect((await read()).lane._tag).toBe('TestFindings');
  return { root, origin, parent, t, ref, remote, hooks, run, read };
};

const reasonOf = (lane: Lane) => lane._tag === 'Closed' || lane._tag === 'Parked' ? lane.reason : '';

it('a broken findings draft on a closed PR with a deleted branch reaches an explained stop instead of repeating the fetch', async () => {
  const w = await world();
  let ran = false;
  const agent = writer(() => {
    ran = true;
    w.hooks.state = 'closed';
    git(w.origin, 'update-ref', '-d', w.ref);
    w.hooks.stopAtComment = true;
  }, true);
  await w.run(Effect.exit(next(w.t)), agent);
  expect(ran).toBe(true);
  const broken = (await w.read()).events.find(e => e._tag === 'TestsBroke');
  if (!broken) throw new Error('The broken findings draft was not recorded');
  w.hooks.stopAtComment = false;
  await w.run(Effect.exit(next(w.t)));
  const third = await w.run(Effect.exit(next(w.t)));
  expect(w.remote(), 'The deleted branch stays absent').toBe('');
  const kept = await w.read();
  expect(kept.lane._tag).toMatch(/^(Parked|Closed)$/);
  expect(reasonOf(kept.lane)).toMatch(/clos|no longer open|not open/i);
  expect(third._tag, 'A further next answers from the explained state').toBe('Success');
  const rows = await w.run(Effect.gen(function* () { return yield* (yield* Store).writes(repo, issue); }));
  const remoteReceipts = rows.filter(row => row.kind === 'done' && row.answer === broken.sha && !/local|retain/i.test(row.key));
  expect(remoteReceipts, 'No remote delivery succeeded').toEqual([]);
}, 90000);

it('findings drafts leave the retained branch of a closed or merged PR untouched', async () => {
  for (const state of ['closed', 'merged'] as const) {
    const w = await world();
    let ran = false;
    const agent = writer(() => {
      ran = true;
      w.hooks.state = state;
    });
    await w.run(Effect.exit(next(w.t)), agent);
    expect(ran).toBe(true);
    expect.soft(w.remote(), `${state}: after the writer`).toBe(w.parent);
    await w.run(Effect.exit(next(w.t)));
    expect.soft(w.remote(), `${state}: after another next`).toBe(w.parent);
  }
}, 90000);
