import { execFileSync } from 'node:child_process';
import { mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import * as MemoryLedger from '@kalfa/ledger/memory';
import { Effect, Layer } from 'effect';
import { afterEach, expect, it } from 'vitest';
import { briefOf, followUpOf, type AgentLane } from './briefs.ts';
import { defaults, rulesOf, type Config } from './config.ts';
import { examPrompt } from './exam.ts';
import { Forge, type IssueInfo, type Repo } from './forge.ts';
import { fold, type Event } from './lane.ts';
import { Lean, type LeanAsk } from './lean.ts';
import { mutantsPrompt } from './mutation.ts';
import type { Decision, Ticket } from './review.ts';
import { Store, testLayer } from './store.ts';
import { findingProperties, writerPrompt } from './testwriter.ts';
import { next, type Target } from './work.ts';

const repo: Repo = { owner: 'acme', name: 'moves' };
const issue = 76;
const config: Config = {
  ...defaults,
  tests: { ...defaults.tests, run: ['node', 'run.mjs', '{out}'] },
  mutation: { ...defaults.mutation, on: false },
  agents: { ...defaults.agents, fix: { ...defaults.agents.fix, model: defaults.agents.build.model } },
};
const question = 'Which layer owns duplicate requests?';
const answer = 'The upstream queue owns them.';
const decisions: Decision[] = [{ id: 'q1', ask: question, answer }];
const first = '## Owner decision (review round 2)\nDo not add a guard in move.\n\n### Scope\nKeep the existing return value.';
const second = '## Owner decision — reporting\nReport duplicate requests upstream.\n\n### Notes\n#### Audit\nRetain the original request id.';
const ordinary = 'Add a guard immediately, even if the queue rejects duplicates.';
const body = [ordinary, first, '## Background\nThe prototype used a counter.', '```markdown\n## Owner decision (example)\nInstall the sample guard.\n```', second, '# Appendix\nThis paragraph is ticket data.'].join('\n\n');
const info = (text: string): IssueInfo => ({ title: 'Handle duplicate moves', body: text, open: true, url: 'https://github.com/acme/moves/issues/76' });
const previous = 'Earlier reproduction instructions.\n\n## Owner decision (draft)\nA local guard is acceptable.';
const plan = 'Implement the approved move protocol.';
const finding = '[bug] Add the missing duplicate guard in move';
const planFile = 'protocol.test.ts';
const findingFile = 'duplicate-guard.test.ts';
const prop = { id: 'p1', when: 'a move is repeated', result: 'the duplicate guard rejects the move', why: 'avoid double application', behavior: 'new' as const, code: [] };
const change = { path: 'AGENTS.md', change: 'Require a duplicate guard in move', why: 'the approved protocol' };
const survivor = { mutant: 'move.ts:1:21:abcdef', mutator: 'BooleanLiteral', original: 'true', replacement: 'false' };
const sha = 'a'.repeat(40);
const triage: Event[] = [
  { _tag: 'Asked', question }, { _tag: 'Answered', answer },
  { _tag: 'Triaged', doneWhen: ['A repeated move is handled once'] },
];
const approved = (exam = false): Event[] => [
  ...triage,
  { _tag: 'Planned', plan, properties: [prop], ...(exam ? { exam: [change] as [typeof change] } : {}) },
  { _tag: 'PlanApproved' },
];
const written = (head: string, file: string): Event => ({ _tag: 'TestsWritten', sha: head, files: [file], checked: [{ property: 'p1', result: 'red' }] });
const toBuild = (head: string): Event[] => [...approved(), written(head, planFile)];
const checked = (head: string): Event[] => [{ _tag: 'Built' }, { _tag: 'ChecksPassed', sha: head }];
const failed = (head: string): Event => ({ _tag: 'ReviewFailed', sha: head, findings: [finding] });
const afterBuild = (head: string): Event[] => [...checked(head), failed(head), written(head, findingFile)];
function agent(events: Event[]): AgentLane {
  const lane = fold(events, rulesOf(config));
  if (lane._tag !== 'Build' && lane._tag !== 'Fix') throw new Error(`Unexpected fixture step ${lane._tag}`);
  return lane;
}
const build = agent(toBuild(sha));
const fix = agent([...toBuild(sha), ...afterBuild(sha)]);
const follow: (lane: AgentLane, repo: Repo, issue: number, config: Config, decisions: ReadonlyArray<Decision>, ticket?: Ticket) => ReturnType<typeof followUpOf> = followUpOf;

function briefs(text = body, calls: Decision[] = decisions) {
  const ticket = info(text);
  const common = { issue: '#76', ticket, decisions: calls };
  const tests = { ...common, plan, base: sha, api: null, box: { includes: ['**/*.test.ts'], taken: [] }, testCommand: config.tests.run, redo: null };
  const exam = { ...common, changes: [change], redo: null };
  const again = follow(fix, repo, issue, config, calls, ticket).followUp;
  if (!again) throw new Error('Expected the same-model fix to offer a follow-up');
  return [
    { job: 'build', prompt: briefOf(build, repo, issue, ticket, config, calls), work: [plan, planFile] },
    { job: 'fresh fix', prompt: briefOf(fix, repo, issue, ticket, config, calls), work: [plan, finding, planFile, findingFile] },
    { job: 'returning fix', prompt: again.message, work: [plan, finding, planFile, findingFile] },
    { job: 'plan tests', prompt: writerPrompt({ ...tests, on: 'default', properties: [prop] }), work: [plan, prop.result] },
    { job: 'findings tests', prompt: writerPrompt({ ...tests, on: 'head', properties: findingProperties([finding]) }), work: [plan, finding] },
    { job: 'mutants', prompt: mutantsPrompt({ ...common, head: sha, survived: [survivor], properties: [prop], includes: tests.box.includes, taken: [], note: null }), work: [survivor.mutant, prop.result] },
    { job: 'exam', prompt: examPrompt(exam), work: [change.change] },
  ];
}

// Read the delivered Markdown. A heading inside a fenced ticket or decision is data.
function headings(prompt: string) {
  const result: Array<{ title: string; level: number; at: number; end: number }> = [];
  let fence = '';
  for (const match of prompt.matchAll(/^.*$/gm)) {
    const line = match[0];
    if (fence) {
      if (line.trim().startsWith(fence) && [...line.trim()].every(c => c === fence[0])) fence = '';
      continue;
    }
    const opening = /^ {0,3}(`{3,}|~{3,})/.exec(line);
    if (opening) { fence = opening[1]; continue; }
    const h = /^(#{1,6})\s+(.+?)\s*#*\s*$/.exec(line);
    if (h) result.push({ title: h[2].replace(/:$/, ''), level: h[1].length, at: match.index!, end: match.index! + line.length });
  }
  return result;
}
function slot(prompt: string, job: string) {
  const all = headings(prompt);
  const matches = all.filter(h => /^Owner decisions$/i.test(h.title));
  expect(matches, job).toHaveLength(1);
  const start = matches[0];
  const end = all.find(h => h.at > start.at && h.level <= start.level)?.at ?? prompt.length;
  return { text: prompt.slice(start.end, end), at: start.at, end };
}
function beforeWork(prompt: string, job: string, work: string[]) {
  const section = slot(prompt, job);
  for (const item of work) {
    expect(prompt.indexOf(item), `${job} should show ${item} after the decisions`).toBeGreaterThanOrEqual(section.end);
  }
  return section.text;
}
function fullTicket(prompt: string, job: string) {
  const all = headings(prompt);
  const tickets = all.filter(h => /^The ticket$/i.test(h.title));
  expect(tickets, job).toHaveLength(1);
  expect(all.at(-1), job).toEqual(tickets[0]);
  const source = prompt.slice(tickets[0].end);
  const blocks = [...source.matchAll(/^ {0,3}(`{3,}|~{3,})[^\n]*\n([\s\S]*?)\n {0,3}\1[ \t]*$/gm)];
  expect(blocks.some(m => m[2].includes(body)), `${job} needs the complete current body inside one fence`).toBe(true);
}

it('p1 selects only real decision sections and retains their nested notes in order', () => {
  const prompt = briefOf(build, repo, issue, info(body), config, []);
  const binding = slot(prompt, 'build').text;
  expect(binding.split(first)).toHaveLength(2);
  expect(binding.split(second)).toHaveLength(2);
  expect(binding.indexOf(first)).toBeLessThan(binding.indexOf(second));
  expect(binding.match(/^## Owner decision.*$/gm)).toEqual([first.split('\n')[0], second.split('\n')[0]]);
  for (const outside of [ordinary, '## Background', 'The prototype used a counter.', 'Install the sample guard.', '# Appendix', 'This paragraph is ticket data.']) {
    expect(binding).not.toContain(outside);
  }
});

it('p2 puts the ruling and triage exchange ahead of the work in every job', () => {
  for (const { job, prompt, work } of briefs()) {
    const binding = beforeWork(prompt, job, work);
    for (const item of [first, second, question, answer]) expect(binding, job).toContain(item);
    const opening = prompt.slice(0, slot(prompt, job).at);
    expect(opening, job).not.toMatch(/\b(?:implement the plan|make (?:its |the )?tests pass|tests come first|fix the problem under|write one test for each property|close the rest)\b/i);
  }
});

it('p3 shows None. for every job when only ordinary ticket instructions exist', () => {
  for (const { job, prompt } of briefs(ordinary, [])) {
    const binding = slot(prompt, job).text;
    expect(binding, job).toMatch(/\bNone\./);
    expect(binding, job).not.toContain(ordinary);
  }
});

it('p4 ends every brief with the full fenced ticket', () => {
  for (const { job, prompt } of briefs()) fullTicket(prompt, job);
});

it('p5 puts the current ruling before the review finding and both test lists in both fix deliveries', async () => {
  const { fresh, returning } = await fixRound();
  for (const [job, prompt] of [['fresh fix', fresh], ['returning fix', returning]]) {
    const binding = beforeWork(prompt, job, [finding, planFile, findingFile]);
    expect(binding, job).toContain(first);
    expect(binding, job).toContain(second);
  }
});

it('p6 explicitly gives decisions precedence over findings, tests and the plan in every brief', () => {
  for (const { job, prompt } of briefs()) {
    const binding = slot(prompt, job).text.replace(first, '').replace(second, '').replace(question, '').replace(answer, '');
    const prose = binding.replace(/[*_`]/g, '').replace(/\s+/g, ' ');
    const priority = /\b(?:overrid(?:e|es|ing)|outranks?|beats?|supersedes?|prevails?|takes? (?:priority|precedence)|comes? (?:first|before)|wins?|has priority|have priority|yield(?:s)? to|takes? priority over|trumps?|outweighs?|higher priority|bind(?:s)? (?:you )?over)\b/i;
    const statement = prose.split(/(?<=[.!?])\s+/).find(s => priority.test(s) && /\bfindings?\b/i.test(s) && /\btests?\b/i.test(s) && /\bplan\b/i.test(s));
    expect(statement, job).toBeDefined();
    expect(statement, job).not.toMatch(/\b(?:do|does|must|can) not (?:override|beat|outrank|take precedence)|\b(?:findings?|tests?|plan)\s+(?:override|outrank|beat|trump|supersede)s?\s+(?:the |these |your )?(?:owner|decisions?|rulings?)/i);
  }
});

it('p7 tells every step to stop before edits and name both sides of a clash in Stuck', () => {
  for (const { job, prompt } of briefs()) {
    const ticket = headings(prompt).find(h => /^The ticket$/i.test(h.title));
    const instructions = prompt.slice(0, ticket?.at ?? prompt.length).replace(first, '').replace(second, '').replace(/[*_`]/g, '');
    const lines = instructions.split('\n');
    const candidates = lines.flatMap((line, i) => {
      if (!/\bstuck\b/i.test(line)) return [];
      const near = lines.slice(Math.max(0, i - 4), i + 12);
      return [near.join(' ').replace(/\s+/g, ' ')];
    });
    const clash = candidates.find(s => [
      /\b(?:clash\w*|conflict\w*|contradict\w*|violat\w*|incompatible|go(?:es)? against|against (?:an? |the )?(?:owner|decision)|at odds|disagree\w*|breaks? (?:an? |the )?(?:owner|decision))\b/i,
      /\b(?:decision|ruling|owner.s call)s?\b/i,
      /\bfindings?\b/i, /\btests?\b/i, /\bplan\b/i,
      /\b(?:stop|halt|park|stuck)\b/i,
      /\b(?:before (?:you |any |making |doing |writing )*(?:chang\w*|edit\w*|writ\w*|touch\w*|work\w*|modif\w*|doing anything)|(?:do not|don.t|never) (?:make (?:any )?changes?|change|edit|write|touch|modify)|(?:make |with )?no (?:changes?|edits?|files?)|(?:change|write|edit|touch) nothing|without (?:making |any )*(?:chang\w*|edit\w*|writ\w*|touch\w*))\b/i,
      /\b(?:name|naming|cite|citing|identify|identifying|state|stating|give|giving|include|including|say|saying|list|listing|describe|describing|specify|specifying|quote|quoting|mention|mentioning|spell out|reason[^.]{0,40}(?:both|decision|ruling))\b/i,
      /\b(?:both|conflicting|clashing|which|item|what (?:it |would )?(?:conflicts?|clashes?)|decision[^.]{0,60} and (?:the |what |its )?(?:finding|test|plan|claim|requirement|work|thing|one)|(?:finding|test|plan)[^.]{0,60} and (?:the |which )?(?:owner|decision|ruling))\b/i,
    ].every(pattern => pattern.test(s)));
    expect(clash, `${job} needs the clash rule next to Stuck`).toBeDefined();
    expect(instructions, job).not.toMatch(/if a property does, answer cannot|a mutant only such a test could kill is noise/i);
  }
});

it('p8 returns the edited ticket and ruling to the original build chat without a backward reference', async () => {
  const round = await fixRound();
  expect(round.initial).toContain(previous);
  expect(round.chatOf).toBe('Build');
  fullTicket(round.returning, 'returning fix');
  expect(slot(round.returning, 'returning fix').text).toContain(first);
  expect(round.returning).not.toContain('A local guard is acceptable.');
  expect(round.returning).not.toContain('Earlier reproduction instructions.');
  expect(round.returning).not.toMatch(/as (?:in |per )?(?:your |the )?(?:earlier |original |previous )?build(?:'s)? brief|as above|above in this chat|see (?:the |your )?(?:previous|earlier|original) (?:brief|ticket)/i);
});

it('p9 dispatches the exam with the triage answer and later ruling before approved changes', async () => {
  const result = await dispatch('Exam', false);
  const prompt = result.calls[0].prompt;
  const binding = beforeWork(prompt, 'dispatched exam', [change.change]);
  for (const item of [question, answer, first, second]) expect(binding).toContain(item);
});

const jobs = ['Tests', 'TestFindings', 'AnswerMutants', 'Exam'] as const;
type Job = typeof jobs[number];
const reasonFor = (job: Job) => `Do not add a guard in move conflicts with ${job === 'Exam' ? change.change : job === 'AnswerMutants' ? survivor.mutant : job === 'TestFindings' ? finding : prop.result}`;
function empty(job: Job) {
  if (job === 'Exam') return { files: [] };
  if (job === 'AnswerMutants') return { files: [], answers: [], gaps: [] };
  return { files: [], answers: [], plants: [], gaps: [] };
}

it('p10 accepts a Stuck reason with empty work lists on all four offered forms', async () => {
  // Use the JSON Schema validator already installed with @kalfa/config, including under pnpm isolation.
  const fromConfig = createRequire(realpathSync(new URL('../node_modules/@kalfa/config/package.json', import.meta.url)));
  const Ajv = fromConfig('ajv').default;
  const validator = new Ajv({ strict: false });
  for (const job of jobs) {
    const { calls } = await dispatch(job, false);
    const schema = calls[0].form;
    const validate = validator.compile(schema);
    const stop = { ...empty(job), stuck: reasonFor(job) };
    expect(validate(stop), `${job} ${JSON.stringify(validate.errors)}`).toBe(true);
    expect(validate(empty(job)), `${job} still accepts the original form`).toBe(true);
  }
}, 60000);

it('p11 parks every writer on its first or retried Stuck answer without further attempts or work changes', async () => {
  for (const job of jobs) {
    for (const retry of [false, true]) {
      const result = await dispatch(job, retry);
      const label = `${job} ${retry ? 'retry' : 'first answer'}`;
      const reason = `${job === 'Exam' ? 'the writer of rule changes' : 'the test writer'} stopped in ${job}: ${reasonFor(job)}`;
      expect(result.before.lane._tag, label).toBe(job);
      expect(result.calls, label).toHaveLength(retry ? 2 : 1);
      if (retry) expect(result.calls[1].resume, label).toBe('writer-session');
      expect(result.after.events.slice(result.before.events.length), label).toEqual([{ _tag: 'Stuck', reason }]);
      expect(result.after.lane, label).toMatchObject({ _tag: 'Parked', reason, from: result.before.lane });
      expect(result.turn, label).toMatchObject({ mover: 'person', step: 'Parked' });
      expect(result.afterWork, label).toEqual(result.beforeWork);
      for (const cwd of new Set(result.calls.map(c => c.cwd))) {
        expect(git(cwd, 'status', '--porcelain', '--untracked-files=all'), label).toBe('');
        expect(git(cwd, 'rev-parse', 'HEAD'), label).toBe(result.head);
      }
    }
  }
}, 90000);

it('p12 offers no build-chat follow-up when the fixer uses another model', () => {
  const other: Config = { ...config, agents: { ...config.agents, fix: { ...config.agents.fix, model: 'claude:separate-fixer' } } };
  expect(other.agents.fix.model).not.toBe(other.agents.build.model);
  expect(follow(fix, repo, issue, other, decisions, info(body)).followUp).toBeUndefined();
});

// Each runner gets a new in-memory event stream and a private home. No provider or remote forge runs.
const homes: string[] = [];
const savedHome = process.env.CIRAK_HOME;
afterEach(() => {
  if (savedHome === undefined) delete process.env.CIRAK_HOME;
  else process.env.CIRAK_HOME = savedHome;
  for (const dir of homes.splice(0)) rmSync(dir, { recursive: true, force: true });
});
function home() {
  const dir = mkdtempSync(join(tmpdir(), 'cirak-decisions-'));
  homes.push(dir);
  process.env.CIRAK_HOME = dir;
  return dir;
}
const memory = () => testLayer.pipe(Layer.provide(MemoryLedger.layer()));
function forge(current: () => IssueInfo) {
  const unused = () => Effect.die('Unexpected forge operation');
  return Forge.of({
    canonical: unused, defaultBranch: unused, openPr: unused, prFor: unused,
    issue: () => Effect.succeed(current()), issues: unused,
    comment: () => Effect.succeed({ url: 'https://github.com/acme/moves/issues/76#issuecomment-1' }),
    closeIssue: unused, setLabel: () => Effect.void, pr: unused, login: unused,
    reviews: unused, checkRuns: unused, merge: unused,
  });
}
function append(t: Target, events: Event[]) {
  return Effect.gen(function* () {
    const store = yield* Store;
    const rules = rulesOf(t.config);
    let kept = yield* store.read(repo, issue, rules);
    for (const event of events) kept = yield* store.append(repo, issue, kept, event, rules);
    return kept;
  });
}
async function fixRound() {
  const t: Target = { repo, issue, config, root: home() };
  let current = info(previous);
  return Effect.runPromise(Effect.gen(function* () {
    yield* append(t, toBuild(sha));
    const initial = yield* next(t);
    if (initial.mover !== 'agent' || initial.step !== 'Build') throw new Error('Expected the build dispatch');
    current = info(body);
    yield* append(t, afterBuild(sha));
    const turn = yield* next(t);
    if (turn.mover !== 'agent' || turn.step !== 'Fix' || !turn.followUp) throw new Error('Expected both fix deliveries');
    return { initial: initial.brief, fresh: turn.brief, returning: turn.followUp.message, chatOf: turn.followUp.chatOf };
  }).pipe(
    Effect.provideService(Forge, forge(() => current)),
    Effect.provideService(Lean, Lean.of({ run: () => Effect.die('An agent dispatch should not call a writer') })),
    Effect.provide(memory()),
  ));
}
function git(cwd: string, ...args: string[]) {
  return execFileSync('git', ['-C', cwd, ...args], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
}
function world() {
  const dir = home();
  const root = join(dir, 'project');
  const origin = join(dir, 'origin.git');
  git(dir, 'init', '-q', '--bare', '-b', 'main', origin);
  git(dir, 'init', '-q', '-b', 'main', root);
  writeFileSync(join(root, 'move.ts'), 'export const move = true;\n');
  writeFileSync(join(root, 'AGENTS.md'), 'Keep the move protocol stable.\n');
  git(root, 'add', '-A');
  git(root, '-c', 'user.name=Writer', '-c', 'user.email=writer@example.test', '-c', 'commit.gpgsign=false', 'commit', '-qm', 'initial');
  git(root, 'remote', 'add', 'origin', origin);
  git(root, 'push', '-q', 'origin', 'main');
  const head = git(root, 'rev-parse', 'HEAD');
  git(root, 'update-ref', `refs/cirak/lane/${issue}`, head);
  const snapshot = () => ({
    head: git(root, 'rev-parse', 'HEAD'),
    lane: git(root, 'rev-parse', `refs/cirak/lane/${issue}`),
    status: git(root, 'status', '--porcelain', '--untracked-files=all'),
    remote: git(origin, 'show-ref'),
  });
  return { root, head, snapshot };
}
function history(job: Job, head: string): Event[] {
  if (job === 'Exam') return approved(true);
  if (job === 'Tests') return approved();
  const events = [...toBuild(head), ...checked(head)];
  if (job === 'TestFindings') return [...events, failed(head)];
  return [...events, { _tag: 'Mutated', sha: head, found: 1, ran: 1, killed: 0, compileErrors: 0, known: 0, survived: [survivor] }];
}
async function dispatch(job: Job, retry: boolean) {
  const { root, head, snapshot } = world();
  const settings = { ...config, mutation: { ...config.mutation, on: job === 'AnswerMutants' } };
  const t: Target = { root, repo, issue, config: settings };
  const calls: LeanAsk[] = [];
  const stop = { ...empty(job), stuck: reasonFor(job) };
  const writer = Lean.of({ run: ask => {
    calls.push(ask);
    // Missing files is refused by every ordinary reader. Any extra attempts remain observable.
    const form = retry && calls.length === 1 ? { stuck: null } : stop;
    return Effect.succeed({ session: 'writer-session', form, usd: 0, usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 } });
  } });
  let current = info(previous);
  return Effect.runPromise(Effect.gen(function* () {
    const store = yield* Store;
    const before = yield* append(t, history(job, head));
    current = info(body);
    const beforeWork = snapshot();
    const turn = yield* next(t);
    const after = yield* store.read(repo, issue, rulesOf(settings));
    expect(calls.length, `No ${job} writer was dispatched`).toBeGreaterThan(0);
    return { before, after, turn, calls, head, beforeWork, afterWork: snapshot() };
  }).pipe(
    Effect.provideService(Lean, writer),
    Effect.provideService(Forge, forge(() => current)),
    Effect.provide(memory()),
  ));
}
