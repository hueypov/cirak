import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { NodeServices } from '@effect/platform-node';
import { Cause, Effect } from 'effect';
import { Command } from 'effect/cli';
import { afterEach, expect, it, vi } from 'vitest';
import { command } from './command.ts';
import { defaults, rulesOf } from './config.ts';
import { Forge, type PrInfo } from './forge.ts';
import type { Event } from './lane.ts';
import { Lean } from './lean.ts';
import { laneRef } from './local.ts';
import { Store, layer as storeLayer } from './store.ts';
import { branchOf, next, say, status, type Next, type Target } from './work.ts';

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

const repo = { owner: 'acme', name: 'delivery' };
const issue = 74;
const pr = 91;
const file = 'src/posts.test.ts';
const title = 'one post arrives';
const source = `import { it, expect } from 'vitest';\nimport { post } from './posts';\nit('${title}', () => expect(post()).toBe(1));\n`;
const git = (cwd: string, ...args: string[]) => execFileSync('git', ['-C', cwd, ...args], {
  encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'],
}).trim();
const commit = (root: string, path: string, text: string) => {
  writeFileSync(join(root, path), text);
  git(root, 'add', path);
  git(root, 'commit', '-qm', `Update ${path}`);
  return git(root, 'rev-parse', 'HEAD');
};

// A passing test on main needs approval. A module error exercises the broken-draft path.
const reporter = `
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
const name = resolve('${file}');
const title = '${title}';
const broken = existsSync(name) && readFileSync(name, 'utf8').includes('throw new ReferenceError');
const assertionResults = broken ? [] : [{ title, fullName: title, ancestorTitles: [], status: 'passed', failureMessages: [] }];
const testResults = existsSync(name) ? [{ name, status: broken ? 'failed' : 'passed',
  message: broken ? 'ReferenceError: post is not initialized' : '', assertionResults }] : [];
writeFileSync(process.argv[2], JSON.stringify({ testResults }));
process.exitCode = broken ? 1 : 0;
`;

const writer = (mode: 'cannot' | 'green' | 'broken') => {
  let calls = 0;
  return Lean.of({ run: () => Effect.sync(() => {
    calls++;
    if (calls > (mode === 'broken' ? 2 : 1)) throw new Error('Unexpected extra writer');
    const text = mode === 'broken' ? `throw new ReferenceError('draft ${calls}');\n${source}` : source;
    return {
      session: `writer-${calls}`, usd: 0.01,
      usage: { input: 10, output: 2, cacheRead: 0, cacheWrite: 0 },
      form: {
        files: mode === 'cannot' ? [] : [{ path: file, text }],
        answers: mode === 'cannot'
          ? [{ property: 'p1', kind: 'cannot', file: null, name: null, why: 'The external queue has no observable test interface.' }]
          : [{ property: 'p1', kind: 'test', file, name: title, why: null }],
        plants: [], gaps: [],
      },
    };
  }) });
};

const world = async (mode: 'initial' | 'findings') => {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'cirak-delivery-10-')));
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
  commit(root, 'src/posts.ts', 'export const post = () => 1;\n');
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
  const info = { title: 'Deliver posts', body: 'Deliver each post once.', open: true, url: 'https://example.invalid/issues/74' };
  const pull = { state: 'open' as PrInfo['state'] };
  const unused = () => Effect.die('Unexpected forge operation');
  const forge = Forge.of({
    canonical: name => Effect.succeed(name), defaultBranch: () => Effect.succeed('main'),
    issue: () => Effect.succeed(info),
    pr: () => Effect.sync(() => ({ branch, url: info.url, state: pull.state, head: remote(),
      merged: pull.state === 'merged' ? remote() : null })),
    comment: () => Effect.succeed({ url: info.url }), setLabel: () => Effect.void,
    openPr: unused, prFor: unused, issues: unused, closeIssue: unused,
    login: unused, reviews: unused, checkRuns: unused, merge: unused,
  });
  live.forge = forge;
  const silent = Lean.of({ run: () => Effect.die('Unexpected agent run') });
  const run = <A, E>(effect: Effect.Effect<A, E, Store | Forge | Lean>, lean = silent) =>
    Effect.runPromise(effect.pipe(Effect.provideService(Forge, forge), Effect.provideService(Lean, lean), Effect.provide(storeLayer)));
  const read = () => run(status(t));
  const rows = () => run(Effect.gen(function* () { return yield* (yield* Store).writes(repo, issue); }));
  const append = (...events: Event[]) => run(Effect.gen(function* () {
    const store = yield* Store;
    let kept = yield* store.read(repo, issue, rules);
    for (const event of events) kept = yield* store.append(repo, issue, kept, event, rules);
    return kept;
  }));
  await append(
    { _tag: 'Triaged', doneWhen: ['Each post arrives once'] },
    { _tag: 'Planned', plan: 'Deliver posts once', ...(mode === 'initial' ? { properties: [{
      id: 'p1', when: 'a post is submitted', result: 'it arrives once', why: 'avoid duplicates', behavior: 'new' as const, code: [],
    }] } : {}) },
    { _tag: 'PlanApproved' },
  );
  if (mode === 'findings') {
    const parent = commit(root, 'src/posts.ts', 'export const post = () => 2;\n');
    git(root, 'update-ref', laneRef(issue), parent);
    git(root, 'push', '-q', 'origin', `${parent}:${ref}`);
    await append(
      { _tag: 'Built', summary: 'Implement posting', sha: parent, pr },
      { _tag: 'ChecksPassed', sha: parent },
      { _tag: 'ReviewFailed', sha: parent, findings: ['[bug] Duplicate posts reach the queue'] },
    );
    expect((await read()).lane._tag).toBe('TestFindings');
  }
  return { dir, root, origin, t, ref, remote, pull, run, read, rows };
};
type World = Awaited<ReturnType<typeof world>>;

// Cut power after the real append commits, before the runner can deliver the draft.
const interrupt = async (w: World, tag: 'TestsWritten' | 'TestsBroke', occurrence = 1) => {
  let seen = 0;
  let stopped = false;
  const work = Effect.gen(function* () {
    const store = yield* Store;
    const cut = Store.of({ ...store,
      append: (r, n, kept, event, rules) => Effect.gen(function* () {
        const saved = yield* store.append(r, n, kept, event, rules);
        if (event._tag === tag && ++seen === occurrence) {
          stopped = true;
          return yield* Effect.die('Interrupted after durable writer event');
        }
        return saved;
      }),
    });
    return yield* next(w.t).pipe(Effect.provideService(Store, cut));
  });
  const exit = await w.run(Effect.exit(work), writer(tag === 'TestsWritten' ? 'green' : 'broken'));
  expect(stopped, 'The writer reached the requested durable append').toBe(true);
  expect(exit._tag).toBe('Failure');
  const kept = await w.read();
  const event = kept.events.at(-1);
  if (!event || event._tag !== tag) throw new Error(`Missing interrupted ${tag}`);
  return event;
};

// Use the command from the actual assignment, including its attempt and accepted tests.
const checkout = async (w: World, assignment: Next, step: 'Fix' | 'Build') => {
  if (assignment.mover !== 'agent' || assignment.step !== step) throw new Error(`Expected ${step}, got ${assignment.step}`);
  const message = assignment.followUp?.message ?? assignment.brief;
  const match = /`cirak (workspace\s+[^`]+)`/.exec(message);
  if (!match) throw new Error('Missing assigned workspace command');
  const here = vi.spyOn(process, 'cwd').mockReturnValue(w.root);
  const output: string[] = [];
  const log = vi.spyOn(console, 'log').mockImplementation((...values: unknown[]) => { output.push(values.join(' ')); });
  try {
    const program = Command.runWith(command, { version: '0.0.0' })(match[1]!.trim().split(/\s+/)) as Effect.Effect<void, unknown, never>;
    const exit = await Effect.runPromise(Effect.exit(program.pipe(Effect.provide(NodeServices.layer))));
    if (exit._tag === 'Failure') throw new Error(Cause.pretty(exit.cause));
    const cwd = output.join('\n').trim();
    expect(cwd).not.toBe('');
    return cwd;
  } finally {
    log.mockRestore();
    here.mockRestore();
  }
};

// Stop at the next writer so it cannot replace the draft whose delivery we inspect.
const recover = async (w: World) => {
  let reachedWriter = false;
  const stop = Lean.of({ run: () => Effect.sync(() => { reachedWriter = true; }).pipe(Effect.andThen(Effect.die('Stop before rewriting'))) });
  const exit = await w.run(Effect.exit(next(w.t)), stop);
  return { reachedWriter, diagnostic: exit._tag === 'Failure' ? Cause.pretty(exit.cause) : JSON.stringify(exit.value) };
};

const fault = (w: World, kind: 'ancestry' | 'after-push') => {
  const bin = join(w.dir, 'bin');
  mkdirSync(bin);
  const path = process.env.PATH!;
  const marker = join(w.dir, 'git-fault');
  const pushed = join(w.dir, 'push-confirmed');
  vi.stubEnv('CIRAK_ORIGINAL_PATH', path);
  vi.stubEnv('CIRAK_FAULT_MARKER', marker);
  vi.stubEnv('CIRAK_PUSH_MARKER', pushed);
  vi.stubEnv('CIRAK_FAULT_KIND', kind);
  vi.stubEnv('CIRAK_TEST_LANE_REF', laneRef(issue));
  writeFileSync(join(bin, 'git'), `#!/bin/sh
PATH="$CIRAK_ORIGINAL_PATH"
export PATH
for arg in "$@"; do
  if [ "$CIRAK_FAULT_KIND" = ancestry ] && [ "$arg" = merge-base ]; then
    echo called > "$CIRAK_FAULT_MARKER"
    echo 'fatal: ancestry-query-fixture-74' >&2
    exit 128
  fi
  if [ "$CIRAK_FAULT_KIND" = after-push ] && [ "$arg" = push ]; then
    git "$@" || exit $?
    echo confirmed > "$CIRAK_PUSH_MARKER"
    exit 0
  fi
  if [ "$arg" = update-ref ] && [ -f "$CIRAK_PUSH_MARKER" ]; then
    for ref in "$@"; do
      if [ "$ref" = "$CIRAK_TEST_LANE_REF" ]; then
        echo called > "$CIRAK_FAULT_MARKER"
        echo 'fatal: local-ref-fixture-74' >&2
        exit 128
      fi
    done
  fi
done
exec git "$@"
`, { mode: 0o755 });
  vi.stubEnv('PATH', `${bin}:${path}`);
  return { marker, pushed, restore: () => vi.stubEnv('PATH', path) };
};

it('an approved all-cannot findings draft lets the fixer inherit an unrelated owner push', async () => {
  const w = await world('findings');
  await w.run(next(w.t), writer('cannot'));
  const kept = await w.read();
  expect(kept.lane._tag).toBe('AwaitTestsOk');
  const draft = kept.events.at(-1);
  if (draft?._tag !== 'TestsWritten') throw new Error('Expected accepted findings draft');
  expect(draft.files).toEqual([]);
  expect(draft.found).toEqual(expect.arrayContaining([expect.objectContaining({ for: 'cannot_test' })]));
  expect(w.remote()).toBe(draft.sha);
  expect((await w.run(say(w.t, 'approve')))._tag).toBe('Fix');
  git(w.root, 'checkout', '--detach', draft.sha);
  const owner = commit(w.root, 'owner.txt', 'Keep the owner change\n');
  git(w.root, 'push', '-q', 'origin', `${owner}:${w.ref}`);
  const cwd = await checkout(w, await w.run(next(w.t)), 'Fix');
  expect(git(cwd, 'merge-base', 'HEAD', owner)).toBe(owner);
  expect(readFileSync(join(cwd, 'owner.txt'), 'utf8')).toBe('Keep the owner change\n');
  expect(w.remote()).toBe(owner);
}, 60000);

it('rechecking a parked broken findings draft respects closed and merged PRs with retained branches', async () => {
  for (const state of ['closed', 'merged'] as const) {
    const w = await world('findings');
    const pending = await interrupt(w, 'TestsBroke', 2);
    const parked = await w.read();
    expect(parked.lane).toMatchObject({ _tag: 'Parked', from: { _tag: 'TestFindings' } });
    expect(parked.events.filter(e => e._tag === 'TestsBroke')).toHaveLength(2);
    const before = w.remote();
    expect(before).not.toBe(pending.sha);
    w.pull.state = state;
    expect((await w.run(say(w.t, 'recheck')))._tag).toBe('Check');
    const result = await w.run(Effect.exit(next(w.t)));
    expect.soft(w.remote(), state).toBe(before);
    const { lane } = await w.read();
    if (state === 'merged' && lane._tag === 'Done') {
      expect.soft(lane.pr).toBe(pr);
    } else {
      expect.soft(lane._tag).toMatch(/^(Parked|Closed)$/);
      const reason = 'reason' in lane ? lane.reason : '';
      expect.soft(reason).toMatch(state === 'closed' ? /clos|no longer open|not open/i : /merg|no longer open|not open/i);
    }
    if (result._tag === 'Success') expect.soft(result.value.mover).not.toBe('agent');
  }
}, 90000);

it('a fatal ancestry query reports its diagnostic and leaves the broken draft deliverable on retry', async () => {
  const w = await world('findings');
  const before = w.remote();
  const draft = await interrupt(w, 'TestsBroke');
  const injected = fault(w, 'ancestry');
  const first = await recover(w);
  injected.restore();
  expect(existsSync(injected.marker)).toBe(true);
  expect(w.remote()).toBe(before);
  expect(git(w.root, 'show', `${draft.sha}:${file}`)).toContain('draft 1');
  expect(git(w.root, 'for-each-ref', '--contains', draft.sha, '--format=%(refname)')).not.toBe('');
  const kept = await w.read();
  const reason = 'reason' in kept.lane ? kept.lane.reason : '';
  expect.soft(`${first.diagnostic}\n${reason}`).toContain('ancestry-query-fixture-74');
  const done = (await w.rows()).filter(row => row.kind === 'done' && row.key.includes(draft.sha));
  expect.soft(done, 'An inconclusive ancestry check cannot settle delivery').toEqual([]);
  if (kept.lane._tag === 'Parked') await w.run(say(w.t, 'resume'));
  const retry = await recover(w);
  expect.soft(retry.reachedWriter, retry.diagnostic).toBe(true);
  expect.soft(w.remote()).toBe(draft.sha);
  expect.soft(git(w.origin, 'ls-tree', '--name-only', w.ref, '--', file)).toBe(file);
}, 60000);

it('an interrupted initial writer keeps approved tests reachable through Git pruning until Build', async () => {
  const w = await world('initial');
  const draft = await interrupt(w, 'TestsWritten');
  expect((await w.read()).lane._tag).toBe('AwaitTestsOk');
  expect(draft.files).toEqual([file]);
  expect(git(w.root, 'show', `${draft.sha}:${file}`)).toBe(source.trim());
  expect((await w.run(say(w.t, 'approve')))._tag).toBe('Build');
  // Expire incidental reflogs as a long park would, without waiting on the clock.
  git(w.root, 'reflog', 'expire', '--expire=now', '--expire-unreachable=now', '--all');
  git(w.root, 'prune', '--expire=now');
  const cwd = await checkout(w, await w.run(next(w.t)), 'Build');
  expect(readFileSync(join(cwd, file), 'utf8')).toBe(source);
  expect(git(cwd, 'merge-base', 'HEAD', draft.sha)).toBe(draft.sha);
}, 60000);

it('a confirmed broken-draft push is never receipted as local-only after a lane ref failure', async () => {
  const w = await world('findings');
  const draft = await interrupt(w, 'TestsBroke');
  const injected = fault(w, 'after-push');
  const first = await recover(w);
  injected.restore();
  expect(existsSync(injected.pushed)).toBe(true);
  expect(w.remote()).toBe(draft.sha);
  const receipts = async () => (await w.rows()).filter(row => row.kind === 'done' && row.key.includes(draft.sha));
  const immediate = await receipts();
  expect.soft(immediate.some(row => /local|retain/i.test(row.answer ?? '')), 'The remote accepted this draft').toBe(false);
  // An unresolved write may instead be reconciled against the remote on restart.
  if (immediate.length === 0) {
    const kept = await w.read();
    if (kept.lane._tag === 'Parked') await w.run(say(w.t, 'resume'));
    await recover(w);
  }
  const final = await receipts();
  expect(final.length, first.diagnostic).toBeGreaterThan(0);
  expect(final.some(row => row.answer?.includes(draft.sha) && !/local|retain/i.test(row.answer))).toBe(true);
  expect(w.remote()).toBe(draft.sha);
  expect(git(w.origin, 'show', `${w.ref}:${file}`)).toContain('draft 1');
}, 60000);
