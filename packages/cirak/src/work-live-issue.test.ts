import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import * as MemoryLedger from '@kalfa/ledger/memory';
import { Effect, Layer } from 'effect';
import { afterEach, expect, it } from 'vitest';
import { defaults, rulesOf } from './config.ts';
import { Forge, ForgeError, type IssueInfo, type Repo } from './forge.ts';
import { apply, fold, start, type Event, type Lane, type Rules } from './lane.ts';
import { Lean, LeanError, type LeanAsk } from './lean.ts';
import { laneRef, workspace } from './local.ts';
import type { Report } from './report.ts';
import { Store, testLayer, type Kept } from './store.ts';
import { built, commentOf, fixed, next, record, say, type Next, type Target } from './work.ts';

const repo: Repo = { owner: 'acme', name: 'posts' };
const issue = 74;
const oldBody = 'Use the amber queue.';
const newBody = 'Use the violet queue instead.';
const oldTitle = 'Deliver a post once';
const newTitle = 'Deliver a post exactly once';
const criteria = ['A post is delivered once', 'An empty post is rejected'] as const;
const triaged: Event = { _tag: 'Triaged', doneWhen: criteria };
const property = { id: 'p1', when: 'a post is submitted', result: 'it is delivered once', why: 'duplicates are visible', behavior: 'new' as const, code: [] };
const planned: Event = { _tag: 'Planned', plan: 'Keep one delivery per post', properties: [property] };
const approved: Event = { _tag: 'PlanApproved' };
const findings = ['[bug] Duplicate posts reach the queue', '[bug] Empty posts reach the queue'] as const;
const testsPath = 'src/accepted.test.ts';
const acceptedText = 'export const accepted = true;\n';
const previousHome = process.env.CIRAK_HOME;
const roots: string[] = [];
afterEach(() => {
  if (previousHome === undefined) delete process.env.CIRAK_HOME;
  else process.env.CIRAK_HOME = previousHome;
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

const git = (cwd: string, ...args: string[]) => execFileSync('git', ['-C', cwd, ...args], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
const commit = (cwd: string, message: string) => {
  git(cwd, 'add', '-A');
  git(cwd, 'commit', '-qm', message);
  return git(cwd, 'rev-parse', 'HEAD');
};

// A reporter with assertion failures for new tests and a distinct module-load failure.
const reporter = `
import { readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
const testResults = readdirSync('src').filter(f => f.endsWith('.test.ts')).map(f => {
  const name = resolve('src', f);
  const source = readFileSync(name, 'utf8');
  if (source.includes('@broken')) return { name, status: 'failed', message: 'ReferenceError: Cannot access posted before initialization', assertionResults: [] };
  const assertionResults = [...source.matchAll(/it\\("([^"]+)"/g)].map(([, title]) => ({
    title, fullName: title, ancestorTitles: [], status: 'failed', failureMessages: ['AssertionError: expected 1 to be 2']
  }));
  return { name, status: assertionResults.length ? 'failed' : 'passed', message: '', assertionResults };
});
writeFileSync(process.argv[2], JSON.stringify({ testResults }));
process.exitCode = 1;
`;

const planForm = (plan: string) => ({
  plan,
  files: [{ path: 'src/posts.ts', new: false }],
  covers: [{ criterion: 'c1', by: 'Deduplicate deliveries' }, { criterion: 'c2', by: 'Validate the post' }],
  properties: [{ when: property.when, result: property.result, why: property.why, behavior: 'new', code: [] }],
  noTestsWhy: null, api: null, exam: [], questions: [], gaps: [], pointers: [], jobs: [],
  doneWhen: criteria.map((text, i) => ({ id: `c${i + 1}`, text })),
  tasks: [{ title: 'Deliver posts', criteria: ['c1', 'c2'], files: ['src/posts.ts'] }],
});

const draft = (mark: string, broken = false) => {
  const path = `src/${mark}.test.ts`;
  const names = [`${mark} duplicate`, `${mark} empty`];
  const text = `import { it, expect } from 'vitest';\n${broken ? '// @broken\nthrow new ReferenceError();\n' : ''}${names.map(name => `it("${name}", () => expect(1).toBe(2));`).join('\n')}\n`;
  return {
    files: [{ path, text }],
    answers: names.map((name, i) => ({ property: `p${i + 1}`, kind: 'test', file: path, name, why: null })),
    plants: [], gaps: [],
  };
};

const written = (sha: string): Event => ({ _tag: 'TestsWritten', sha, files: [testsPath], checked: [{ property: 'p1', result: 'red' }] });
const buildEvents = (sha: string): Event[] => [triaged, planned, approved, written(sha)];
const reviewEvents = (sha: string): Event[] => [...buildEvents(sha), { _tag: 'Built', summary: 'Added posting' }, { _tag: 'ChecksPassed', sha }];
const findingEvents = (sha: string): Event[] => [...reviewEvents(sha), { _tag: 'ReviewFailed', sha, findings }];
const fixEvents = (sha: string): Event[] => [...findingEvents(sha), { _tag: 'TestsWritten', sha, files: [testsPath], checked: [{ property: 'p1', result: 'red' }, { property: 'p2', result: 'red' }] }];
const examEvents = (): Event[] => [triaged, { _tag: 'Planned', plan: 'Clarify the posting rule', properties: [property], exam: [{ path: 'AGENTS.md', change: 'Require one delivery', why: 'Prevent duplicate posts' }] }, approved];

const freshStore = () => Effect.runPromise(Effect.gen(function* () { return yield* Store; }).pipe(Effect.provide(testLayer.pipe(Layer.provide(MemoryLedger.layer())))));

const world = async (mutation = false) => {
  const dir = mkdtempSync(join(tmpdir(), 'cirak-live-'));
  roots.push(dir);
  process.env.CIRAK_HOME = join(dir, 'home');
  const root = join(dir, 'work');
  const origin = join(dir, 'origin.git');
  const runner = join(dir, 'report.mjs');
  writeFileSync(runner, reporter);
  git(dir, 'init', '-q', '--bare', '-b', 'main', origin);
  git(dir, 'init', '-q', '-b', 'main', root);
  git(root, 'config', 'user.name', 'Test Writer');
  git(root, 'config', 'user.email', 'writer@example.invalid');
  git(root, 'config', 'commit.gpgsign', 'false');
  mkdirSync(join(root, 'src'));
  writeFileSync(join(root, 'src/posts.ts'), 'export const post = () => 1;\n');
  commit(root, 'base');
  git(root, 'remote', 'add', 'origin', origin);
  git(root, 'push', '-q', 'origin', 'main');
  writeFileSync(join(root, testsPath), acceptedText);
  writeFileSync(join(root, 'AGENTS.md'), 'Deliver each post once.\n');
  const sha = commit(root, 'accepted work');
  git(root, 'update-ref', laneRef(issue), sha);
  const t: Target = { root, repo, issue, config: {
    ...defaults, rounds: 4, within: 60,
    checks: [{ name: 'local', run: ['true'] }],
    tests: { includes: ['**/*.test.ts'], run: ['node', runner, '{out}'] },
    mutation: { ...defaults.mutation, on: mutation },
  } };
  const rules = rulesOf(t.config);
  let store = await freshStore();
  const info = { title: oldTitle, body: oldBody, url: 'https://example.invalid/issues/74', open: true };
  const state = { offline: false, failedReads: 0, reads: 0 };
  const comments: string[] = [];
  const asks: LeanAsk[] = [];
  const unused = () => Effect.die('Unexpected forge operation');
  const forge = Forge.of({
    canonical: unused, defaultBranch: () => Effect.succeed('main'), openPr: unused, prFor: unused,
    issue: () => Effect.suspend((): Effect.Effect<IssueInfo, ForgeError> => {
      state.reads++;
      if (state.offline) {
        state.failedReads++;
        return Effect.fail(new ForgeError({ operation: 'issue', why: 'temporarily unavailable' }));
      }
      return Effect.succeed({ ...info });
    }),
    issues: () => Effect.succeed([]),
    comment: (_repo, _number, body) => Effect.sync(() => { comments.push(body); return { url: info.url + '#comment' }; }),
    setLabel: () => Effect.void, closeIssue: unused,
    pr: () => Effect.succeed({ head: sha, state: 'open' as const, branch: 'rules', url: info.url, merged: null }),
    login: unused, reviews: unused, checkRuns: unused, merge: unused,
  });
  const read = () => Effect.runPromise(store.read(repo, issue, rules));
  const seed = async (events: readonly Event[]) => {
    let kept = await read();
    for (const event of events) kept = await Effect.runPromise(store.append(repo, issue, kept, event, rules));
    return kept;
  };
  const restart = async () => {
    const saved = await read();
    store = await freshStore();
    const restored = await seed(saved.events);
    expect(restored.lane).toEqual(saved.lane);
  };
  const run = <A, E>(effect: Effect.Effect<A, E, Store | Forge | Lean>, answer?: (ask: LeanAsk, n: number) => unknown, service = store) => {
    const lean = Lean.of({ run: ask => Effect.suspend(() => {
      asks.push(ask);
      if (!answer || asks.length > 12) return Effect.die('Unexpected agent run');
      const form = answer(ask, asks.length);
      if (form instanceof LeanError) return Effect.fail(form);
      return Effect.succeed({ session: `session-${asks.length}`, form, usd: 0.01, usage: { input: 10, output: 2, cacheRead: 0, cacheWrite: 0 } });
    }) });
    return Effect.runPromise(effect.pipe(Effect.provideService(Store, service), Effect.provideService(Forge, forge), Effect.provideService(Lean, lean)));
  };
  const advance = (answer?: (ask: LeanAsk, n: number) => unknown) => run(next(t), answer);
  const tip = () => git(root, 'rev-parse', laneRef(issue));
  const copy = (step: 'Build' | 'Fix') => workspace(root, repo, issue, step, { _tag: 'Lane', home: { issue, branch: 'cirak-74', published: false } });
  return { t, sha, info, state, comments, asks, read, seed, restart, run, advance, tip, copy, store: () => store };
};

type World = Awaited<ReturnType<typeof world>>;
const drops = (kept: Kept) => kept.events.filter(e => e._tag === 'IssueChanged');
const agent = (result: Next) => {
  if (result.mover !== 'agent') throw new Error(`Expected an agent, got ${result.step}`);
  return result;
};
const approval = (result: Next) => {
  expect(result.step).toBe('AwaitPlanOk');
  if (result.mover !== 'person') throw new Error('Expected owner approval');
  return result.ask;
};
const twoPrompts = (w: World, before: string, after: string) => {
  expect(w.asks).toHaveLength(2);
  expect(w.asks[0].prompt).toContain(before);
  expect(w.asks[1].prompt).toContain(after);
  expect(w.asks[1].prompt).not.toContain(before);
  expect(w.asks[1].resume).toBeNull();
  expect(w.asks[1].cwd).not.toBe(w.asks[0].cwd);
};

it('offers only the revised plan after a body edit during planning', async () => {
  const w = await world();
  await w.seed([triaged]);
  const result = await w.advance((ask, n) => {
    if (n === 1) w.info.body = newBody;
    return planForm(ask.prompt.includes(newBody) ? 'Install VioletDelivery' : 'Install AmberDelivery');
  });
  twoPrompts(w, oldBody, newBody);
  const ask = approval(result);
  expect(ask).toContain('VioletDelivery');
  expect(ask).not.toContain('AmberDelivery');
  const kept = await w.read();
  expect(kept.events.filter(e => e._tag === 'Planned')).toEqual([expect.objectContaining({ plan: expect.stringContaining('VioletDelivery') })]);
  expect(w.comments.join('\n')).not.toContain('AmberDelivery');
  const spent = await Effect.runPromise(w.store().spent(repo, issue));
  expect(spent.filter(s => s.step === 'Plan').map(s => s.usd)).toEqual([0.01, 0.01]);
}, 30000);

it('hands the fixer only the findings tests made from the edited body', async () => {
  const w = await world();
  await w.seed(findingEvents(w.sha));
  const result = await w.advance((ask, n) => {
    if (n === 1) w.info.body = newBody;
    return draft(ask.prompt.includes(newBody) ? 'violet' : 'amber');
  });
  twoPrompts(w, oldBody, newBody);
  const fix = agent(result);
  expect(fix.step).toBe('Fix');
  expect(fix.brief).toContain('src/violet.test.ts');
  expect(fix.brief).not.toContain('src/amber.test.ts');
  const kept = await w.read();
  expect(kept.lane).toMatchObject({ _tag: 'Fix', round: 1, problem: { findings, tests: { files: ['src/violet.test.ts'], sha: w.tip() } } });
  expect(kept.events.filter(e => e._tag === 'TestsWritten')).toHaveLength(2);
  expect(drops(kept)).toEqual([{ _tag: 'IssueChanged', step: 'TestFindings', changed: 'body', retry: 1 }]);
  const cwd = w.copy('Fix');
  expect(readFileSync(join(cwd, 'src/violet.test.ts'), 'utf8')).toBe(draft('violet').files[0].text);
  expect(existsSync(join(cwd, 'src/amber.test.ts'))).toBe(false);
  expect(readFileSync(join(cwd, testsPath), 'utf8')).toBe(acceptedText);
}, 30000);

it('retries a stale broken findings draft from the accepted files', async () => {
  const w = await world();
  await w.seed(findingEvents(w.sha));
  const snapshots: { tip: string; head: string; broken: boolean; accepted: string }[] = [];
  const result = await w.advance((ask, n) => {
    snapshots.push({ tip: w.tip(), head: git(ask.cwd, 'rev-parse', 'HEAD'), broken: existsSync(join(ask.cwd, 'src/discarded.test.ts')), accepted: readFileSync(join(ask.cwd, testsPath), 'utf8') });
    if (n === 1) {
      w.info.body = newBody;
      return draft('discarded', true);
    }
    return draft('replacement');
  });
  twoPrompts(w, oldBody, newBody);
  expect(snapshots[1]).toEqual({ tip: w.sha, head: w.sha, broken: false, accepted: acceptedText });
  expect(w.asks[1].prompt).not.toContain('discarded.test.ts');
  expect(w.asks[1].prompt).not.toContain('@broken');
  const kept = await w.read();
  expect(kept.events.some(e => e._tag === 'TestsBroke')).toBe(false);
  expect(kept.lane).toMatchObject({ _tag: 'Fix', round: 1, problem: { tests: { files: ['src/replacement.test.ts'] } } });
  expect(agent(result).step).toBe('Fix');
  expect(git(w.t.root, 'ls-tree', '-r', '--name-only', w.tip())).not.toContain('discarded.test.ts');
}, 30000);

it('retries all eight in-process steps on a title-only edit before accepting a failure', async () => {
  const cases: Array<[string, (sha: string) => Event[]]> = [
    ['Triage', () => []], ['Plan', () => [triaged]], ['Review', reviewEvents],
    ['Exam', examEvents], ['ExamReview', sha => [...examEvents(), { _tag: 'ExamLanded', pr: 7, sha, files: ['AGENTS.md'] }]],
    ['Tests', () => [triaged, planned, approved]], ['TestFindings', findingEvents],
    ['AnswerMutants', sha => [...reviewEvents(sha), { _tag: 'Mutated', sha, found: 1, ran: 1, killed: 0, compileErrors: 0, known: 0, survived: [{ mutant: 'src/posts.ts:1:1:abcdef', mutator: 'NumericLiteral', original: '1', replacement: '2' }] }]],
  ];
  for (const [step, history] of cases) {
    const w = await world(step === 'AnswerMutants');
    const before = await w.seed(history(w.sha));
    expect(before.lane._tag, step).toBe(step);
    const result = await w.advance((_ask, n) => {
      if (n === 1) w.info.title = newTitle;
      return new LeanError({ kind: 'budget', why: 'Controlled stop', usd: 0.01, usage: null });
    });
    expect(w.asks.length, step).toBe(2);
    twoPrompts(w, oldTitle, newTitle);
    for (const ask of w.asks) expect(ask.prompt, step).toContain(oldBody);
    const kept = await w.read();
    expect(kept.events.slice(before.events.length), step).toEqual([
      { _tag: 'IssueChanged', step, changed: 'title', retry: 1 }, expect.objectContaining({ _tag: 'Stuck' }),
    ]);
    expect(result.step, step).toBe('Parked');
    expect(kept.lane).toMatchObject({ _tag: 'Parked', from: { _tag: step } });
  }
}, 120000);

it('records the discarded step, changed fields and consecutive rerun numbers', async () => {
  const w = await world();
  w.info.title = 'Queue';
  w.info.body = 'AB';
  await w.seed([triaged]);
  const result = await w.advance((_ask, n) => {
    // The first edit preserves title + body. The second changes only trailing whitespace.
    if (n === 1) { w.info.title = 'QueueA'; w.info.body = 'B'; }
    if (n === 2) w.info.body = 'B ';
    return planForm(`Delivery design ${n}`);
  });
  expect(approval(result)).toContain('Delivery design 3');
  const kept = await w.read();
  const changed = drops(kept);
  expect(changed).toEqual([
    { _tag: 'IssueChanged', step: 'Plan', changed: 'both', retry: 1 },
    { _tag: 'IssueChanged', step: 'Plan', changed: 'body', retry: 2 },
  ]);
  for (const event of changed) {
    const lane = fold(kept.events.slice(0, kept.events.indexOf(event) + 1), rulesOf(w.t.config));
    const note = commentOf(event, lane);
    expect(note).toMatch(/plan/i);
    expect(note).toMatch(/body|both/i);
    if (event.changed === 'both') expect(note).toMatch(/title|both/i);
    expect(note).toMatch(event.retry === 1 ? /\b1\b|first/i : /\b2\b|second/i);
    expect(w.comments).toContain(note);
  }
}, 30000);

it('leaves the lane and accepted files intact when verification cannot read the issue', async () => {
  const w = await world();
  const before = await w.seed(findingEvents(w.sha));
  await w.run(Effect.exit(next(w.t)), () => {
    w.state.offline = true;
    return draft('unverified');
  });
  expect(w.asks).toHaveLength(1);
  expect(w.state.failedReads).toBeGreaterThan(0);
  expect((await w.read()).lane).toEqual(before.lane);
  expect((await w.read()).events).toEqual(before.events);
  expect(w.tip()).toBe(w.sha);
  expect(git(w.t.root, 'ls-tree', '-r', '--name-only', w.tip())).not.toContain('unverified.test.ts');
  w.state.offline = false;
  const result = await w.advance(() => draft('verified'));
  expect(agent(result).brief).toContain('src/verified.test.ts');
  expect(w.asks).toHaveLength(2);
}, 30000);

const report: Report = { summary: 'Implemented the delivery guard', deviations: [], notes: [] };
const stuck: Event = { _tag: 'Stuck', reason: 'Obsolete queue is unavailable' };
const childWorld = async (step: 'Build' | 'Fix') => {
  const w = await world();
  const before = await w.seed(step === 'Build' ? buildEvents(w.sha) : fixEvents(w.sha));
  expect(before.lane._tag).toBe(step);
  const child = agent(await w.advance());
  expect(child.step).toBe(step);
  expect(child.brief).toContain(oldBody);
  const cwd = w.copy(step);
  writeFileSync(join(cwd, 'src/posts.ts'), 'export const post = () => 2;\n');
  const head = commit(cwd, 'superseded child work');
  return { w, before, child, cwd, head };
};
const checkCommands = (child: Extract<Next, { mover: 'agent' }>) => {
  expect(child.attempt).toEqual(expect.any(String));
  expect(child.attempt.length).toBeGreaterThan(0);
  for (const text of [child.brief, ...(child.followUp ? [child.followUp.message] : [])]) {
    for (const command of [child.step === 'Build' ? 'built' : 'fixed', 'record']) {
      const line = text.split('\n').find(s => s.includes(`cirak ${command} `));
      expect(line).toContain('--attempt');
      expect(line).toContain(child.attempt);
    }
  }
};

it('reassigns stale builds and fixes from the last accepted commit with the edited issue', async () => {
  for (const step of ['Build', 'Fix'] as const) {
    const { w, before, child, cwd, head } = await childWorld(step);
    checkCommands(child);
    w.info.body = newBody;
    await w.run(step === 'Build' ? built(w.t, cwd, report, child.attempt) : fixed(w.t, cwd, report, child.attempt));
    const kept = await w.read();
    expect(kept.lane).toMatchObject(before.lane);
    expect(kept.events.slice(before.events.length)).toEqual([{ _tag: 'IssueChanged', step, changed: 'body', retry: 1 }]);
    expect(w.tip()).toBe(w.sha);
    expect(w.tip()).not.toBe(head);
    const retry = agent(await w.advance());
    expect(retry.step).toBe(step);
    expect(retry.at).toBeGreaterThan(child.at);
    expect(retry.attempt).not.toBe(child.attempt);
    checkCommands(retry);
    expect(retry.brief).toContain(newBody);
    expect(retry.brief).not.toContain(oldBody);
    expect(retry.followUp).toBeUndefined();
    const fresh = w.copy(step);
    expect(fresh).not.toBe(cwd);
    expect(git(fresh, 'rev-parse', 'HEAD')).toBe(w.sha);
    expect(readFileSync(join(fresh, testsPath), 'utf8')).toBe(acceptedText);
    writeFileSync(join(fresh, 'src/posts.ts'), 'export const post = () => 3;\n');
    const accepted = commit(fresh, 'fresh child work');
    const lane = await w.run(step === 'Build' ? built(w.t, fresh, report, retry.attempt) : fixed(w.t, fresh, report, retry.attempt));
    expect(lane._tag).toBe('Check');
    expect(w.tip()).toBe(accepted);
  }
}, 60000);

it('retries stale stuck reports from builders and fixers instead of parking', async () => {
  for (const step of ['Build', 'Fix'] as const) {
    const { w, before, child } = await childWorld(step);
    w.info.title = newTitle;
    await w.run(record(w.t, step, stuck, child.attempt));
    const kept = await w.read();
    expect(kept.lane).toMatchObject(before.lane);
    expect(kept.events.slice(before.events.length)).toEqual([{ _tag: 'IssueChanged', step, changed: 'title', retry: 1 }]);
    const retry = agent(await w.advance());
    expect(retry.step).toBe(step);
    expect(retry.brief).toContain(newTitle);
    expect(retry.brief).not.toContain(oldTitle);
    expect(retry.at).toBeGreaterThan(child.at);
    expect(retry.followUp).toBeUndefined();
    expect(w.tip()).toBe(w.sha);
  }
}, 60000);

it('rejects late success and failure reports even when the issue text returns to its original value', async () => {
  for (const step of ['Build', 'Fix'] as const) {
    const { w, child, cwd } = await childWorld(step);
    w.info.body = newBody;
    await w.run(record(w.t, step, stuck, child.attempt));
    w.info.body = oldBody;
    const retry = agent(await w.advance());
    expect(retry.step).toBe(step);
    expect(retry.attempt).not.toBe(child.attempt);
    const before = await w.read();
    const late = step === 'Build' ? built(w.t, cwd, report, child.attempt) : fixed(w.t, cwd, report, child.attempt);
    await w.run(Effect.exit(late));
    expect(await w.read()).toEqual(before);
    expect(w.tip()).toBe(w.sha);
    await w.run(Effect.exit(record(w.t, step, stuck, child.attempt)));
    expect(await w.read()).toEqual(before);
    expect(w.tip()).toBe(w.sha);
    const fresh = w.copy(step);
    writeFileSync(join(fresh, 'src/posts.ts'), 'export const post = () => 4;\n');
    const head = commit(fresh, 'replacement');
    await w.run(step === 'Build' ? built(w.t, fresh, report, retry.attempt) : fixed(w.t, fresh, report, retry.attempt));
    expect((await w.read()).lane._tag).toBe('Check');
    expect(w.tip()).toBe(head);
  }
}, 60000);

it('parks after three planning edits across restarts and explains the exhausted allowance', async () => {
  const w = await world();
  await w.seed([triaged]);
  const edit = (_ask: LeanAsk, n: number) => {
    if (n > 3) throw new Error('A fourth planner was started');
    w.info.body = `Owner revision ${n}`;
    return planForm(`Superseded design ${n}`);
  };
  for (const retry of [1, 2]) {
    const store = w.store();
    // Stop this invocation immediately after the durable append, before the next agent starts.
    const interrupted = Store.of({ ...store, append: (r, i, kept, event, rules) =>
      store.append(r, i, kept, event, rules).pipe(Effect.tap(() => event._tag === 'IssueChanged' ? Effect.die('Operator stopped after append') : Effect.void)),
    });
    await w.run(Effect.exit(next(w.t)), edit, interrupted);
    const saved = await w.read();
    expect(w.asks).toHaveLength(retry);
    expect(saved.lane._tag).toBe('Plan');
    expect(drops(saved)).toHaveLength(retry);
    expect(drops(saved).at(-1)).toMatchObject({ step: 'Plan', changed: 'body', retry });
    await w.restart();
  }
  const result = await w.advance(edit);
  expect(w.asks).toHaveLength(3);
  expect(w.asks[1].prompt).toContain('Owner revision 1');
  expect(w.asks[2].prompt).toContain('Owner revision 2');
  expect(result.step).toBe('Parked');
  const kept = await w.read();
  expect(kept.events.some(e => e._tag === 'Planned')).toBe(false);
  expect(kept.lane).toMatchObject({ _tag: 'Parked', from: { _tag: 'Plan' } });
  if (kept.lane._tag !== 'Parked') throw new Error('Expected a parked lane');
  expect(kept.lane.reason).toMatch(/plan/i);
  expect(kept.lane.reason).toMatch(/edit|chang|issue|supersed/i);
  expect(kept.lane.reason).toMatch(/limit|exhaust|spent|too many|repeated|allowance|twice|three|\b[23]\b/i);
  await w.restart();
  expect((await w.advance()).step).toBe('Parked');
  expect(w.asks).toHaveLength(3);
}, 60000);

const rules: Rules = { rounds: 4, askBeforeShip: false, testsFirst: true, mutation: false };
const a = 'a'.repeat(40);
const b = 'b'.repeat(40);
const split: Event = { _tag: 'Planned', plan: 'Split delivery and validation', properties: [property], tasks: [
  { title: 'Delivery', criteria: ['c1'], files: ['src/posts.ts'] },
  { title: 'Validation', criteria: ['c2'], files: ['src/validate.ts'] },
] };
const throughSecondTask: Event[] = [triaged, split, approved, written(a), { _tag: 'TaskBuilt', notes: ['Keep the delivery guard'] }, { _tag: 'ChecksPassed', sha: a }, { _tag: 'ReviewPassed', sha: a }];
const throughReview: Event[] = [...throughSecondTask, { _tag: 'Built', summary: 'Validate input' }, { _tag: 'ChecksPassed', sha: b }];
const throughFindings: Event[] = [...throughReview, { _tag: 'ReviewFailed', sha: b, findings }];
const throughBroken: Event[] = [...throughFindings, { _tag: 'TestsBroke', sha: b, files: ['src/repair.test.ts'], output: 'Load failed' }];
const freshTests: Event = { _tag: 'TestsWritten', sha: a, files: ['src/repair.test.ts'], checked: [{ property: 'p1', result: 'red' }, { property: 'p2', result: 'red' }] };
const traces: Array<{ prefix: Event[]; drop: Event; success: Event }> = [
  { prefix: [], drop: { _tag: 'IssueChanged', step: 'Triage', changed: 'title', retry: 1 }, success: triaged },
  { prefix: [triaged], drop: { _tag: 'IssueChanged', step: 'Plan', changed: 'body', retry: 1 }, success: split },
  { prefix: [triaged, split, approved], drop: { _tag: 'IssueChanged', step: 'Tests', changed: 'both', retry: 1 }, success: written(a) },
  { prefix: throughSecondTask, drop: { _tag: 'IssueChanged', step: 'Build', changed: 'title', retry: 1 }, success: { _tag: 'Built', summary: 'Validate input' } },
  { prefix: throughReview, drop: { _tag: 'IssueChanged', step: 'Review', changed: 'body', retry: 1 }, success: { _tag: 'ReviewFailed', sha: b, findings } },
  { prefix: throughBroken, drop: { _tag: 'IssueChanged', step: 'TestFindings', changed: 'body', retry: 1 }, success: freshTests },
  { prefix: [...throughBroken, freshTests], drop: { _tag: 'IssueChanged', step: 'Fix', changed: 'both', retry: 1 }, success: { _tag: 'Fixed', summary: 'Correct both failures' } },
];
const fromStart = (events: Event[]) => events.reduce<Lane>((lane, event) => apply(lane, event, rules), start);

it('preserves the current work and accepted inputs when applying and replaying a drop', () => {
  for (const { prefix, drop } of traces) {
    const before = fromStart(prefix);
    expect(before).toEqual(fold(prefix, rules));
    if (drop._tag !== 'IssueChanged') throw new Error('Expected an edit event');
    expect(before._tag).toBe(drop.step);
    const original = structuredClone(before);
    const after = apply(before, drop, rules);
    expect(after).toMatchObject(original);
    expect(before).toEqual(original);
    expect(fold([...prefix, drop], rules)).toEqual(after);
  }
  expect(fromStart(throughBroken)).toMatchObject({ _tag: 'TestFindings', tries: 1, redo: { sha: b }, fixing: { task: 1, round: 1, problem: { findings }, brief: { tests: { sha: a } } } });
});

it('advances identically after a drop and a fresh result or the fresh result alone', () => {
  for (const { prefix, drop, success } of traces) {
    const direct = fromStart([...prefix, success]);
    const retried = fromStart([...prefix, drop, success]);
    expect(retried).toEqual(direct);
    expect(fold([...prefix, drop, success], rules)).toEqual(fold([...prefix, success], rules));
    expect(retried._tag).not.toBe('Parked');
  }
  const review = fromStart([...throughReview, { _tag: 'IssueChanged', step: 'Review', changed: 'body', retry: 1 }, { _tag: 'ReviewFailed', sha: b, findings }]);
  expect(review).toMatchObject({ _tag: 'TestFindings', tries: 0, fixing: { task: 1, round: 1 } });
});

it('restores two reruns for a later step and for an explicitly resumed step', async () => {
  const w = await world();
  const triageForm = { answer: 'yes', doneWhen: criteria, rule: null, reason: null, duplicateOf: null, question: null, options: [] };
  const result = await w.advance((_ask, n) => {
    if ([1, 2, 4, 5].includes(n)) w.info.body = `Updated instructions ${n}`;
    return n <= 3 ? triageForm : planForm(`Independent plan ${n}`);
  });
  expect(approval(result)).toContain('Independent plan 6');
  expect(w.asks).toHaveLength(6);
  expect(drops(await w.read()).map(e => [e.step, e.retry])).toEqual([['Triage', 1], ['Triage', 2], ['Plan', 1], ['Plan', 2]]);

  const resumed = await world();
  await resumed.seed([triaged]);
  const parked = await resumed.advance((_ask, n) => {
    if (n <= 3) resumed.info.body = `Edit before resume ${n}`;
    return planForm(`Old plan ${n}`);
  });
  expect(parked.step).toBe('Parked');
  expect(resumed.asks).toHaveLength(3);
  await resumed.run(say(resumed.t, 'resume'));
  const atResume = (await resumed.read()).events.length;
  await resumed.restart();
  const fresh = await resumed.advance((_ask, n) => {
    if (n === 4 || n === 5) resumed.info.body = `Edit after resume ${n}`;
    return planForm(`Resumed plan ${n}`);
  });
  expect(approval(fresh)).toContain('Resumed plan 6');
  expect(resumed.asks).toHaveLength(6);
  const after = (await resumed.read()).events.slice(atResume);
  expect(after.filter(e => e._tag === 'IssueChanged').map(e => e.retry)).toEqual([1, 2]);
}, 90000);

it('offers one plan after one planner run when only issue metadata changes', async () => {
  const w = await world();
  await w.seed([triaged]);
  const result = await w.advance(() => {
    w.info.url = 'https://example.invalid/renamed/issues/74';
    return planForm('Install StableDelivery');
  });
  expect(w.asks).toHaveLength(1);
  expect(w.asks[0].prompt).toContain(oldTitle);
  expect(w.asks[0].prompt).toContain(oldBody);
  expect(approval(result)).toContain('StableDelivery');
  const kept = await w.read();
  expect(kept.events.filter(e => e._tag === 'Planned')).toHaveLength(1);
  expect(kept.lane).toMatchObject({ _tag: 'AwaitPlanOk', plan: expect.stringContaining('StableDelivery') });
}, 30000);
