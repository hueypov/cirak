import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import * as MemoryLedger from '@kalfa/ledger/memory';
import { Effect, Layer } from 'effect';
import { afterEach, expect, it, vi } from 'vitest';
import { defaults, rulesOf } from './config.ts';
import { Forge, type Repo } from './forge.ts';
import type { Event } from './lane.ts';
import { Lean } from './lean.ts';
import { laneRef, workspace } from './local.ts';
import type { Report } from './report.ts';
import { Store, testLayer } from './store.ts';
import { branchOf, built, claim, next, record, type Target } from './work.ts';

const repo: Repo = { owner: 'acme', name: 'delivery' };
const issue = 74;
const original = 'Deliver through the amber queue.';
const edited = 'Deliver through the violet queue.';
const report: Report = { summary: 'Updated delivery', deviations: [], notes: [] };
const stuck: Event = { _tag: 'Stuck', reason: 'The amber queue is unavailable' };
const roots: string[] = [];

afterEach(() => {
  vi.unstubAllEnvs();
  for (const dir of roots.splice(0)) rmSync(dir, { recursive: true, force: true });
});

const git = (cwd: string, ...args: string[]) =>
  execFileSync('git', ['-C', cwd, ...args], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();

const commit = (cwd: string, value: string) => {
  writeFileSync(join(cwd, 'delivery.ts'), `export const queue = ${JSON.stringify(value)};\n`);
  git(cwd, 'add', 'delivery.ts');
  git(cwd, 'commit', '-qm', value);
  return git(cwd, 'rev-parse', 'HEAD');
};

const setup = async () => {
  const dir = mkdtempSync(join(tmpdir(), 'cirak-child-attempt-'));
  roots.push(dir);
  vi.stubEnv('HOME', dir);
  vi.stubEnv('CIRAK_HOME', join(dir, '.cirak'));
  const root = join(dir, 'project');
  const origin = join(dir, 'origin.git');
  git(dir, 'init', '-q', '--bare', '-b', 'main', origin);
  git(dir, 'init', '-q', '-b', 'main', root);
  git(root, 'config', 'user.name', 'Test Builder');
  git(root, 'config', 'user.email', 'builder@example.invalid');
  git(root, 'config', 'commit.gpgsign', 'false');
  commit(root, 'base');
  git(root, 'remote', 'add', 'origin', origin);
  git(root, 'push', '-q', 'origin', 'main');
  const accepted = commit(root, 'accepted');
  git(root, 'update-ref', laneRef(issue), accepted);
  const t: Target = { root, repo, issue, config: defaults };
  const rules = rulesOf(t.config);
  const branch = branchOf(t);
  const info = { title: 'Deliver each post once', body: original, open: true, url: 'https://example.invalid/issues/74' };
  const hooks = { onIssue: undefined as (() => Promise<void>) | undefined };
  const unused = () => Effect.die('Unexpected external operation');
  const forge = Forge.of({
    issue: () => Effect.promise(async () => {
      const action = hooks.onIssue;
      hooks.onIssue = undefined;
      if (action) await action();
      return { ...info };
    }),
    comment: () => Effect.succeed({ url: info.url + '#comment' }),
    setLabel: () => Effect.void,
    defaultBranch: () => Effect.succeed('main'),
    pr: unused,
    canonical: unused, issues: unused, openPr: unused, prFor: unused, closeIssue: unused,
    login: unused, reviews: unused, checkRuns: unused, merge: unused,
  });
  const store = await Effect.runPromise(Effect.gen(function* () { return yield* Store; }).pipe(
    Effect.provide(testLayer.pipe(Layer.provide(MemoryLedger.layer()))),
  ));
  const run = <A, E>(effect: Effect.Effect<A, E, Store | Forge | Lean>) =>
    Effect.runPromise(effect.pipe(
      Effect.provideService(Store, store),
      Effect.provideService(Forge, forge),
      Effect.provideService(Lean, Lean.of({ run: unused })),
    ));
  const read = () => run(store.read(repo, issue, rules));
  let kept = await read();
  for (const event of [
    { _tag: 'Triaged', doneWhen: ['Each post is delivered once'] },
    { _tag: 'Planned', plan: 'Choose a delivery queue' },
    { _tag: 'PlanApproved' },
  ] as Event[]) kept = await run(store.append(repo, issue, kept, event, rules));
  expect(kept.lane._tag).toBe('Build');
  const copy = () => workspace(root, repo, issue, 'Build', { _tag: 'Lane', home: { issue, branch, published: false } });
  const assign = async (operator: string | null = null) => {
    const child = await run(next(t, operator));
    if (child.mover !== 'agent' || child.step !== 'Build') throw new Error(`Expected Build, got ${child.step}`);
    return { attempt: child.attempt, cwd: copy() };
  };
  const localTip = () => git(root, 'rev-parse', laneRef(issue));
  return { t, run, read, info, hooks, accepted, assign, copy, localTip };
};

it('a superseded child cannot report through a reconstructed attempt carrying its old issue fingerprint', async () => {
  for (const edit of [false, true]) {
    const w = await setup();
    const first = await w.assign('original-operator');
    commit(first.cwd, 'old child');
    if (edit) w.info.body = edited;
    await w.run(claim(w.t, 'replacement-operator', true));
    const replacement = await w.assign('replacement-operator');
    // The old child knows its own hashes and can work out the current lane position.
    const [position] = replacement.attempt.split('.');
    const [, titleHash, bodyHash] = first.attempt.split('.');
    const forged = `${position}.${titleHash}.${bodyHash}`;
    const before = await w.read();
    const scenario = edit ? 'edited' : 'unchanged';
    await w.run(Effect.exit(record(w.t, 'Build', stuck, forged)));
    expect.soft(await w.read(), `${scenario}: forged Stuck`).toEqual(before);
    await w.run(Effect.exit(built(w.t, first.cwd, report, forged)));
    expect.soft(await w.read(), `${scenario}: forged completion`).toEqual(before);
    expect.soft(w.localTip(), scenario).toBe(w.accepted);
  }
}, 60000);

it('an operator that loses its lease during the build brief issue read issues no usable assignment', async () => {
  const w = await setup();
  let tookOver = false;
  w.hooks.onIssue = async () => {
    await w.run(claim(w.t, 'replacement-operator', true));
    tookOver = true;
  };
  const before = await w.read();
  const outcome = await w.run(Effect.exit(next(w.t, 'original-operator')));
  expect(tookOver).toBe(true);
  const issued = outcome._tag === 'Success' && outcome.value.mover === 'agent' ? outcome.value : null;
  expect.soft(issued, 'The losing operator must not obtain an assignment').toBeNull();
  if (issued) {
    const cwd = w.copy();
    commit(cwd, 'losing operator child');
    await w.run(Effect.exit(built(w.t, cwd, report, issued.attempt)));
    const after = await w.read();
    expect(after.events.some(e => e._tag === 'Built')).toBe(false);
    expect(after.lane._tag).toBe(before.lane._tag);
    expect(w.localTip()).toBe(w.accepted);
  }
}, 60000);
