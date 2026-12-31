import * as MemoryLedger from "@kalfa/ledger/memory";
import { Effect, Layer, Logger } from "effect";
import { afterEach, describe, expect, it, vi } from "vitest";
import { defaults, rulesOf } from "./config.ts";
import { criteriaOf } from "./criteria.ts";
import { Forge, ForgeError, type IssueComment, type IssueInfo, type OpenIssue, type Repo } from "./forge.ts";
import { eventOfPlan } from "./intake.ts";
import { type Event, fold } from "./lane.ts";
import { Lean } from "./lean.ts";
import { Store, testLayer } from "./store.ts";
import { commentOf, next, say, type Target } from "./work.ts";

// Issue #152: a waiting plan warns when another open lane plans to change the same files. The other lanes run on other
// machines, so this one knows them only from what GitHub answers: the open issues, and the comments çırak left there.

const repo: Repo = { owner: "acme", name: "web" };
const ISSUE = 10;
const target: Target = { repo, issue: ISSUE, root: "/nowhere", config: defaults };
const rules = rulesOf(defaults);

afterEach(() => {
  vi.useRealTimers();
});

type Planned = Extract<Event, { _tag: "Planned" }>;

const DONE_WHEN = "it works";
const triaged: Event = { _tag: "Triaged", doneWhen: [DONE_WHEN] };

/** The event of a plan that changes these files, made from the planner's form as a real lane makes it. */
const planOf = (files: ReadonlyArray<string>, ruleFiles: ReadonlyArray<string> = [], text = "Then look at it again."): Planned => {
  const form = {
    size: { small: false, why: "It has several parts." },
    plan: `Do the work in small steps.\n\n${text}`,
    files: files.map((path) => ({ path, new: true })),
    covers: [{ criterion: "c1", by: "The change itself." }],
    properties: [],
    noTestsWhy: "The words of this plan do not matter here.",
    api: null,
    exam: ruleFiles.map((path) => ({ path, change: "Add one rule.", why: "The work needs it." })),
    doneWhen: [{ id: "c1", text: DONE_WHEN }],
    tasks: [{ title: "The whole plan", criteria: ["c1"], files }],
    questions: [],
    gaps: [],
    pointers: [],
    jobs: [],
  };
  const got = eventOfPlan(form, criteriaOf([DONE_WHEN]), false, { exists: () => false, isRule: (path) => ruleFiles.includes(path) });
  if ("refused" in got) throw new Error(`the test's plan was refused: ${got.refused}`);
  if (got.event._tag !== "Planned") throw new Error(`not a plan: ${got.event._tag}`);
  return got.event;
};

/** The comments çırak posts for a lane's events, oldest first, each by someone with this association. */
const commentsOf = (events: ReadonlyArray<Event>, association = "MEMBER"): ReadonlyArray<IssueComment> =>
  events.map((event, i) => ({
    login: "bora",
    association,
    at: "2026-12-30T10:00:00Z",
    body: commentOf(event, fold(events.slice(0, i + 1), rules)),
  }));

/** One open issue on GitHub. `comments`: what a read of it gives, or how that read ends instead. */
type Open = {
  readonly number: number;
  readonly labels: ReadonlyArray<string>;
  readonly assignees?: ReadonlyArray<string>;
  readonly comments?: ReadonlyArray<IssueComment> | Effect.Effect<never, ForgeError>;
};

const fails = (why: string) => Effect.fail(new ForgeError({ operation: "read", why }));

/** A GitHub with these open issues. `list`: how the read of the open issues ends instead. The PR list always fails. */
const github = (issues: ReadonlyArray<Open>, list?: Effect.Effect<never, ForgeError>) =>
  ({
    canonical: (r: Repo) => Effect.succeed(r),
    login: () => Effect.succeed("ada"),
    openIssues: (): Effect.Effect<ReadonlyArray<OpenIssue>, ForgeError> =>
      list ??
      Effect.succeed(
        issues.map(({ number, labels, assignees = ["bora"] }) => ({
          number,
          title: `Issue number ${number}`,
          labels,
          assignees,
          changed: "2026-12-30T10:00:00Z",
        })),
      ),
    openPrs: () => fails("the PR list is down"),
    issue: (_: Repo, n: number): Effect.Effect<IssueInfo, ForgeError> => {
      const comments = issues.find((i) => i.number === n)?.comments ?? [];
      if (Effect.isEffect(comments)) return comments as Effect.Effect<never, ForgeError>;
      return Effect.succeed({
        title: `Issue number ${n}`,
        body: "the body",
        url: `https://github.com/acme/web/issues/${n}`,
        open: true,
        comments: comments as ReadonlyArray<IssueComment>,
      });
    },
    comment: () => Effect.succeed({ url: "https://github.com/acme/web/issues/10#issuecomment-1" }),
    setLabel: () => Effect.void,
  }) as unknown as Forge["Service"];

/** Runs `work` on this machine's store, where the lane of #10 waits for a yes to `plan`. */
const onLane = <A>(plan: Planned, forge: Forge["Service"], work: Effect.Effect<A, unknown, Store | Forge | Lean>): Promise<A> =>
  Effect.runPromise(
    Effect.gen(function* () {
      const store = yield* Store;
      let kept = yield* store.read(repo, ISSUE, rules);
      for (const event of [triaged, plan]) kept = yield* store.append(repo, ISSUE, kept, event, rules);
      return yield* work;
    }).pipe(
      Effect.provideService(Forge, forge),
      Effect.provideService(Lean, { run: () => Effect.die("no agent runs in this test") } as unknown as Lean["Service"]),
      Effect.provide(Layer.mergeAll(Layer.fresh(testLayer.pipe(Layer.provide(MemoryLedger.layer()))), Logger.layer([Logger.make(() => {})]))),
    ) as Effect.Effect<A, unknown, never>,
  );

/** What the person is asked while `plan` waits. */
const askedOn = async (plan: Planned, forge: Forge["Service"]) => {
  const got = await onLane(plan, forge, next(target));
  if (got.mover !== "person") throw new Error(`the lane waits on ${got.mover}, not on a person`);
  return got;
};

/** The part of the message above the plan. The whole plan must be in the message. */
const above = (ask: string, plan: Planned): string => {
  expect(ask).toContain(plan.plan);
  return ask.slice(0, ask.indexOf(plan.plan));
};

/** The issues a text names, each once. */
const issuesIn = (text: string) => [...new Set(text.match(/#\d+/g) ?? [])].sort();
/** Which of these files a text names. */
const filesIn = (text: string, files: ReadonlyArray<string>) => files.filter((file) => text.includes(file));

describe("a waiting plan and the other open lanes", () => {
  it("p1: names the overlapping issue, its assignee and exactly the shared files, above the plan", async () => {
    const plan = planOf(["src/queue.ts", "src/jobs.ts", "src/new.ts"]);
    const theirs = planOf(["src/queue.ts", "src/jobs.ts", "src/other.ts"]);
    const { ask } = await askedOn(
      plan,
      github([
        { number: ISSUE, labels: ["cirak:needs-you"], assignees: ["ada"], comments: commentsOf([triaged, plan]) },
        { number: 12, labels: ["bug", "cirak:build"], assignees: ["bora"], comments: commentsOf([triaged, theirs, { _tag: "PlanApproved" }]) },
        { number: 14, labels: ["cirak:triage"], assignees: ["cem"] },
        { number: 15, labels: ["bug"], assignees: ["cem"] },
      ]),
    );
    const warning = above(ask, plan);
    expect(issuesIn(warning)).toEqual(["#12"]);
    expect(warning).toContain("bora");
    expect(filesIn(warning, ["src/queue.ts", "src/jobs.ts", "src/new.ts", "src/other.ts"])).toEqual(["src/queue.ts", "src/jobs.ts"]);
  });

  it("p2: names a shared file that the plan changes as a rule change", async () => {
    const plan = planOf(["src/mine.ts"], ["AGENTS.md"]);
    const theirs = planOf(["src/theirs.ts"], ["AGENTS.md"]);
    const { ask } = await askedOn(plan, github([{ number: 12, labels: ["cirak:exam"], comments: commentsOf([triaged, theirs]) }]));
    const warning = above(ask, plan);
    expect(issuesIn(warning)).toEqual(["#12"]);
    expect(filesIn(warning, ["AGENTS.md", "src/mine.ts", "src/theirs.ts"])).toEqual(["AGENTS.md"]);
  });

  it("p3: names a shared file whose path holds spaces and the end of an HTML comment", async () => {
    const odd = "docs/from a --> to b.md";
    const plan = planOf([odd, "src/mine.ts"]);
    const theirs = planOf(["src/theirs.ts", odd]);
    const { ask } = await askedOn(plan, github([{ number: 12, labels: ["cirak:build"], comments: commentsOf([triaged, theirs]) }]));
    const warning = above(ask, plan);
    expect(issuesIn(warning)).toEqual(["#12"]);
    expect(warning).toContain(odd);
  });

  it("p4: names only the file from the newer plan of a lane that was planned twice", async () => {
    const plan = planOf(["src/before.ts", "src/after.ts"]);
    const twice: ReadonlyArray<Event> = [
      triaged,
      planOf(["src/before.ts"]),
      { _tag: "PlanChangesAsked", note: "Do it in the other file." },
      planOf(["src/after.ts"]),
    ];
    const { ask } = await askedOn(plan, github([{ number: 12, labels: ["cirak:needs-you"], comments: commentsOf(twice) }]));
    const warning = above(ask, plan);
    expect(issuesIn(warning)).toEqual(["#12"]);
    expect(filesIn(warning, ["src/before.ts", "src/after.ts"])).toEqual(["src/after.ts"]);
  });

  it("p5: leaves out a list from before the lane was closed, and a list by someone without write access", async () => {
    const plan = planOf(["src/queue.ts"]);
    const same: ReadonlyArray<Event> = [triaged, planOf(["src/queue.ts"])];
    const closed: Event = { _tag: "ClosedByOwner", why: "not now", keepIssue: true };
    const { ask } = await askedOn(
      plan,
      github([
        { number: 21, labels: ["cirak:plan"], comments: [...commentsOf([...same, closed]), ...commentsOf([triaged])] },
        { number: 22, labels: ["cirak:build"], comments: commentsOf(same, "NONE") },
        { number: 23, labels: ["cirak:build"], comments: commentsOf(same) },
      ]),
    );
    expect(issuesIn(above(ask, plan))).toEqual(["#23"]);
  });

  it("p6: calls a lane with no assignee unassigned, and names neither README.md nor a lockfile", async () => {
    const files = ["README.md", "pnpm-lock.yaml", "src/queue.ts"];
    const plan = planOf(files);
    const { ask } = await askedOn(
      plan,
      github([{ number: 12, labels: ["cirak:build"], assignees: [], comments: commentsOf([triaged, planOf(files)]) }]),
    );
    const warning = above(ask, plan);
    expect(issuesIn(warning)).toEqual(["#12"]);
    expect(warning).toMatch(/unassigned/i);
    expect(filesIn(warning, files)).toEqual(["src/queue.ts"]);
  });

  it("p7: says the overlap could not be checked and why, with the whole plan and the same answers", async () => {
    const why = "GitHub said 502: the list broke";
    const plan = planOf(["src/queue.ts"]);
    const usual = await askedOn(plan, github([]));
    const got = await askedOn(plan, github([], fails(why)));
    const warning = above(got.ask, plan);
    expect(warning).toContain(why);
    expect(warning).toMatch(/could not/i);
    expect(got.step).toBe("AwaitPlanOk");
    expect(got.say).toEqual(usual.say);
  });

  it("p8: names the overlap it found, and the issue it could not read and why", async () => {
    const why = "GitHub said 500: the comments broke";
    const plan = planOf(["src/queue.ts"]);
    const readable: Open = { number: 31, labels: ["cirak:build"], assignees: ["bora"], comments: commentsOf([triaged, planOf(["src/queue.ts"])]) };
    const broken: Open = { number: 32, labels: ["cirak:build"], assignees: ["cem"], comments: fails(why) };
    // Which of the two is read first must not matter.
    for (const issues of [[readable, broken], [broken, readable]]) {
      const { ask } = await askedOn(plan, github(issues));
      const warning = above(ask, plan);
      expect(issuesIn(warning)).toEqual(["#31", "#32"]);
      expect(warning).toContain("src/queue.ts");
      expect(warning).toContain(why);
    }
  });

  it("p9: shows the plan after 10 seconds when GitHub never answers, and says the check took too long", async () => {
    const plan = planOf(["src/queue.ts"]);
    const silent: ReadonlyArray<readonly [string, Forge["Service"]]> = [
      ["the issue list", github([], Effect.never)],
      ["a lane's comments", github([{ number: 12, labels: ["cirak:build"], comments: Effect.never }])],
    ];
    /** Lets everything run that does not wait on the clock. */
    const settle = async () => {
      for (let i = 0; i < 50; i++) await new Promise<void>((resolve) => setImmediate(resolve));
    };
    for (const [name, forge] of silent) {
      vi.useFakeTimers({ toFake: ["Date", "setTimeout", "clearTimeout"], now: Date.UTC(2026, 11, 30, 9) });
      let ask: string | null = null;
      let broke: unknown = null;
      void askedOn(plan, forge).then(
        (got) => {
          ask = got.ask;
        },
        (e: unknown) => {
          broke = e;
        },
      );
      await settle();
      await vi.advanceTimersByTimeAsync(9_000);
      await settle();
      const early = ask !== null;
      await vi.advanceTimersByTimeAsync(1_100);
      await settle();
      vi.useRealTimers();
      expect(broke, name).toBeNull();
      expect(ask, `${name}: the plan is shown`).not.toBeNull();
      expect(above(ask ?? "", plan), name).toMatch(/too long|10 ?s|timed out/i);
      expect(early, `${name}: shown before the limit`).toBe(false);
    }
  });

  it("p10: a yes moves the lane on from the plan while GitHub cannot list the open issues", async () => {
    const plan = planOf(["src/queue.ts"]);
    const { said, kept } = await onLane(
      plan,
      github([], fails("GitHub said 502: the list broke")),
      Effect.gen(function* () {
        const said = yield* say(target, "approve");
        const kept = yield* (yield* Store).read(repo, ISSUE, rules);
        return { said, kept };
      }),
    );
    expect(["Tests", "Build"]).toContain(said._tag);
    expect(kept.lane._tag).toBe(said._tag);
    expect(kept.events.at(-1)?._tag).toBe("PlanApproved");
  });

  it("p11: adds nothing to the plan when only ended lanes, this issue or README.md overlap", async () => {
    const files = ["src/queue.ts", "README.md"];
    const plan = planOf(files);
    const same: ReadonlyArray<Event> = [triaged, planOf(files)];
    const { ask } = await askedOn(
      plan,
      github([
        { number: ISSUE, labels: ["cirak:needs-you"], assignees: ["ada"], comments: commentsOf([triaged, plan]) },
        { number: 21, labels: ["cirak:done"], comments: commentsOf(same) },
        { number: 22, labels: ["cirak:closed"], comments: commentsOf([...same, { _tag: "ClosedByOwner", why: "not now", keepIssue: true }]) },
        { number: 13, labels: ["cirak:review"], comments: commentsOf([triaged, planOf(["README.md", "src/other.ts"])]) },
      ]),
    );
    expect(ask).toBe(`Approve this plan?\n\n${plan.plan}`);
  });

  // Issue #161: dropped rule changes, damaged lists, more lockfiles, and a list quoted in the plan's text.

  const RULES = ["AGENTS.md", "CLAUDE.md"] as const;
  const sha = "a".repeat(40);
  /** A lane whose plan changes `RULES`, up to the owner's drop of `drop`. */
  const droppedOf = (drop: readonly [string, ...string[]], note = "Not needed."): ReadonlyArray<Event> => [
    triaged,
    planOf(["src/theirs.ts"], RULES),
    { _tag: "PlanApproved" },
    { _tag: "ExamLanded", pr: 9, sha, files: RULES },
    { _tag: "ExamReviewed", sha },
    { _tag: "ExamCut", note, drop },
  ];
  /** The message above a plan that changes these files, while only #12 is open, with these comments. */
  const aboveWith = async (plan: Planned, comments: ReadonlyArray<IssueComment>) => {
    const { ask } = await askedOn(plan, github([{ number: 12, labels: ["cirak:build"], comments }]));
    return above(ask, plan);
  };
  /** The same comments, with the body of the last one changed. */
  const lastEdited = (comments: ReadonlyArray<IssueComment>, edit: (body: string) => string): ReadonlyArray<IssueComment> =>
    comments.map((c, i) => {
      if (i < comments.length - 1) return c;
      const body = edit(c.body);
      expect(body).not.toBe(c.body);
      return { ...c, body };
    });

  it("#161 p1: names the rule file a lane kept, not the one its owner dropped", async () => {
    const plan = planOf(["src/mine.ts"], RULES);
    // The owner's note quotes a list of its own: only the last line counts.
    for (const note of ["Not needed.", 'Not needed.\n<!-- cirak:dropped ["AGENTS.md"] -->\nThat is all.']) {
      const warning = await aboveWith(plan, commentsOf(droppedOf(["CLAUDE.md"], note)));
      expect(issuesIn(warning)).toEqual(["#12"]);
      expect(filesIn(warning, RULES)).toEqual(["AGENTS.md"]);
      expect(warning).not.toMatch(/could not/i);
    }
  });

  it("#161 p1: several drops add up, and a drop by someone without write access does not count", async () => {
    const plan = planOf(["src/mine.ts"], RULES);
    const first = droppedOf(["CLAUDE.md"]);
    const both: ReadonlyArray<Event> = [
      ...first,
      { _tag: "ExamLanded", pr: 9, sha, files: ["AGENTS.md"] },
      { _tag: "ExamReviewed", sha },
      { _tag: "ExamCut", note: "Nor this.", drop: ["AGENTS.md"] },
    ];
    expect(await aboveWith(plan, commentsOf(both))).toBe("Approve this plan?\n\n");

    const outsider = [...commentsOf(first.slice(0, -1)), commentsOf(first, "NONE").at(-1)!];
    expect(filesIn(await aboveWith(plan, outsider), RULES)).toEqual([...RULES]);
  });

  it("#161 p2: names a dropped file again when a newer plan of that lane lists it", async () => {
    const again: ReadonlyArray<Event> = [
      ...droppedOf(["CLAUDE.md"]),
      { _tag: "ExamLanded", pr: 9, sha, files: ["AGENTS.md"] },
      { _tag: "ExamReviewed", sha },
      { _tag: "PlanChangesAsked", note: "It is needed after all." },
      planOf(["src/theirs.ts"], ["CLAUDE.md"]),
    ];
    const warning = await aboveWith(planOf(["src/mine.ts"], RULES), commentsOf(again));
    expect(issuesIn(warning)).toEqual(["#12"]);
    expect(filesIn(warning, RULES)).toEqual(["CLAUDE.md"]);
  });

  it("#161 p3: names a lane whose list is damaged as not checked, and repeats nothing from the comment", async () => {
    const plan = planOf(["src/mine.ts"], RULES);
    const edits: ReadonlyArray<readonly [string, (body: string) => string]> = [
      ["text after the list", (body) => `${body}\n\nSECRET words`],
      ["broken JSON", (body) => body.replace(/\] -->$/, ", SECRET -->")],
      ["not a list", (body) => body.replace(/\[[^[]*\] -->$/, '{"SECRET":1} -->')],
      ["not only texts", (body) => body.replace(/\] -->$/, ",1] -->")],
    ];
    const lanes = { plan: droppedOf(["CLAUDE.md"]).slice(0, 2), drop: droppedOf(["CLAUDE.md"]) };
    for (const [where, events] of Object.entries(lanes)) {
      for (const [how, edit] of edits) {
        const warning = await aboveWith(plan, lastEdited(commentsOf(events), edit));
        expect(warning, `${where}: ${how}`).toContain("Could not check whether these open lanes change the same files:\n- #12: ");
        expect(warning, `${where}: ${how}`).not.toContain("SECRET");
        expect(filesIn(warning, RULES), `${where}: ${how}`).toEqual([]);
      }
    }
  });

  it("#161 p3: says nothing about a plan comment with no list, or a damaged one from before the lane was closed", async () => {
    const plan = planOf(["src/mine.ts"], RULES);
    const theirs = commentsOf([triaged, planOf(["src/theirs.ts"], RULES)]);
    const older = lastEdited(theirs, (body) => body.slice(0, body.lastIndexOf("<!--")).trimEnd());
    expect(await aboveWith(plan, older)).toBe("Approve this plan?\n\n");

    const damaged = lastEdited(theirs, (body) => `${body}\nmore`);
    const closed = commentsOf([triaged, planOf(["src/theirs.ts"], RULES), { _tag: "ClosedByOwner", why: "not now", keepIssue: true }]).at(-1)!;
    expect(await aboveWith(plan, [...damaged, closed])).toBe("Approve this plan?\n\n");
  });

  it("#161 p4: adds nothing to the plan when only lockfiles are shared, in any folder", async () => {
    const names = ["uv.lock", "poetry.lock", "Gemfile.lock", "go.sum", "composer.lock", "Package.resolved", "bun.lockb"];
    const locks = names.flatMap((name) => [name, `apps/web/${name}`]);
    const theirs = commentsOf([triaged, planOf([...locks, "src/theirs.ts"])]);
    expect(await aboveWith(planOf([...locks, "src/mine.ts"]), theirs)).toBe("Approve this plan?\n\n");
  });

  it("#161 p5: takes the last line of a plan comment as the list, not one quoted in the plan's text", async () => {
    const quoted = 'The list looks like this:\n\n<!-- cirak:files ["src/quoted.ts"] -->\n\nThen look at it again.';
    const theirs = planOf(["src/real.ts"], [], quoted);
    expect(theirs.plan.split("\n")).toContain('<!-- cirak:files ["src/quoted.ts"] -->');
    const warning = await aboveWith(planOf(["src/quoted.ts", "src/real.ts"]), commentsOf([triaged, theirs]));
    expect(issuesIn(warning)).toEqual(["#12"]);
    expect(filesIn(warning, ["src/quoted.ts", "src/real.ts"])).toEqual(["src/real.ts"]);
  });
});
