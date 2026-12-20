import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import * as MemoryLedger from '@kalfa/ledger/memory';
import { Effect, Layer } from 'effect';
import { afterEach, expect, it, vi } from 'vitest';
import { defaults, rulesOf } from './config.ts';
import { Forge } from './forge.ts';
import type { Event } from './lane.ts';
import { Lean, type LeanAsk } from './lean.ts';
import { laneRef, workspace } from './local.ts';
import { Store, testLayer } from './store.ts';
import { branchOf, built, claim, fixed, next, type Target } from './work.ts';

vi.mock('./strays.ts', async original => ({
  ...await original<typeof import('./strays.ts')>(),
  stopLeftIn: () => 0,
}));

const roots: string[] = [];
afterEach(() => {
  vi.unstubAllEnvs();
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

const repo = { owner: 'acme', name: 'delivery' };
const issue = 74;
const report = { summary: 'Prevent duplicate deliveries', deviations: [], notes: [] };
const git = (cwd: string, ...args: string[]) =>
  execFileSync('git', ['-C', cwd, ...args], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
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
    failureMessages: ['AssertionError: expected 1 to be 2']
  }));
  return { name, message: '', status: assertionResults.length ? 'failed' : 'passed', assertionResults };
});
writeFileSync(process.argv[2], JSON.stringify({ testResults }));
process.exitCode = 1;
`;

const draft = (mark: string) => {
  const path = `src/${mark}.test.ts`;
  const name = `${mark} prevents duplicate posts`;
  return {
    files: [{ path, text: `import { it, expect } from 'vitest';\nit("${name}", () => expect(1).toBe(2));\n` }],
    answers: [{ property: 'p1', kind: 'test', file: path, name, why: null }],
    plants: [], gaps: [],
  };
};

const writer = (answer: (ask: LeanAsk) => string) => Lean.of({
  run: ask => Effect.sync(() => {
    const mark = answer(ask);
    return { session: mark, form: draft(mark), usd: 0.01, usage: { input: 10, output: 2, cacheRead: 0, cacheWrite: 0 } };
  }),
});

const world = async () => {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'cirak-handoff-')));
  roots.push(dir);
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
  const tip = () => git(root, 'rev-parse', laneRef(issue));
  const info = { title: 'Deliver posts', body: 'Use the amber queue.', open: true, url: 'https://example.invalid/issues/74' };
  const hooks: { issueRead?: () => Promise<void> } = {};
  const unused = () => Effect.die('Unexpected forge operation');
  const forge = Forge.of({
    canonical: name => Effect.succeed(name), defaultBranch: () => Effect.succeed('main'),
    issue: () => Effect.promise(async () => {
      const callback = hooks.issueRead;
      delete hooks.issueRead;
      await callback?.();
      return { ...info };
    }),
    pr: () => Effect.sync(() => ({ branch, url: info.url, state: 'open' as const, head: remote(), merged: null })),
    comment: () => Effect.succeed({ url: info.url }), setLabel: () => Effect.void,
    openPr: unused, prFor: unused, issues: unused, closeIssue: unused,
    login: unused, reviews: unused, checkRuns: unused, merge: unused,
  });
  const store = await Effect.runPromise(Effect.gen(function* () {
    return yield* Store;
  }).pipe(Effect.provide(testLayer.pipe(Layer.provide(MemoryLedger.layer())))));
  const silent = Lean.of({ run: () => Effect.die('Unexpected agent run') });
  const run = <A, E>(effect: Effect.Effect<A, E, Store | Forge | Lean>, lean = silent) =>
    Effect.runPromise(effect.pipe(Effect.provideService(Store, store), Effect.provideService(Forge, forge), Effect.provideService(Lean, lean)));
  const read = () => run(store.read(repo, issue, rules));
  const append = async (...events: Event[]) => {
    let kept = await read();
    for (const event of events) kept = await run(store.append(repo, issue, kept, event, rules));
    return kept;
  };
  const copy = async (step: 'Build' | 'Fix', published = false) => {
    const kept = await read();
    return workspace(root, repo, issue, step, { _tag: 'Lane', home: { issue, branch, published } }, kept.revision);
  };
  await append(
    { _tag: 'Triaged', doneWhen: ['Each post arrives once'] },
    { _tag: 'Planned', plan: 'Deliver posts once', properties: [{ id: 'p1', when: 'a post is submitted', result: 'it arrives once', why: 'duplicates are visible', behavior: 'new', code: [] }] },
    { _tag: 'PlanApproved' },
    { _tag: 'TestsWritten', sha: parent, files: ['src/accepted.test.ts'], checked: [{ property: 'p1', result: 'red' }] },
  );
  const failReview = (sha: string) => append(
    { _tag: 'ChecksPassed', sha },
    { _tag: 'ReviewFailed', sha, findings: ['[bug] Duplicate posts reach the queue'] },
  );
  return { dir, root, origin, parent, t, ref, remote, tip, info, hooks, run, read, append, copy, failReview };
};

it('a manual findings run losing its revision during verification leaves the winning files intact', async () => {
  const w = await world();
  await w.append({ _tag: 'Built', summary: 'Implement posting' });
  const start = await w.failReview(w.parent);
  expect(start.lane._tag).toBe('TestFindings');
  let winner = '';
  const losing = writer(() => {
    // Finish the replacement while the manual invocation is inside its final issue read.
    w.hooks.issueRead = async () => {
      await w.run(claim(w.t, 'replacement', true));
      const assignment = await w.run(next(w.t, 'replacement'), writer(() => 'winning'));
      expect(assignment.step).toBe('Fix');
      const accepted = (await w.read()).events.at(-1);
      if (accepted?._tag !== 'TestsWritten') throw new Error('Replacement did not accept its tests');
      expect(accepted.files).toContain('src/winning.test.ts');
      winner = accepted.sha;
      expect(w.tip()).toBe(winner);
    };
    return 'losing';
  });
  await w.run(Effect.exit(next(w.t)), losing);
  expect(winner).not.toBe('');
  const kept = await w.read();
  expect(kept.events.slice(start.events.length).filter(e => e._tag === 'TestsWritten')).toHaveLength(1);
  expect(kept.lane).toMatchObject({ _tag: 'Fix', problem: { tests: { sha: winner, files: ['src/winning.test.ts'] } } });
  expect.soft(w.tip()).toBe(winner);
  const cwd = await w.copy('Fix');
  expect.soft(git(cwd, 'rev-parse', 'HEAD')).toBe(winner);
  expect.soft(existsSync(join(cwd, 'src/winning.test.ts'))).toBe(true);
  expect.soft(existsSync(join(cwd, 'src/losing.test.ts'))).toBe(false);
}, 60000);

it('the same-model fixer starts in a checkout containing the accepted findings tests after an issue edit', async () => {
  const w = await world();
  expect(w.t.config.agents.build.model).toBe(w.t.config.agents.fix.model);
  const build = await w.run(next(w.t, 'operator'));
  if (build.mover !== 'agent' || build.step !== 'Build') throw new Error('Expected a builder');
  const builder = await w.copy('Build');
  const builtSha = commit(builder, 'src/posts.ts', 'export const post = () => 2;');
  await w.run(built(w.t, builder, report, build.attempt));
  expect(w.tip()).toBe(builtSha);
  expect((await w.failReview(builtSha)).lane._tag).toBe('TestFindings');
  const prompts: string[] = [];
  const edited = 'Use the violet queue instead.';
  const fix = await w.run(next(w.t, 'operator'), writer(ask => {
    prompts.push(ask.prompt);
    if (prompts.length === 1) w.info.body = edited;
    return ask.prompt.includes(edited) ? 'violet' : 'amber';
  }));
  expect(prompts).toHaveLength(2);
  expect(prompts[0]).toContain('Use the amber queue.');
  expect(prompts[1]).toContain(edited);
  if (fix.mover !== 'agent' || fix.step !== 'Fix') throw new Error('Expected a fixer');
  const accepted = (await w.read()).events.at(-1);
  if (accepted?._tag !== 'TestsWritten') throw new Error('Expected accepted findings tests');
  expect(accepted.files).toContain('src/violet.test.ts');
  expect(w.tip()).toBe(accepted.sha);
  // The operator retains the builder's thread when offered. Follow its workspace instruction.
  const message = fix.followUp?.message ?? fix.brief;
  const fresh = !fix.followUp || /\bcirak workspace\b[^\n]*--step\s+Fix\b/.test(message);
  const cwd = fresh ? await w.copy('Fix') : builder;
  expect.soft(git(cwd, 'rev-parse', 'HEAD')).toBe(accepted.sha);
  expect.soft(existsSync(join(cwd, 'src/amber.test.ts'))).toBe(false);
  expect(readFileSync(join(cwd, 'src/accepted.test.ts'), 'utf8')).toContain('accepted = true');
  const path = join(cwd, 'src/violet.test.ts');
  expect(existsSync(path), 'the assigned fixer can open the accepted findings test').toBe(true);
  expect(readFileSync(path, 'utf8')).toBe(draft('violet').files[0].text);
}, 60000);

it('a failed Git tree comparison reports the operational error and permits retrying a cherry-picked fix', async () => {
  const w = await world();
  git(w.root, 'push', '-q', 'origin', `${w.parent}:${w.ref}`);
  await w.append(
    { _tag: 'Built', summary: 'Implement delivery', sha: w.parent },
    { _tag: 'ChecksPassed', sha: w.parent },
    { _tag: 'ReviewPassed', sha: w.parent },
    { _tag: 'Published', pr: 91 },
    { _tag: 'CiFailed', sha: w.parent, output: 'Duplicate delivery' },
  );
  const child = await w.run(next(w.t));
  if (child.mover !== 'agent' || child.step !== 'Fix') throw new Error('Expected published Fix');
  const first = await w.copy('Fix', true);
  const accepted = commit(first, 'deduplication.txt', 'fixer change');
  await w.run(fixed(w.t, first, report, child.attempt));
  expect(w.remote()).toBe(accepted);
  const owner = commit(w.root, 'owner.txt', 'owner change');
  git(w.root, 'push', '-q', '--force', 'origin', `${owner}:${w.ref}`);
  const replacement = await w.run(next(w.t));
  if (replacement.mover !== 'agent' || replacement.step !== 'Fix') throw new Error('Expected reconciliation assignment');
  const fresh = await w.copy('Fix', true);
  expect(git(fresh, 'rev-parse', 'HEAD')).toBe(owner);
  git(fresh, 'cherry-pick', accepted);
  const picked = git(fresh, 'rev-parse', 'HEAD');
  expect(git(fresh, 'merge-base', picked, accepted)).toBe(w.parent);
  const before = await w.read();
  const bin = join(w.dir, 'bin');
  mkdirSync(bin);
  const marker = join(w.dir, 'comparison-attempted');
  const originalPath = process.env.PATH!;
  // Delegate all other Git operations, including the negative ancestry query, to real Git.
  writeFileSync(join(bin, 'git'), `#!/bin/sh
for arg in "$@"; do
  if [ "$arg" = merge-tree ]; then
    echo called > "$CIRAK_TEST_COMPARISON"
    echo 'fatal: tree object unavailable (fixture-74)' >&2
    exit 128
  fi
done
PATH="$CIRAK_TEST_GIT_PATH"
export PATH
exec git "$@"
`, { mode: 0o755 });
  vi.stubEnv('CIRAK_TEST_COMPARISON', marker);
  vi.stubEnv('CIRAK_TEST_GIT_PATH', originalPath);
  vi.stubEnv('PATH', `${bin}:${originalPath}`);
  const finish = () => fixed(w.t, fresh, report, replacement.attempt);
  const result = await w.run(Effect.result(finish()));
  vi.stubEnv('PATH', originalPath);
  expect(existsSync(marker)).toBe(true);
  if (result._tag !== 'Failure') throw new Error('An inconclusive comparison must refuse completion');
  const reason = result.failure instanceof Error ? result.failure.message : String(result.failure);
  expect.soft(reason).toContain('fixture-74');
  expect.soft(reason).not.toMatch(/missing the previous accepted fix/i);
  const after = await w.read();
  expect(after.events).toEqual(before.events);
  expect(after.lane).toEqual(before.lane);
  expect(w.remote()).toBe(owner);
  expect((await w.run(finish()))._tag).toBe('Check');
  expect(w.remote()).toBe(picked);
  expect(git(w.origin, 'show', `${w.ref}:owner.txt`)).toBe('owner change');
  expect(git(w.origin, 'show', `${w.ref}:deduplication.txt`)).toBe('fixer change');
}, 60000);
