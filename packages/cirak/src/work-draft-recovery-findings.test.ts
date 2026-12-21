import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { NodeServices } from '@effect/platform-node';
import { Cause, Effect } from 'effect';
import { Command } from 'effect/cli';
import { afterEach, expect, it, vi } from 'vitest';
import { command } from './command.ts';
import { defaults, rulesOf } from './config.ts';
import { Forge, type PrInfo } from './forge.ts';
import type { Event, Lane } from './lane.ts';
import { Lean } from './lean.ts';
import { deliverLocal, laneRef } from './local.ts';
import { Store, layer as storeLayer } from './store.ts';
import { branchOf, built, fixed, next, say, status, type Next, type Target } from './work.ts';

const live = vi.hoisted(() => ({ forge: undefined as import('./forge.ts').Forge['Service'] | undefined }));
vi.mock('./forge.ts', async original => {
  const actual = await original<typeof import('./forge.ts')>();
  const { Effect: E, Layer } = await import('effect');
  return { ...actual, layer: Layer.effect(actual.Forge, E.sync(() => live.forge!)) };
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

const repo = { owner: 'acme', name: 'posts' };
const issue = 74;
const pr = 91;
const file = 'src/delivery.test.ts';
const title = 'delivers exactly once';
const source = `import { it, expect } from 'vitest';\nimport { post } from './posts';\nit("${title}", () => expect(post()).toBe(1));\n`;
const report = { summary: 'Deliver once', deviations: [], notes: [] };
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

// Give the real writer a Vitest report for either an assertion or a module-load failure.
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

const world = async (mode: 'findings' | 'fix' | 'mutants' | 'tests' | 'shallow') => {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'cirak-draft-recovery-')));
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
  const base = commit(seed, 'src/posts.ts', 'export const post = () => 0;\n');
  git(seed, 'remote', 'add', 'origin', origin);
  git(seed, 'push', '-q', 'origin', 'main');
  const root = join(dir, 'project');
  git(dir, 'clone', '-q', ...(mode === 'shallow' ? ['--depth=1', '--no-local'] : []), origin, root);
  configure(root);
  const runner = join(dir, 'report.mjs');
  writeFileSync(runner, reporter);
  const t: Target = { root, repo, issue, config: {
    ...defaults, rounds: 4, within: 60,
    tests: { includes: ['**/*.test.ts'], run: ['node', runner, '{out}'] },
    mutation: { ...defaults.mutation, on: mode === 'mutants' },
    // Stop after Check at a real fix assignment without needing a review agent.
    checks: [{ name: 'delivery', run: ['node', '-e', "if (require('node:fs').existsSync('built.txt')) process.exit(1)"] }],
  } };
  const rules = rulesOf(t.config);
  const branch = branchOf(t);
  const ref = `refs/heads/${branch}`;
  const remote = () => git(origin, 'for-each-ref', '--format=%(objectname)', ref);
  const local = () => git(root, 'for-each-ref', '--format=%(objectname)', laneRef(issue));
  const info = { title: 'Deliver posts', body: 'Deliver each post once.', open: true, url: 'https://example.invalid/issues/74' };
  const hooks = {
    state: 'open' as PrInfo['state'],
    onIssue: undefined as (() => void) | undefined,
    stopAtComment: false,
  };
  let parent = base;
  const unused = () => Effect.die('Unexpected forge operation');
  const forge = Forge.of({
    canonical: name => Effect.succeed(name), defaultBranch: () => Effect.succeed('main'),
    issue: () => Effect.sync(() => {
      const action = hooks.onIssue;
      hooks.onIssue = undefined;
      action?.();
      return { ...info };
    }),
    pr: () => Effect.sync(() => ({ branch, url: info.url, state: hooks.state, head: remote() || parent,
      merged: hooks.state === 'merged' ? parent : null })),
    comment: () => hooks.stopAtComment ? Effect.die('Stop after the first draft delivery') : Effect.succeed({ url: info.url }),
    setLabel: () => Effect.void,
    openPr: unused, prFor: unused, issues: unused, closeIssue: unused,
    login: unused, reviews: unused, checkRuns: unused, merge: unused,
  });
  live.forge = forge;
  const silent = Lean.of({ run: () => Effect.die('Unexpected agent run') });
  // Each call opens and closes its own SQLite store connection.
  const run = <A, E>(effect: Effect.Effect<A, E, Store | Forge | Lean>, lean = silent) =>
    Effect.runPromise(effect.pipe(Effect.provideService(Forge, forge), Effect.provideService(Lean, lean), Effect.provide(storeLayer)));
  const read = () => run(status(t));
  const append = (...events: Event[]) => run(Effect.gen(function* () {
    const store = yield* Store;
    let kept = yield* store.read(repo, issue, rules);
    for (const event of events) kept = yield* store.append(repo, issue, kept, event, rules);
    return kept;
  }));
  const testsFirst = mode === 'tests' || mode === 'shallow';
  await append(
    { _tag: 'Triaged', doneWhen: ['Each post arrives once'] },
    { _tag: 'Planned', plan: 'Deliver posts once', ...(testsFirst ? { properties: [{
      id: 'p1', when: 'a post is submitted', result: 'it arrives once', why: 'avoid duplicates', behavior: 'new' as const, code: [],
    }] } : {}) },
    { _tag: 'PlanApproved' },
  );
  if (!testsFirst) {
    parent = commit(root, 'src/posts.ts', 'export const post = () => 2;\n');
    git(root, 'update-ref', laneRef(issue), parent);
    git(root, 'push', '-q', 'origin', `${parent}:${ref}`);
    await append({ _tag: 'Built', summary: 'Implement posting', sha: parent, pr });
    if (mode === 'fix') {
      await append({ _tag: 'ChecksFailed', sha: parent, output: 'Duplicate delivery' });
    } else {
      await append({ _tag: 'ChecksPassed', sha: parent });
      if (mode === 'findings') {
        await append({ _tag: 'ReviewFailed', sha: parent, findings: ['[bug] Duplicate posts reach the queue'] });
      } else {
        await append({ _tag: 'Mutated', sha: parent, found: 1, ran: 1, killed: 0, compileErrors: 0, known: 0,
          survived: [{ mutant: 'src/posts.ts:1:1:abcdef', mutator: 'NumericLiteral', original: '2', replacement: '3' }] });
      }
    }
  }
  return { dir, root, seed, origin, parent, t, ref, remote, local, hooks, info, run, read, append };
};
type World = Awaited<ReturnType<typeof world>>;

// Run the workspace command exactly as offered to the child, including its attempt.
const checkout = async (w: World, assignment: Next, step: 'Fix' | 'Build') => {
  if (assignment.mover !== 'agent' || assignment.step !== step) throw new Error(`Expected ${step}, got ${assignment.step}`);
  const message = assignment.followUp?.message ?? assignment.brief;
  const match = /`cirak (workspace\s+[^`]+)`/.exec(message);
  if (!match) throw new Error('Missing workspace command');
  const here = vi.spyOn(process, 'cwd').mockReturnValue(w.root);
  const output: string[] = [];
  const log = vi.spyOn(console, 'log').mockImplementation((...values: unknown[]) => { output.push(values.join(' ')); });
  try {
    const program = Command.runWith(command, { version: '0.0.0' })(match[1]!.trim().split(/\s+/)) as Effect.Effect<void, unknown, never>;
    const exit = await Effect.runPromise(Effect.exit(program.pipe(Effect.provide(NodeServices.layer))));
    if (exit._tag === 'Failure') throw new Error(Cause.pretty(exit.cause));
    const cwd = output.join('\n').trim();
    expect(cwd).not.toBe('');
    return { cwd, attempt: assignment.attempt };
  } finally {
    log.mockRestore();
    here.mockRestore();
  }
};

const explained = (lane: Lane, state: 'closed' | 'merged') => {
  if (state === 'merged' && lane._tag === 'Done') {
    expect.soft(lane.pr).toBe(pr);
    return;
  }
  expect.soft(lane._tag).toMatch(/^(Parked|Closed)$/);
  const reason = 'reason' in lane ? lane.reason : '';
  expect.soft(reason).toMatch(state === 'closed' ? /clos|no longer open|not open/i : /merg|no longer open|not open/i);
};

it('a competing push during findings preparation leaves both changes available to the fixer after restart', async () => {
  const w = await world('findings');
  let owner = '';
  const agent = writer(() => {
    owner = commit(w.root, 'owner.txt', 'Keep the owner change\n');
    git(w.root, 'push', '-q', 'origin', `${owner}:${w.ref}`);
  });
  await w.run(Effect.exit(next(w.t)), agent);
  expect(owner).not.toBe('');
  const accepted = (await w.read()).events.filter(e => e._tag === 'TestsWritten');
  expect(accepted).toHaveLength(1);
  const draft = accepted[0]!;
  expect(git(w.root, 'rev-parse', `${owner}^`)).toBe(w.parent);
  expect(git(w.root, 'show', `${draft.sha}:${file}`)).toBe(source.trim());
  const assignment = await w.run(next(w.t));
  const { cwd, attempt } = await checkout(w, assignment, 'Fix');
  expect(git(cwd, 'merge-base', 'HEAD', owner)).toBe(owner);
  expect(readFileSync(join(cwd, 'owner.txt'), 'utf8')).toBe('Keep the owner change\n');
  expect(readFileSync(join(cwd, file), 'utf8')).toBe(source);
  commit(cwd, 'src/posts.ts', 'export const post = () => 1;\n');
  expect((await w.run(fixed(w.t, cwd, report, attempt)))._tag).toBe('Check');
  const head = w.remote();
  expect(git(w.origin, 'merge-base', head, owner)).toBe(owner);
  expect(git(w.origin, 'show', `${head}:${file}`)).toBe(source.trim());
  expect(git(w.origin, 'show', `${head}:owner.txt`)).toBe('Keep the owner change');
  expect((await w.read()).events.filter(e => e._tag === 'TestsWritten')).toHaveLength(1);
}, 60000);

it('resumed Check explains a closed or merged PR before delivering a pending mutant draft', async () => {
  for (const state of ['closed', 'merged'] as const) {
    for (const deleted of [false, true]) {
      const w = await world('mutants');
      const sha = commit(w.root, file, source.replace('toBe(1)', 'toBe(2)'));
      // Stop at the durable append, before the first delivery intent or push.
      const pending = await w.append({ _tag: 'MutantsAnswered', draftPr: pr, sha, files: [file],
        killed: ['src/posts.ts:1:1:abcdef'], cannot: [], noise: [] });
      expect(pending.lane).toMatchObject({ _tag: 'Check', pr });
      expect(w.remote()).toBe(w.parent);
      w.hooks.state = state;
      if (deleted) git(w.origin, 'update-ref', '-d', w.ref);
      const resumed = await w.run(Effect.exit(next(w.t)));
      expect.soft(w.remote(), `${state}, deleted=${deleted}`).toBe(deleted ? '' : w.parent);
      const kept = await w.read();
      explained(kept.lane, state);
      expect.soft(kept.events.length).toBeGreaterThan(pending.events.length);
      if (resumed._tag === 'Success') expect.soft(resumed.value.mover).not.toBe('agent');
    }
  }
}, 90000);

it('an edit and PR closure during final fix verification preserve the edit without assigning another fixer', async () => {
  for (const deleted of [false, true]) {
    const w = await world('fix');
    const { cwd, attempt } = await checkout(w, await w.run(next(w.t)), 'Fix');
    const child = commit(cwd, 'src/posts.ts', 'export const post = () => 1;\n');
    expect(git(cwd, 'rev-parse', `${child}^`)).toBe(w.parent);
    let verified = false;
    w.hooks.onIssue = () => {
      verified = true;
      w.info.body = 'Only deliver approved posts.';
      w.hooks.state = 'closed';
      if (deleted) git(w.origin, 'update-ref', '-d', w.ref);
    };
    await w.run(fixed(w.t, cwd, report, attempt));
    expect(verified).toBe(true);
    const result = await w.run(Effect.exit(next(w.t)));
    const kept = await w.read();
    expect(kept.events).toContainEqual(expect.objectContaining({ _tag: 'IssueChanged', step: 'Fix', changed: 'body' }));
    expect(kept.events.some(e => e._tag === 'Fixed')).toBe(false);
    if (result._tag === 'Success') expect.soft(result.value.mover).not.toBe('agent');
    expect.soft(kept.assigned).not.toBe(true);
    explained(kept.lane, 'closed');
    expect.soft(w.remote()).toBe(deleted ? '' : w.parent);
  }
}, 60000);

it('approval after an interrupted initial draft still gives the builder the accepted tests', async () => {
  const w = await world('tests');
  const green = source.replace('toBe(1)', 'toBe(0)');
  const sha = commit(w.root, file, green);
  // Leave the commit in the object database but on neither main nor the lane ref.
  git(w.root, 'reset', '--hard', w.parent);
  const pending = await w.append({ _tag: 'TestsWritten', draftPr: null, sha, files: [file],
    checked: [{ property: 'p1', result: 'green' }], found: [{ property: 'p1', for: 'already_passes' }] });
  expect(pending.lane._tag).toBe('AwaitTestsOk');
  expect(w.local()).toBe('');
  expect((await w.run(say(w.t, 'approve')))._tag).toBe('Build');
  const assignment = await w.run(next(w.t));
  const { cwd } = await checkout(w, assignment, 'Build');
  expect(readFileSync(join(cwd, file), 'utf8')).toBe(green);
  expect(git(cwd, 'merge-base', 'HEAD', sha)).toBe(sha);
  expect(git(w.root, 'merge-base', w.local(), sha)).toBe(sha);
}, 60000);

it('shallow child delivery accepts a proven fast-forward and can retry an unknown relationship after deepening', async () => {
  const w = await world('shallow');
  expect(git(w.root, 'rev-parse', '--is-shallow-repository')).toBe('true');
  const tests = commit(w.root, file, source);
  git(w.root, 'update-ref', laneRef(issue), tests);
  await w.append({ _tag: 'TestsWritten', sha: tests, files: [file], checked: [{ property: 'p1', result: 'red' }] });
  const { cwd, attempt } = await checkout(w, await w.run(next(w.t)), 'Build');
  const child = commit(cwd, 'built.txt', 'Builder work\n');
  expect(git(cwd, 'rev-parse', `${child}^`)).toBe(tests);
  const completion = await w.run(Effect.exit(built(w.t, cwd, report, attempt)));
  expect((await w.read()).events).toContainEqual(expect.objectContaining({ _tag: 'Built', sha: child }));
  const retry = await w.run(Effect.exit(next(w.t)));
  expect.soft(completion._tag).toBe('Success');
  expect.soft(retry._tag).toBe('Success');
  expect.soft(w.local()).toBe(child);
  expect.soft((await w.read()).events).toContainEqual(expect.objectContaining({ _tag: 'ChecksFailed', sha: child }));

  // Fetch two disconnected shallow tips whose common history is hidden by the depth limit.
  const old = commit(w.seed, 'first.txt', 'First\n');
  commit(w.seed, 'middle.txt', 'Middle\n');
  const newer = commit(w.seed, 'last.txt', 'Last\n');
  git(w.seed, 'push', '-q', 'origin', 'main', `${old}:refs/heads/old`);
  const partial = join(w.dir, 'partial');
  git(w.dir, 'clone', '-q', '--depth=1', pathToFileURL(w.origin).href, partial);
  git(partial, 'fetch', '-q', '--depth=1', 'origin', `refs/heads/old:${laneRef(issue)}`);
  expect(git(partial, 'rev-parse', laneRef(issue))).toBe(old);
  try { deliverLocal(partial, issue, newer); } catch { /* Missing history may be reported to the operator. */ }
  const first = git(partial, 'rev-parse', laneRef(issue));
  expect([old, newer]).toContain(first);
  if (first === newer) expect(git(partial, 'merge-base', old, newer)).toBe(old);
  if (git(partial, 'rev-parse', '--is-shallow-repository') === 'true') git(partial, 'fetch', '-q', '--unshallow', 'origin');
  expect(git(partial, 'merge-base', old, newer)).toBe(old);
  deliverLocal(partial, issue, newer);
  expect(git(partial, 'rev-parse', laneRef(issue))).toBe(newer);
}, 90000);

it('broken findings drafts stay local without reviving deleted branches or acknowledging rejected pushes', async () => {
  for (const deleted of [true, false]) {
    const w = await world('findings');
    let ran = false;
    const agent = writer(() => {
      ran = true;
      if (deleted) {
        w.hooks.state = 'closed';
        git(w.origin, 'update-ref', '-d', w.ref);
      } else {
        writeFileSync(join(w.origin, 'hooks', 'pre-receive'), '#!/bin/sh\nexit 1\n', { mode: 0o755 });
      }
      // Inspect the first delivery before another writer can fetch the remote into the local ref.
      w.hooks.stopAtComment = true;
    }, true);
    await w.run(Effect.exit(next(w.t)), agent);
    expect(ran).toBe(true);
    const kept = await w.read();
    const broken = kept.events.find(e => e._tag === 'TestsBroke');
    if (!broken) throw new Error('The broken findings draft was not recorded');
    expect(git(w.root, 'show', `${broken.sha}:${file}`)).toContain('@broken');
    expect.soft(w.remote(), deleted ? 'deleted branch' : 'rejected push').toBe(deleted ? '' : w.parent);
    const refs = git(w.root, 'for-each-ref', '--contains', broken.sha, '--format=%(refname)');
    expect.soft(refs, 'The broken draft needs a durable local ref').not.toBe('');
    const rows = await w.run(Effect.gen(function* () { return yield* (yield* Store).writes(repo, issue); }));
    const remoteReceipts = rows.filter(row => row.kind === 'done' && row.answer === broken.sha && !/local|retain/i.test(row.key));
    expect.soft(remoteReceipts, 'No remote delivery succeeded').toEqual([]);
  }
}, 60000);
