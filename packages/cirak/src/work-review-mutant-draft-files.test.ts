import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import * as MemoryLedger from '@kalfa/ledger/memory';
import { Effect, Layer } from 'effect';
import { afterEach, expect, it, vi } from 'vitest';
import * as checks from './check.ts';
import { defaults, rulesOf } from './config.ts';
import { Forge } from './forge.ts';
import type { Event } from './lane.ts';
import { Lean } from './lean.ts';
import { laneRef } from './local.ts';
import { Store, testLayer } from './store.ts';
import { branchOf, next, say, type Target } from './work.ts';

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
const killFile = 'src/kill.test.ts';
const killed = 'src/posts.ts:1:26:aaaaaa';
const lives = 'src/posts.ts:1:20:bbbbbb';
const git = (cwd: string, ...args: string[]) => execFileSync('git', ['-C', cwd, ...args], {
  encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'],
}).trim();
const configure = (root: string) => {
  git(root, 'config', 'user.name', 'Test Builder');
  git(root, 'config', 'user.email', 'builder@example.invalid');
  git(root, 'config', 'commit.gpgsign', 'false');
};
const commit = (cwd: string, path: string, text: string) => {
  writeFileSync(join(cwd, path), text);
  git(cwd, 'add', path);
  git(cwd, 'commit', '-qm', `Update ${path}`);
  return git(cwd, 'rev-parse', 'HEAD');
};
const has = (root: string, sha: string, path: string) => {
  try {
    git(root, 'cat-file', '-e', `${sha}:${path}`);
    return true;
  } catch {
    return false;
  }
};

it('recovery does not run dependent checks on a published head that dropped the accepted mutant test', async () => {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'cirak-mutant-files-')));
  dirs.push(dir);
  vi.stubEnv('HOME', dir);
  vi.stubEnv('CIRAK_HOME', join(dir, '.cirak'));
  vi.stubEnv('XDG_CONFIG_HOME', join(dir, 'config'));
  vi.stubEnv('CLAUDE_CODE_SESSION_ID', undefined);
  vi.stubEnv('CODEX_THREAD_ID', undefined);
  const origin = join(dir, 'github.com', repo.owner, repo.name + '.git');
  mkdirSync(join(dir, 'github.com', repo.owner), { recursive: true });
  git(dir, 'init', '-q', '--bare', '-b', 'main', origin);
  const root = join(dir, 'project');
  git(dir, 'init', '-q', '-b', 'main', root);
  configure(root);
  mkdirSync(join(root, 'src'));
  commit(root, 'src/posts.ts', 'export const post = () => 1;\n');
  git(root, 'remote', 'add', 'origin', origin);
  git(root, 'push', '-q', 'origin', 'main');
  const parent = commit(root, 'src/posts.ts', 'export const post = () => 2;\n');
  const runner = join(dir, 'report.mjs');
  writeFileSync(runner, `
    import { existsSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
    import { resolve } from 'node:path';
    const files = existsSync('src') ? readdirSync('src').filter(f => f.endsWith('.test.ts')) : [];
    const testResults = files.map(f => {
      const name = resolve('src', f);
      const assertionResults = [...readFileSync(name, 'utf8').matchAll(/it\\("([^"]+)"/g)].map(([, title]) => ({
        title, fullName: title, ancestorTitles: [], status: 'passed', failureMessages: []
      }));
      return { name, message: '', status: 'passed', assertionResults };
    });
    writeFileSync(process.argv[2], JSON.stringify({ testResults }));
  `);
  const t: Target = { root, repo, issue, config: {
    ...defaults, rounds: 4, within: 60,
    tests: { includes: ['**/*.test.ts'], run: ['node', runner, '{out}'] },
    mutation: { ...defaults.mutation, on: true },
    checks: [{ name: 'local', run: ['true'] }],
  } };
  const rules = rulesOf(t.config);
  const branch = branchOf(t);
  const ref = `refs/heads/${branch}`;
  git(root, 'update-ref', laneRef(issue), parent);
  git(root, 'push', '-q', 'origin', `${parent}:${ref}`);
  const remote = () => git(origin, 'for-each-ref', '--format=%(objectname)', ref);
  const info = { title: 'Deliver posts', body: 'Deliver each post once.', open: true, url: 'https://example.invalid/issues/74' };
  const unused = () => Effect.die('Unexpected forge operation');
  const forge = Forge.of({
    canonical: name => Effect.succeed(name), defaultBranch: () => Effect.succeed('main'),
    issue: () => Effect.succeed({ ...info }),
    pr: () => Effect.sync(() => ({ branch, url: info.url, state: 'open' as const, head: remote(), merged: null })),
    comment: () => Effect.succeed({ url: info.url }),
    setLabel: () => Effect.void,
    openPr: unused, prFor: unused, issues: unused, closeIssue: unused,
    login: unused, reviews: unused, checkRuns: unused, merge: unused,
  });
  const store = await Effect.runPromise(Effect.gen(function* () { return yield* Store; }).pipe(
    Effect.provide(testLayer.pipe(Layer.provide(MemoryLedger.layer()))),
  ));
  const run = <A, E>(effect: Effect.Effect<A, E, Store | Forge | Lean>) => Effect.runPromise(effect.pipe(
    Effect.provideService(Store, store),
    Effect.provideService(Forge, forge),
    Effect.provideService(Lean, Lean.of({ run: () => Effect.die('Unexpected agent run') })),
  ));
  const read = () => run(store.read(repo, issue, rules));
  const append = async (...events: Event[]) => {
    let kept = await read();
    for (const event of events) kept = await run(store.append(repo, issue, kept, event, rules));
    return kept;
  };
  const before = await append(
    { _tag: 'Triaged', doneWhen: ['Each post arrives once'] },
    { _tag: 'Planned', plan: 'Deliver posts once' },
    { _tag: 'PlanApproved' },
    { _tag: 'Built', summary: 'Implement posting', sha: parent, pr } as Event,
    { _tag: 'ChecksPassed', sha: parent },
    { _tag: 'Mutated', sha: parent, found: 2, ran: 2, killed: 0, compileErrors: 0, known: 0, survived: [
      { mutant: killed, mutator: 'NumericLiteral', original: '2', replacement: '3' },
      { mutant: lives, mutator: 'ArrowFunction', original: '() => 2', replacement: '() => undefined' },
    ] } as Event,
  );
  expect(before.lane._tag).toBe('AnswerMutants');

  // The writer's accepted draft: a new test, plus a cannot answer. Its push landed; its receipt did not.
  const owner = join(dir, 'owner');
  git(dir, 'clone', '-q', '-b', branch, origin, owner);
  configure(owner);
  const draft = commit(owner, killFile, `import { it, expect } from 'vitest';\nimport { post } from './posts';\nit("kills the literal", () => expect(post()).toBe(2));\n`);
  git(owner, 'push', '-q', 'origin', `${draft}:${ref}`);
  await append({
    draftPr: pr, _tag: 'MutantsAnswered', sha: draft, files: [killFile], killed: [killed],
    cannot: [{ mutant: lives, why: 'No caller can observe the returned value.' }], noise: [],
  } as Event);
  expect((await read()).lane._tag).toBe('AwaitMutantsOk');

  // A later owner push removes the accepted test.
  git(owner, 'rm', '-q', killFile);
  writeFileSync(join(owner, 'owner.txt'), 'Keep the owner change\n');
  git(owner, 'add', 'owner.txt');
  git(owner, 'commit', '-qm', 'Owner removes the test');
  const descendant = git(owner, 'rev-parse', 'HEAD');
  git(owner, 'push', '-q', 'origin', `${descendant}:${ref}`);
  git(root, 'fetch', '-q', 'origin', ref);
  expect(has(root, descendant, killFile)).toBe(false);

  await run(say(t, 'approve'));
  const checked = vi.spyOn(checks, 'checkAt').mockReturnValue({ _tag: 'Broken', why: 'Stop after observing the checked head' });
  const outcome = await run(Effect.exit(next(t)));
  const shas = checked.mock.calls.map(([, sha]) => sha);
  for (const sha of shas) expect.soft(has(root, sha, killFile), `checked ${sha} carries the accepted test`).toBe(true);
  if (shas.length === 0) {
    const kept = await read();
    const explanation = outcome._tag === 'Failure' ? String(outcome.cause) : kept.lane._tag === 'Parked' ? kept.lane.reason : '';
    expect(explanation, 'Recovery stops with an actionable outcome').not.toBe('');
  }
  // The owner's newer work stays on the PR branch.
  expect(git(origin, 'merge-base', descendant, remote())).toBe(descendant);
}, 90000);
