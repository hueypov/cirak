import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { NodeServices } from '@effect/platform-node';
import { Cause, Effect } from 'effect';
import { Command } from 'effect/cli';
import { afterEach, expect, it, vi } from 'vitest';
import { command } from './command.ts';
import { defaults, rulesOf } from './config.ts';
import { Forge } from './forge.ts';
import type { Event } from './lane.ts';
import { Lean } from './lean.ts';
import { laneRef } from './local.ts';
import { Store, layer as storeLayer } from './store.ts';
import { branchOf, claim, fixed, next, status, type Target } from './work.ts';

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
const report = { summary: 'Deduplicate posts', deviations: [], notes: [] };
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
const usage = { input: 10, output: 2, cacheRead: 0, cacheWrite: 0 };
const writer = (mark: string) => Lean.of({
  run: () => Effect.succeed({ session: mark, form: draft(mark), usd: 0.01, usage }),
});
const failedReview = {
  rows: [{ id: 'c1', grade: 'fail', where: [], says: 'Posting sends two copies.', limit: null }],
  findings: [{ kind: 'code', source: 'criterion', ref: 'c1', file: null,
    fault: 'Posting sends two copies', at: { file: 'src/posts.ts', first: 1, last: 1 },
    proof: 'post returns 2', wants: 'Deliver one copy', seen: 'read', blocking: true }],
  skipped: [], gaps: [],
};

// Exercise the command in the assignment, including its attempt and findings constraints.
const checkout = async (root: string, assignment: Awaited<ReturnType<typeof getAssignment>>) => {
  const message = assignment.followUp?.message ?? assignment.brief;
  const match = /`cirak (workspace\s+[^`]+)`/.exec(message);
  if (!match) throw new Error('Missing workspace command in fixer assignment');
  const args = match[1]!.trim().split(/\s+/);
  const here = vi.spyOn(process, 'cwd').mockReturnValue(root);
  const output: string[] = [];
  const log = vi.spyOn(console, 'log').mockImplementation((...values: unknown[]) => { output.push(values.join(' ')); });
  try {
    const program = Command.runWith(command, { version: '0.0.0' })(args) as Effect.Effect<void, unknown, never>;
    const exit = await Effect.runPromise(Effect.exit(program.pipe(Effect.provide(NodeServices.layer))));
    if (exit._tag === 'Failure') throw new Error(Cause.pretty(exit.cause));
    const path = output.join('\n').trim();
    expect(path).not.toBe('');
    return path;
  } finally {
    log.mockRestore();
    here.mockRestore();
  }
};

const world = async (problem: 'review' | 'ci', published = true) => {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'cirak-findings-interruption-')));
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
  commit(root, 'src/posts.ts', 'export const post = () => 0;');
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
  const tip = () => git(root, 'rev-parse', laneRef(issue));
  const info = { title: 'Deliver posts', body: 'Deliver each post once.', open: true, url: 'https://example.invalid/issues/74' };
  const unused = () => Effect.die('Unexpected forge operation');
  const forge = Forge.of({
    canonical: name => Effect.succeed(name), defaultBranch: () => Effect.succeed('main'),
    issue: () => Effect.succeed(info),
    pr: () => Effect.sync(() => ({ branch, url: info.url, state: 'open' as const, head: remote(), merged: null })),
    comment: () => Effect.succeed({ url: info.url }), setLabel: () => Effect.void,
    openPr: unused, prFor: unused, issues: unused, closeIssue: unused,
    login: unused, reviews: unused, checkRuns: unused, merge: unused,
  });
  live.forge = forge;
  const silent = Lean.of({ run: () => Effect.die('Unexpected agent run') });
  // Each invocation builds its own SQLite-backed store layer.
  const run = <A, E>(effect: Effect.Effect<A, E, Store | Forge | Lean>, lean = silent) =>
    Effect.runPromise(effect.pipe(Effect.provideService(Forge, forge), Effect.provideService(Lean, lean), Effect.provide(storeLayer)));
  const read = () => run(status(t));
  const append = (...events: Event[]) => run(Effect.gen(function* () {
    const store = yield* Store;
    let kept = yield* store.read(repo, issue, rules);
    for (const event of events) kept = yield* store.append(repo, issue, kept, event, rules);
    return kept;
  }));
  const built = commit(root, 'src/posts.ts', 'export const post = () => 2;');
  git(root, 'update-ref', laneRef(issue), built);
  await append(
    { _tag: 'Triaged', doneWhen: ['Each post arrives once'] },
    { _tag: 'Planned', plan: 'Deliver posts once' },
    { _tag: 'PlanApproved' },
    { _tag: 'Built', summary: 'Implement posting', sha: built },
  );
  let parent = built;
  if (published) {
    git(root, 'push', '-q', 'origin', `${built}:${ref}`);
    await append({ _tag: 'ChecksPassed', sha: built }, { _tag: 'ReviewPassed', sha: built }, { _tag: 'Published', pr: 91 });
    if (problem === 'review') {
      parent = commit(root, 'before-review.txt', 'Owner update before review');
      git(root, 'push', '-q', 'origin', `${parent}:${ref}`);
      await append({ _tag: 'HeadMoved', sha: parent });
    } else {
      await append({ _tag: 'CiFailed', sha: built, output: 'Duplicate delivery' });
    }
  }
  if (problem === 'review') {
    await append({ _tag: 'ChecksPassed', sha: parent },
      { _tag: 'ReviewFailed', sha: parent, findings: ['[bug] Duplicate posts reach the queue'] });
    expect((await read()).lane).toMatchObject({ _tag: 'TestFindings', redo: null });
  }
  return { dir, root, origin, parent, t, branch, ref, remote, tip, info, run, read };
};

type World = Awaited<ReturnType<typeof world>>;
const getAssignment = async (w: World, mark: string, operator: string | null = null) => {
  const assignment = await w.run(next(w.t, operator), writer(mark));
  if (assignment.mover !== 'agent' || assignment.step !== 'Fix') throw new Error(`Expected Fix, got ${assignment.step}`);
  return assignment;
};
const acceptedTests = async (w: World) => {
  const kept = await w.read();
  const written = kept.events.filter(e => e._tag === 'TestsWritten');
  expect(written).toHaveLength(1);
  const accepted = written[0]!;
  expect(kept.lane).toMatchObject({ _tag: 'Fix', problem: { tests: { sha: accepted.sha, files: accepted.files } } });
  return accepted;
};

it('a review fixer can reconcile a sibling of the findings commit through its assigned workspace', async () => {
  const w = await world('review');
  const first = await getAssignment(w, 'review');
  const tests = await acceptedTests(w);
  const file = draft('review').files[0]!;
  expect(w.remote()).toBe(tests.sha);
  const cwd = await checkout(w.root, first);
  const fix = commit(cwd, 'src/posts.ts', 'export const post = () => 1;');
  expect(git(cwd, 'rev-parse', `${fix}^`)).toBe(tests.sha);
  expect((await w.run(fixed(w.t, cwd, report, first.attempt)))._tag).toBe('Check');
  expect(w.remote()).toBe(fix);
  const owner = commit(w.root, 'owner.txt', 'Preserve the owner change');
  expect(git(w.root, 'rev-parse', `${owner}^`)).toBe(git(w.root, 'rev-parse', `${tests.sha}^`));
  git(w.root, 'push', '-q', '--force', 'origin', `${owner}:${w.ref}`);
  const replacement = await getAssignment(w, 'unused');
  const fresh = await checkout(w.root, replacement);
  // The competing head is already on origin. Only the assigned fixer integrates the missing work.
  git(fresh, 'merge', '--no-edit', fix);
  expect(git(fresh, 'merge-base', 'HEAD', owner)).toBe(owner);
  expect(readFileSync(join(fresh, file.path), 'utf8')).toBe(file.text);
  expect((await w.run(fixed(w.t, fresh, report, replacement.attempt)))._tag).toBe('Check');
  const head = w.remote();
  expect(git(w.origin, 'merge-base', owner, head)).toBe(owner);
  expect(git(w.origin, 'merge-base', fix, head)).toBe(fix);
  expect(git(w.origin, 'show', `${head}:owner.txt`)).toBe('Preserve the owner change');
  expect(git(w.origin, 'show', `${head}:src/posts.ts`)).toBe('export const post = () => 1;');
  expect(git(w.origin, 'show', `${head}:${file.path}`)).toBe(file.text.trim());
}, 60000);

it('takeover at the findings append gives the fixer exactly the draft recorded by the winning event', async () => {
  for (const published of [false, true]) {
    const w = await world('review', published);
    let interrupted = false;
    const original = Effect.gen(function* () {
      const store = yield* Store;
      const cut = Store.of({ ...store,
        append: (r, n, kept, event, rules) => {
          if (event._tag !== 'TestsWritten') return store.append(r, n, kept, event, rules);
          return Effect.sync(() => { interrupted = true; }).pipe(Effect.andThen(Effect.die('operator stopped before TestsWritten')));
        },
      });
      return yield* next(w.t, 'original').pipe(Effect.provideService(Store, cut));
    });
    const exit = await w.run(Effect.exit(original), writer('interrupted'));
    expect(interrupted).toBe(true);
    expect(exit._tag).toBe('Failure');
    await w.run(claim(w.t, 'replacement', true));
    const assignment = await getAssignment(w, 'replacement', 'replacement');
    const accepted = await acceptedTests(w);
    const alternatives = ['interrupted', 'replacement'].map(mark => draft(mark).files[0]!);
    expect(accepted.files).toHaveLength(1);
    const winner = alternatives.find(file => file.path === accepted.files[0]);
    if (!winner) throw new Error('Neither submitted draft was accepted');
    const cwd = await checkout(w.root, assignment);
    const supplied = readdirSync(join(cwd, 'src')).filter(name => name.endsWith('.test.ts')).map(name => `src/${name}`);
    expect.soft(supplied, published ? 'published fixer' : 'local fixer').toEqual([winner.path]);
    expect(readFileSync(join(cwd, winner.path), 'utf8')).toBe(winner.text);
    expect.soft(git(w.root, 'diff', '--name-only', w.parent, accepted.sha, '--', 'src/*.test.ts')).toBe(winner.path);
    expect(w.tip()).toBe(accepted.sha);
    if (published) expect(w.remote()).toBe(accepted.sha);
  }
}, 60000);

// This process runs while the original synchronous Git push is returning. It opens
// the same ledger independently and drives real recovery, review and test writing.
const recover = `
import { execFileSync } from 'node:child_process';
import { readFileSync, writeFileSync } from 'node:fs';
import { Effect } from 'effect';
import { Forge } from './forge.ts';
import { Lean } from './lean.ts';
import { laneRef } from './local.ts';
import { reviewForm } from './review.ts';
import { layer } from './store.ts';
import { next, status } from './work.ts';
const { t, origin, ref, branch, info, fix, review, draft, usage, marker } = JSON.parse(readFileSync(process.env.CIRAK_RACE_INPUT, 'utf8'));
const rev = (dir, name) => execFileSync('git', ['-C', dir, 'rev-parse', name], { encoding: 'utf8' }).trim();
const remote = () => rev(origin, ref);
if (remote() !== fix) throw new Error('Original push did not publish the fix');
const forge = Forge.of({
  issue: () => Effect.succeed(info),
  pr: () => Effect.sync(() => ({ branch, url: info.url, state: 'open', head: remote(), merged: null })),
  comment: () => Effect.succeed({ url: info.url }), setLabel: () => Effect.void,
  defaultBranch: () => Effect.succeed('main'), canonical: repo => Effect.succeed(repo),
});
const lean = Lean.of({ run: ask => Effect.succeed({ session: 'recovery',
  form: ask.form === reviewForm ? review : draft, usd: 0.01, usage }) });
const run = effect => Effect.runPromise(effect.pipe(Effect.provideService(Forge, forge), Effect.provideService(Lean, lean), Effect.provide(layer)));
const before = await run(status(t));
if (before.lane._tag !== 'Check' || before.events.at(-1)?.sha !== fix) throw new Error('Missing accepted fix');
const assignment = await run(next(t));
const kept = await run(status(t));
const accepted = kept.events.findLast(e => e._tag === 'TestsWritten');
if (assignment.step !== 'Fix' || !accepted) throw new Error(JSON.stringify(kept.lane));
writeFileSync(marker, JSON.stringify({ sha: accepted.sha, local: rev(t.root, laneRef(t.issue)), remote: remote() }));
`;

it('returning from an older published fix push preserves the recovered findings descendant on both refs', async () => {
  const w = await world('ci');
  const assignment = await getAssignment(w, 'unused');
  const cwd = await checkout(w.root, assignment);
  const fix = commit(cwd, 'deduplication.txt', 'Fixer change');
  const bin = join(w.dir, 'bin');
  mkdirSync(bin);
  const marker = join(w.dir, 'recovered.json');
  const input = join(w.dir, 'race.json');
  const script = join(w.dir, 'recovery.mjs');
  const errors = join(w.dir, 'recovery.log');
  writeFileSync(script, recover);
  writeFileSync(input, JSON.stringify({ t: w.t, origin: w.origin, ref: w.ref, branch: w.branch,
    info: w.info, fix, review: failedReview, draft: draft('descendant'), usage, marker }));
  // Restore PATH before invoking Git or the recovering process. Its own push must run normally.
  writeFileSync(join(bin, 'git'), `#!/bin/sh
PATH="$CIRAK_RACE_PATH"
export PATH
for arg in "$@"; do
  if [ "$arg" = push ]; then
    git "$@" || exit $?
    if [ ! -f "$CIRAK_RACE_MARKER" ]; then
      cd "$CIRAK_RACE_SRC" || exit 1
      "$CIRAK_RACE_NODE" --input-type=module < "$CIRAK_RACE_SCRIPT" > "$CIRAK_RACE_LOG" 2>&1 || exit 1
    fi
    exit 0
  fi
done
exec git "$@"
`, { mode: 0o755 });
  const path = process.env.PATH!;
  vi.stubEnv('CIRAK_RACE_PATH', path);
  vi.stubEnv('CIRAK_RACE_INPUT', input);
  vi.stubEnv('CIRAK_RACE_SCRIPT', script);
  vi.stubEnv('CIRAK_RACE_MARKER', marker);
  vi.stubEnv('CIRAK_RACE_LOG', errors);
  vi.stubEnv('CIRAK_RACE_SRC', fileURLToPath(new URL('.', import.meta.url)));
  vi.stubEnv('CIRAK_RACE_NODE', process.execPath);
  vi.stubEnv('PATH', `${bin}:${path}`);
  try {
    await w.run(Effect.exit(fixed(w.t, cwd, report, assignment.attempt)));
  } finally {
    vi.stubEnv('PATH', path);
  }
  expect(existsSync(marker), existsSync(errors) ? readFileSync(errors, 'utf8') : 'The published push did not run recovery').toBe(true);
  const recovered = JSON.parse(readFileSync(marker, 'utf8')) as { sha: string; local: string; remote: string };
  const accepted = await acceptedTests(w);
  expect(accepted.files).toContain('src/descendant.test.ts');
  expect(accepted.sha).not.toBe(fix);
  expect(git(w.root, 'merge-base', fix, accepted.sha)).toBe(fix);
  expect(recovered).toEqual({ sha: accepted.sha, local: accepted.sha, remote: accepted.sha });
  // Read the refs directly. Fetching the lane here would repair the regression.
  expect(w.remote()).toBe(accepted.sha);
  expect(w.tip()).toBe(accepted.sha);
}, 60000);
