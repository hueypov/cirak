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
import { branchOf, built, claim, fixed, next, record, type Target } from './work.ts';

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

const setup = async (step: 'Build' | 'Fix') => {
  const dir = mkdtempSync(join(tmpdir(), 'cirak-child-recovery-'));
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
  const published = step === 'Fix';
  const remoteRef = `refs/heads/${branch}`;
  if (published) git(root, 'push', '-q', 'origin', `${accepted}:${remoteRef}`);
  const info = { title: 'Deliver each post once', body: original, open: true, url: 'https://example.invalid/issues/74' };
  const unused = () => Effect.die('Unexpected external operation');
  const forge = Forge.of({
    issue: () => Effect.succeed({ ...info }),
    comment: () => Effect.succeed({ url: info.url + '#comment' }),
    setLabel: () => Effect.void,
    defaultBranch: () => Effect.succeed('main'),
    pr: () => Effect.sync(() => ({ head: git(origin, 'rev-parse', remoteRef), state: 'open' as const, branch, url: info.url, merged: null })),
    canonical: unused, issues: unused, openPr: unused, prFor: unused, closeIssue: unused,
    login: unused, reviews: unused, checkRuns: unused, merge: unused,
  });
  const store = await Effect.runPromise(Effect.gen(function* () { return yield* Store; }).pipe(
    Effect.provide(testLayer.pipe(Layer.provide(MemoryLedger.layer()))),
  ));
  const run = <A, E>(effect: Effect.Effect<A, E, Store | Forge | Lean>, service = store) =>
    Effect.runPromise(effect.pipe(
      Effect.provideService(Store, service),
      Effect.provideService(Forge, forge),
      Effect.provideService(Lean, Lean.of({ run: unused })),
    ));
  const read = () => run(store.read(repo, issue, rules));
  const events: Event[] = [
    { _tag: 'Triaged', doneWhen: ['Each post is delivered once'] },
    { _tag: 'Planned', plan: 'Choose a delivery queue' },
    { _tag: 'PlanApproved' },
  ];
  if (published) events.push(
    { _tag: 'Built', summary: 'Added delivery' },
    { _tag: 'ChecksPassed', sha: accepted },
    { _tag: 'ReviewPassed', sha: accepted },
    { _tag: 'Published', pr: 91 },
    { _tag: 'CiFailed', sha: accepted, output: 'Delivery check failed' },
  );
  let kept = await read();
  for (const event of events) kept = await run(store.append(repo, issue, kept, event, rules));
  expect(kept.lane._tag).toBe(step);
  const assign = async (operator: string | null = null) => {
    const child = await run(next(t, operator));
    if (child.mover !== 'agent' || child.step !== step) throw new Error(`Expected ${step}, got ${child.step}`);
    expect(child.brief).toContain(info.body);
    const cwd = workspace(root, repo, issue, step, { _tag: 'Lane', home: { issue, branch, published } });
    return { attempt: child.attempt, cwd };
  };
  const finish = (child: { cwd: string; attempt: string }) => step === 'Build'
    ? built(t, child.cwd, report, child.attempt)
    : fixed(t, child.cwd, report, child.attempt);
  const fail = (child: { attempt: string }) => record(t, step, stuck, child.attempt);
  const localTip = () => git(root, 'rev-parse', laneRef(issue));
  const remoteTip = () => git(origin, 'rev-parse', remoteRef);
  return { t, store, run, read, info, accepted, assign, finish, fail, localTip, remoteTip };
};

it('recovers interrupted builds and published fixes without carrying discarded commits into the replacement', async () => {
  for (const step of ['Fix', 'Build'] as const) {
    const w = await setup(step);
    const child = await w.assign();
    const discarded = commit(child.cwd, 'superseded');
    expect(discarded).not.toBe(w.accepted);
    const before = await w.read();
    let interrupted = false;
    // Lose the completion at the ledger boundary. All Git operations before it are real.
    const interruptedStore = Store.of({
      ...w.store,
      append: (repo, issue, kept, event, rules) => {
        if (event._tag === (step === 'Fix' ? 'Fixed' : 'Built')) {
          interrupted = true;
          return Effect.die('Interrupted before recording completion');
        }
        return w.store.append(repo, issue, kept, event, rules);
      },
    });
    const result = await w.run(Effect.exit(w.finish(child)), interruptedStore);
    expect(interrupted).toBe(true);
    expect(result._tag).toBe('Failure');
    expect((await w.read()).lane._tag).toBe(step);
    w.info.body = edited;
    // A repeated fixed command may refuse a copy already at the saved tip.
    // In that case the child reports the refusal using its original attempt.
    await w.run(Effect.exit(w.finish(child)));
    const afterRetry = await w.read();
    if (!afterRetry.events.slice(before.events.length).some(e => e._tag === 'IssueChanged')) {
      await w.run(Effect.exit(w.fail(child)));
    }
    const recovered = await w.read();
    const changes = recovered.events.slice(before.events.length);
    expect(changes.filter(e => e._tag === 'IssueChanged')).toEqual([
      expect.objectContaining({ step, changed: 'body', retry: 1 }),
    ]);
    expect(changes.some(e => e._tag === 'Built' || e._tag === 'Fixed')).toBe(false);
    expect(recovered.lane._tag).toBe(step);
    const replacement = await w.assign();
    expect.soft(git(replacement.cwd, 'rev-parse', 'HEAD'), `${step} replacement`).toBe(w.accepted);
    expect.soft(w.localTip(), `${step} saved lane`).toBe(w.accepted);
    if (step === 'Fix') expect.soft(w.remoteTip(), 'published PR branch').toBe(w.accepted);
  }
}, 60000);

it('supersedes outstanding children on takeover before any result even when the issue text is unchanged', async () => {
  for (const step of ['Build', 'Fix'] as const) {
    for (const edit of [false, true]) {
      const w = await setup(step);
      const first = await w.assign('original-operator');
      commit(first.cwd, 'old child');
      if (edit) w.info.body = edited;
      await w.run(claim(w.t, 'replacement-operator', true));
      const replacement = await w.assign('replacement-operator');
      const before = await w.read();
      const scenario = `${step}, ${edit ? 'edited' : 'unchanged'}`;
      await w.run(Effect.exit(w.fail(first)));
      const afterFailure = await w.read();
      expect.soft(afterFailure, `${scenario} late Stuck`).toEqual(before);
      await w.run(Effect.exit(w.finish(first)));
      const afterSuccess = await w.read();
      expect.soft(afterSuccess, `${scenario} late completion`).toEqual(before);
      expect.soft(w.localTip(), scenario).toBe(w.accepted);
      if (step === 'Fix') expect.soft(w.remoteTip(), scenario).toBe(w.accepted);
      // Keep exercising both takeover sequences even if a stale report already moved this lane.
      if (afterSuccess.revision !== before.revision) continue;
      const fresh = commit(replacement.cwd, 'replacement child');
      const lane = await w.run(w.finish(replacement));
      expect(lane._tag).toBe('Check');
      expect(w.localTip()).toBe(fresh);
      if (step === 'Fix') expect(w.remoteTip()).toBe(fresh);
    }
  }
}, 60000);
