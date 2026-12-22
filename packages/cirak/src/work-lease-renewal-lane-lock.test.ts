import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Effect, Layer, Logger } from 'effect';
import { TestClock } from 'effect/testing';
import { afterEach, expect, it, vi } from 'vitest';
import { defaults, rulesOf } from './config.ts';
import { Forge } from './forge.ts';
import type { Event } from './lane.ts';
import { Lean } from './lean.ts';
import { Store, layer as storeLayer } from './store.ts';
import { next, type Target } from './work.ts';

const repo = { owner: 'acme', name: 'renewal' };
const issue = 74;
const operator = 'lone-operator';
const rulesPr = 20;
const file = 'src/rules.ts';
const url = 'https://example.invalid/issues/74';

const dirs: string[] = [];
afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

const git = (cwd: string, ...args: string[]) =>
  execFileSync('git', ['-C', cwd, ...args], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();

const world = () => {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'cirak-renewal-')));
  dirs.push(dir);
  vi.stubEnv('HOME', dir);
  vi.stubEnv('CIRAK_HOME', join(dir, '.cirak'));
  vi.stubEnv('XDG_CONFIG_HOME', join(dir, 'config'));
  const origin = join(dir, 'origin.git');
  const root = join(dir, 'project');
  git(dir, 'init', '-q', '--bare', '-b', 'main', origin);
  git(dir, 'init', '-q', '-b', 'main', root);
  git(root, 'config', 'user.name', 'Test Writer');
  git(root, 'config', 'user.email', 'writer@example.invalid');
  git(root, 'config', 'commit.gpgsign', 'false');
  mkdirSync(join(root, 'src'));
  writeFileSync(join(root, file), 'export const rule = 1;\n');
  git(root, 'add', '-A');
  git(root, 'commit', '-qm', 'base');
  git(root, 'remote', 'add', 'origin', origin);
  git(root, 'push', '-q', 'origin', 'main');
  const t: Target = { root, repo, issue, config: { ...defaults, checks: [{ name: 'ok', run: ['true'] }], within: 60 } };
  return { origin, t };
};

const passingReview = {
  rows: [{ id: 'c1', grade: 'pass', where: [{ file, first: 1, last: 1 }], says: 'read the changed line', limit: null }],
  findings: [{
    kind: 'code', source: 'criterion', ref: 'c1', file: null, fault: 'the wording could be shorter',
    at: { file, first: 1, last: 1 }, proof: 'read the line', wants: 'a shorter sentence', seen: 'read', blocking: false,
  }],
  skipped: [],
  gaps: [],
};

const seed: Event[] = [
  { _tag: 'Triaged', doneWhen: ['Each post arrives once'] },
  { _tag: 'Planned', plan: 'Clarify the rule first', exam: [{ path: file, change: 'Require one delivery', why: 'Prevent duplicate posts' }] },
  { _tag: 'PlanApproved' },
];

// Lets every fiber that can run do so, without waiting on real time.
const settle = Effect.promise(async () => {
  for (let i = 0; i < 4; i++) await new Promise<void>((resolve) => setImmediate(resolve));
});

it('a lone operator keeps its lease through the next step when a renewal comes due while its own accept step holds the lane lock', async () => {
  const { origin, t } = world();
  const rules = rulesOf(t.config);

  // The lease reads Date and the sleeps read Effect's clock. Both move together, a second at a time.
  const began = Date.UTC(2027, 0, 1);
  let now = began;
  vi.spyOn(Date, 'now').mockImplementation(() => now);
  const pass = (seconds: number) => Effect.gen(function* () {
    for (let i = 0; i < seconds; i++) {
      yield* settle;
      now += 1000;
      yield* TestClock.adjust('1 second');
    }
    yield* settle;
  });

  // GitHub shows the pushed head 20 seconds after the PR opens, so the first renewal lands inside that wait.
  let branch = '';
  let openedAt = 0;
  let shown = false;
  let startLag!: () => void;
  const lagging = new Promise<void>((resolve) => { startLag = resolve; });
  const unused = () => Effect.die('Unexpected forge operation');
  const forge = Forge.of({
    canonical: (r) => Effect.succeed(r),
    defaultBranch: () => Effect.succeed('main'),
    issue: () => Effect.succeed({ title: 'Deliver posts', body: 'Deliver each post once.', open: true, url }),
    prFor: () => Effect.succeed(null),
    openPr: (_repo, pr) => Effect.sync(() => {
      branch = pr.head;
      openedAt = now;
      return rulesPr;
    }),
    pr: () => Effect.sync(() => {
      if (now - openedAt >= 20_000) shown = true;
      else startLag();
      const head = shown ? git(origin, 'rev-parse', `refs/heads/${branch}`) : '0'.repeat(40);
      return { url, branch, head, state: 'open' as const, merged: null };
    }),
    comment: () => Effect.succeed({ url: `${url}#comment` }),
    setLabel: () => Effect.void,
    issues: unused, closeIssue: unused, login: unused, reviews: unused, checkRuns: unused, merge: unused,
  });

  const lapsed: number[] = [];
  let asks = 0;

  const { result, kept } = await Effect.runPromise(
    Effect.gen(function* () {
      yield* TestClock.setTime(began);
      const store = yield* Store;
      let lane = yield* store.read(repo, issue, rules);
      for (const event of seed) lane = yield* store.append(repo, issue, lane, event, rules);
      expect(lane.lane._tag).toBe('Exam');

      const lean = Lean.of({
        run: () => Effect.gen(function* () {
          asks += 1;
          const usage = { input: 1, output: 1, cacheRead: 0, cacheWrite: 0 };
          if (asks === 1) {
            // The writer ends 50 seconds in: ten seconds before the first renewal.
            yield* pass(50);
            return { session: 'writer', form: { stuck: null, files: [{ path: file, text: 'export const rule = 2;\n' }] }, usd: 0, usage };
          }
          if (asks > 2) return yield* Effect.die('Unexpected agent run');
          // The review takes five minutes, longer than a lease lives without a renewal.
          for (let i = 0; i < 30; i++) {
            yield* pass(10);
            const { lease } = yield* store.lease(repo, issue).pipe(Effect.orDie);
            if (lease === null || lease.holder !== operator || lease.until <= now) lapsed.push((now - began) / 1000);
          }
          return { session: 'reviewer', form: passingReview, usd: 0, usage };
        }),
      });

      // Time passes on its own while the accept step waits for GitHub.
      yield* Effect.forkChild(Effect.gen(function* () {
        yield* Effect.promise(() => lagging);
        while (!shown) yield* pass(1);
      }));

      const result = yield* next(t, operator).pipe(
        Effect.provideService(Lean, lean),
        Effect.provideService(Forge, forge),
        Effect.result,
      );
      return { result, kept: yield* store.read(repo, issue, rules) };
    }).pipe(Effect.provide(Layer.mergeAll(storeLayer, TestClock.layer(), Logger.layer([Logger.make(() => {})])))),
  );

  // Both agents ran, so the run got past the accept step and through the review.
  expect(asks).toBe(2);
  expect.soft(lapsed, 'seconds at which the operator had lost its lease').toEqual([]);
  expect.soft(result._tag === 'Failure' ? String(result.failure) : 'finished').toBe('finished');
  expect.soft(kept.events.map((event) => event._tag)).toContain('ExamReviewed');
  expect(kept.lane._tag).toBe('AwaitExamOk');
}, 60000);
