/**
 * Tests first, as tea's test writer (stages/test-writer): after the owner approves the plan and before any build, one
 * lean writer writes one test per property of the plan, and code runs them on the lane's base.
 *
 *   new        its test must fail there: the feature is not built yet. Green is `already_passes`
 *   existing   its test must pass there: that part already works. Red is `fails_on_base`
 *   cannot     the writer says no test can check it: `cannot_test`
 *
 * Any surprise asks the owner. The writer hands back whole new files, never edits: code commits them, so nothing else
 * it did is kept. The same writer answers the mutants the mutation step leaves (mutation.ts).
 */
import { Schema } from "effect";
import { patternOf } from "./codeowners.ts";
import { type Job, jobsWords, type Pointer, pointersWords } from "./guides.ts";
import { fillBrief, loadBrief } from "./prompts.ts";
import { ownerWords, type Decision, fenced, type Ticket, ticketWords } from "./review.ts";

/** A property's id, `p<n>`, given by code in the plan's order. */
export const PropertyId = Schema.String.pipe(Schema.check(Schema.isPattern(/^p[1-9][0-9]*$/)));

/** A claim a test checks, and that lasts as a test. `code`: the file and top-level name it checks; empty for a `new` one. */
export const Property = Schema.Struct({
  id: PropertyId,
  when: Schema.NonEmptyString,
  result: Schema.NonEmptyString,
  /** What goes wrong if it breaks. */
  why: Schema.NonEmptyString,
  behavior: Schema.Literals(["new", "existing"]),
  code: Schema.Array(Schema.Struct({ file: Schema.NonEmptyString, name: Schema.NonEmptyString })),
  /** The task, from 1, after which its test passes. Missing: the plan is one task, or is from before issue #171. */
  task: Schema.optionalKey(Schema.Int.pipe(Schema.check(Schema.isGreaterThan(0)))),
});
export type Property = typeof Property.Type;

/** One new file, whole. */
export const File = Schema.Struct({ path: Schema.String, text: Schema.String });
export type File = typeof File.Type;

/** For one property: its test, by file and name, or why no test can check it. */
const Answer = Schema.Struct({
  property: Schema.String,
  kind: Schema.Literals(["test", "cannot"]),
  file: Schema.NullOr(Schema.String),
  name: Schema.NullOr(Schema.String),
  why: Schema.NullOr(Schema.String),
});

/**
 * `plants` and `gaps` are tea's (test-writer.md): a sentence per law's planted fault, and what was unclear. Missing in a
 * form from before #28.
 */
export const Written = Schema.Struct({
  files: Schema.Array(File),
  answers: Schema.Array(Answer),
  plants: Schema.optionalKey(Schema.Array(Schema.String)),
  gaps: Schema.optionalKey(Schema.Array(Schema.String)),
});
export type Written = typeof Written.Type;

const fileForm = {
  type: "array",
  items: {
    type: "object",
    properties: { path: { type: "string" }, text: { type: "string" } },
    required: ["path", "text"],
    additionalProperties: false,
  },
} as const;

/** The writer's form, as JSON Schema. */
export const writerForm = {
  type: "object",
  properties: {
    stuck: { type: ["string", "null"] },
    files: fileForm,
    answers: {
      type: "array",
      items: {
        type: "object",
        properties: {
          property: { type: "string" },
          kind: { type: "string", enum: ["test", "cannot"] },
          file: { type: ["string", "null"] },
          name: { type: ["string", "null"] },
          why: { type: ["string", "null"] },
        },
        required: ["property", "kind", "file", "name", "why"],
        additionalProperties: false,
      },
    },
    plants: { type: "array", items: { type: "string" } },
    gaps: { type: "array", items: { type: "string" } },
  },
  required: ["files", "answers", "plants", "gaps"],
  additionalProperties: false,
} as const;

/** A test, as the writer named it. */
export type Named = { readonly property: string; readonly file: string; readonly name: string };

/** Where the writer may write (`includes`), and the files that exist there already (`taken`). */
export type Box = { readonly includes: ReadonlyArray<string>; readonly taken: ReadonlyArray<string> };

/** The patterns as one test on a path, the way CODEOWNERS reads a row (tea: written.ts, `includedBy`). Pure. */
export const includedBy = (includes: ReadonlyArray<string>) => {
  const matchers = includes.map(patternOf);
  return (path: string): boolean => matchers.some((m) => m.test(path));
};

const outside = (path: string) => path.startsWith("/") || path.split("/").some((part) => part === ".." || part === "" || part === ".");

/** The box's wall: each file new, plain, written once, and where `includes` lets it be. Pure. */
export const fileProblems = (files: ReadonlyArray<File>, box: Box): ReadonlyArray<string> => {
  const included = includedBy(box.includes);
  const taken = new Set(box.taken);
  const seen = new Set<string>();
  return files.flatMap((f) => {
    if (outside(f.path)) return [`\`${f.path}\` is not a plain path inside the repository.`];
    if (seen.has(f.path)) return [`\`${f.path}\` is written twice. Hand each file back once.`];
    seen.add(f.path);
    if (taken.has(f.path)) return [`\`${f.path}\` exists already. Never change a file that exists: add a new one.`];
    if (!included(f.path)) return [`\`${f.path}\` is outside what you may write. A new file must match one of: ${box.includes.join(", ")}.`];
    return [];
  });
};

/** One answer per asked id, each test in a written file. Pure. `what`: how the prompt names an id. */
export const onceEach = <A extends { readonly id: string; readonly kind: string; readonly file: string | null }>(
  answers: ReadonlyArray<A>,
  asked: ReadonlyArray<string>,
  files: ReadonlyArray<File>,
  what: string,
): ReadonlyArray<string> => {
  const wanted = new Set(asked);
  const paths = new Set(files.map((f) => f.path));
  const count = new Map<string, number>();
  const each = answers.flatMap((a) => {
    count.set(a.id, (count.get(a.id) ?? 0) + 1);
    if (!wanted.has(a.id)) return [`${a.id} is not ${what}.`];
    if (a.kind === "test" && (a.file === null || !paths.has(a.file))) return [`${a.id}'s test is in \`${a.file}\`, which is not among the files you wrote.`];
    return [];
  });
  const once = asked.flatMap((id) => {
    const n = count.get(id) ?? 0;
    if (n === 0) return [`${id} has no answer.`];
    return n > 1 ? [`${id} has ${n} answers. Give it one.`] : [];
  });
  return [...each, ...once];
};

/** Whether these Properties are a split plan's, each with its task. A finding's have none. Pure. */
const isSplit = (properties: ReadonlyArray<Property>): boolean => properties.some((p) => p.task !== undefined);

/**
 * What stops code from holding a later task's files back (issue #171): a file with tests of two tasks, and a file that
 * holds no test, since a shared helper may need a later task's code. Empty when the plan is not split. Pure.
 */
const apartProblems = (written: Written, properties: ReadonlyArray<Property>): ReadonlyArray<string> => {
  if (!isSplit(properties)) return [];
  return written.files.flatMap(({ path }) => {
    const here = written.answers.filter((a) => a.kind === "test" && a.file === path);
    if (here.length === 0) return [`\`${path}\` holds no test that an answer names. Put a helper inside the test file that uses it.`];
    const tasks = [...new Set(properties.filter((p) => here.some((a) => a.property === p.id)).map((p) => p.task))];
    return tasks.length > 1 ? [`\`${path}\` holds tests of tasks ${tasks.join(" and ")}. Give each task's tests files of their own.`] : [];
  });
};

/** The test writer's answer, read: its files, each test by name, and each property no test can check. */
export type Drafted = {
  readonly files: ReadonlyArray<File>;
  readonly tests: ReadonlyArray<Named>;
  readonly cannot: ReadonlyArray<{ readonly property: string; readonly why: string }>;
  /** One sentence per law: its planted fault's test, and the law it must break. */
  readonly plants: ReadonlyArray<string>;
  /** What the brief or the repo's notes left unclear, and what the writer did. */
  readonly gaps: ReadonlyArray<string>;
};

/** Each non-empty line, trimmed. Pure. */
export const saidLines = (lines: ReadonlyArray<string> | undefined): ReadonlyArray<string> => (lines ?? []).map((l) => l.trim()).filter(Boolean);

/** What the writer said beside its tests, for the commit that keeps them: its plants and its gaps. Pure. */
export const saidOf = (said: { readonly plants?: ReadonlyArray<string>; readonly gaps: ReadonlyArray<string> }): string =>
  [
    ...(said.plants?.length ? [`Plants:\n${said.plants.map((p) => `- ${p}`).join("\n")}`] : []),
    ...(said.gaps.length ? [`Gaps:\n${said.gaps.map((g) => `- ${g}`).join("\n")}`] : []),
  ]
    .map((part) => `\n\n${part}`)
    .join("");

const decodeWritten = Schema.decodeUnknownSync(Written);

const fits = <A>(decode: (u: unknown) => A, form: unknown): { readonly value: A } | { readonly refused: string } => {
  try {
    return { value: decode(form) };
  } catch (e) {
    return { refused: `the form does not fit: ${e instanceof Error ? e.message : String(e)}` };
  }
};

/** Reads the writer's form, or every problem with it (tea: `problemsOf`). Pure. */
export const readWritten = (
  form: unknown,
  properties: ReadonlyArray<Property>,
  box: Box,
): { readonly value: Drafted } | { readonly refused: string } => {
  const read = fits(decodeWritten, form);
  if ("refused" in read) return read;
  const w = read.value;
  const answers = w.answers.map((a) => ({ ...a, id: a.property }));
  const problems = [
    ...fileProblems(w.files, box),
    ...onceEach(answers, properties.map((p) => p.id), w.files, "a property of this plan"),
    ...answers.flatMap((a) =>
      a.kind === "test" && !a.name?.trim()
        ? [`${a.id}'s test has no name.`]
        : a.kind === "cannot" && !a.why?.trim()
          ? [`${a.id} says no test can check it, and not why.`]
          : [],
    ),
    ...apartProblems(w, properties),
  ];
  if (problems.length) return { refused: `fix each of these:\n${problems.map((p) => `- ${p}`).join("\n")}` };
  return {
    value: {
      files: w.files,
      tests: answers.flatMap((a) => (a.kind === "test" ? [{ property: a.id, file: a.file!, name: a.name!.trim() }] : [])),
      cannot: answers.flatMap((a) => (a.kind === "cannot" ? [{ property: a.id, why: a.why!.trim() }] : [])),
      plants: saidLines(w.plants),
      gaps: saidLines(w.gaps),
    },
  };
};

/** What the writer is sent (tea: brief.ts, `writer`). Pure. */
/**
 * A review's findings as properties for the test writer, one each (tea: pipeline/program.ts `propertiesOf`, round > 1):
 * each `new`, so its test must fail on the lane's head, where the finding still holds. Pure.
 */
export const findingProperties = (findings: ReadonlyArray<string>): ReadonlyArray<Property> =>
  findings.map((finding, i) => ({
    id: `p${i + 1}`,
    when: `the code does what this review finding says: ${finding}`,
    result: "a test shows it: it fails on the code as it is, and passes once the finding is fixed",
    why: "a review found it, and only a test keeps it fixed",
    behavior: "new",
    code: [],
  }));

/** The writer's list of paths, or "None.", as tea's `listed`. */
const listed = (items: ReadonlyArray<string>) => (items.length ? items.map((i) => `- \`${i}\``).join("\n") : "None.");

/**
 * How code runs the writer's tests, for the brief's `test_command` slot (tea: settings.test_writer.run, joined). Pure.
 * With none set, the words are "the repo's tests", never an empty command: the owner decided on 2026-12-14 that
 * these prompts use the same words as buildBrief's `quick` slot (briefs.ts), not words of their own.
 */
export const testCommandWords = (command: ReadonlyArray<string> | null | undefined): string =>
  `\`${command && command.length ? command.join(" ") : "the repo's tests"}\``;

/** The ticket slot: the issue's title, text and comments, fenced; an ask with none names the issue only. Pure. */
export const ticketSlot = (ask: { readonly issue: string; readonly ticket?: Ticket }): string =>
  ask.ticket === undefined ? ask.issue : ticketWords(ask.ticket);

/** What the writer is told about files several tests share: none in a split plan (`apartProblems`). */
const helpersWords = (properties: ReadonlyArray<Property>): string =>
  isSplit(properties)
    ? "This plan is split into tasks, and each Property names its `task`. One file holds tests of one task only, and every file holds a test that an answer names. Code keeps a later task's files away until that task starts, so put a small helper inside each test file that uses it."
    : "A helper shared by several tests goes in a new file under a pattern above.";

/** What the test writer is sent: briefs/test-writer.md. Pure. */
export const writerPrompt = (ask: {
  readonly issue: string;
  /** The issue's title, text and comments, from the forge. */
  readonly ticket?: Ticket;
  readonly plan: string;
  readonly base: string;
  /** Where `base` is: the tip of the lane's base (tests first), or the lane's head (tests for a review's findings). */
  readonly on: "default" | "head";
  /** How to name the lane's base. Missing: the default branch. */
  readonly branch?: string;
  readonly properties: ReadonlyArray<Property>;
  /** What the owner decided before the plan. */
  readonly decisions: ReadonlyArray<Decision>;
  readonly api: string | null;
  /** The plan's places worth reading. Missing: none (tea: `carry.plan?.pointers ?? []`). */
  readonly pointers?: ReadonlyArray<Pointer>;
  /** The plan's jobs. Missing: none. */
  readonly jobs?: ReadonlyArray<Job>;
  readonly box: Box;
  /** The repo's test command, config's `tests.run`: null when the repo sets none. */
  readonly testCommand: ReadonlyArray<string> | null;
  readonly redo: { readonly note: string; readonly files: ReadonlyArray<File> } | null;
}): string =>
  // tea program.ts:1285 (and :660 on a redo) tells the test writer these slots.
  fillBrief(loadBrief("test-writer"), {
    // tea: ticketWords(at), the title and body fenced (program.ts:757).
    ticket: ticketSlot(ask),
    // tea: `Version ${version}. ${summary}`. çırak's plan is one Markdown text.
    plan: ask.plan,
    // tea: jobsList(plan).
    jobs: jobsWords(ask.jobs ?? []),
    // tea: decidedWords(carry).
    decided: ownerWords(ask.ticket, ask.decisions),
    base: ask.base,
    where:
      ask.on === "default"
        ? `${ask.base} is ${ask.branch === undefined ? "the default branch" : `the tip of ${ask.branch}, the branch this work builds on`}. A test that imports a name the build will add cannot load before the build, and that counts as failing.`
        : `${ask.base} is the lane's head. A review of the build found problems; before the builder fixes them, write one test for each Property below. A \`new\` one must fail there: the problem is still there. The builder may not change your tests.`,
    // tea: the Properties as fenced JSON.
    properties: fenced(JSON.stringify(ask.properties, null, 1), "json"),
    // tea: the plan's interface fenced as ts, else "None.".
    interface: ask.api === null ? "None." : fenced(ask.api, "ts"),
    // tea: listed(pointers.map((p) => `${p.at}: ${p.why}`)) (program.ts:1292).
    pointers: pointersWords(ask.pointers ?? []),
    includes: listed(ask.box.includes),
    taken: listed(ask.box.taken),
    helpers: helpersWords(ask.properties),
    // tea: settings.test_writer.run, joined. çırak's repo may set none: see testCommandWords.
    test_command: testCommandWords(ask.testCommand),
    // tea: listed(redo.files). çırak adds the owner's note and each file's last text.
    redo: ask.redo
      ? `${ask.redo.note}\n\n${ask.redo.files.map((f) => `\`${f.path}\`\n${fenced(f.text, "ts")}`).join("\n\n")}`
      : "None.",
  });

// --- The run on the base (tea: results.ts, checked.ts) ---

const Assertion = Schema.Struct({
  ancestorTitles: Schema.optionalKey(Schema.Array(Schema.String)),
  title: Schema.String,
  fullName: Schema.optionalKey(Schema.String),
  status: Schema.String,
  failureMessages: Schema.optionalKey(Schema.NullOr(Schema.Array(Schema.String))),
});

/** As much of vitest's JSON report as is read. */
export const Report = Schema.Struct({
  testResults: Schema.Array(
    Schema.Struct({
      name: Schema.String,
      status: Schema.optionalKey(Schema.String),
      message: Schema.optionalKey(Schema.NullOr(Schema.String)),
      assertionResults: Schema.Array(Assertion),
    }),
  ),
});
export type Report = typeof Report.Type;

export const Result = Schema.Literals(["red", "green"]);
export type Result = typeof Result.Type;

/** A file that did not load because a name it imports does not exist yet: red, the code a `new` test waits for. */
const WAITS_ON_CODE = /Cannot find module|Failed to (resolve|load)|does not provide an export|is not exported|ERR_MODULE_NOT_FOUND/;

/**
 * Each named test's result in a report: red when it failed, or its file did not load for want of code; green when it
 * passed. A test the report does not hold, or a file that failed to load for another reason, gets none. Pure.
 */
export const resultsOf = (report: Report, tests: ReadonlyArray<Named>): ReadonlyArray<{ readonly property: string; readonly result: Result }> =>
  tests.flatMap((test): ReadonlyArray<{ readonly property: string; readonly result: Result }> => {
    const file = report.testResults.find((r) => r.name === test.file || r.name.endsWith(`/${test.file}`));
    if (file === undefined) return [];
    // tea's match (results.ts:58), plus the `describe > it` path that çırak's own failure lines print (failuresOf):
    // a writer that copies that form names its test so. Tea has the same gap.
    const found = file.assertionResults.find((a) => {
      const path = [...(a.ancestorTitles ?? []), a.title].join(" > ");
      return a.title === test.name || a.fullName === test.name || a.fullName?.endsWith(` ${test.name}`) || path === test.name || path.endsWith(` > ${test.name}`);
    });
    if (found !== undefined) {
      if (found.status === "passed") return [{ property: test.property, result: "green" }];
      // A test that ran and failed is red, whatever it threw, as tea: frozen/packages/pipeline/src/stages/test-writer/results.ts:7.
      if (found.status === "failed") return [{ property: test.property, result: "red" }];
      return [];
    }
    return file.assertionResults.length === 0 && WAITS_ON_CODE.test(file.message ?? "") ? [{ property: test.property, result: "red" }] : [];
  });

/**
 * The runner's diagnostic from a vitest JSON report, or the terminal output when the report holds none.
 * When `of` names the failing draft, only those files' JSON `message` counts — never another file's assertion — so a
 * load/syntax error that only appears on the terminal is not hidden. Without `of`, file messages and named-test
 * failure messages are both used. Pure.
 */
export const diagnosticOf = (report: Report, output: string, of?: ReadonlyArray<string>): string => {
  const focused = of !== undefined && of.length > 0;
  const files = focused
    ? report.testResults.filter((f) => of.some((p) => f.name === p || f.name.endsWith(`/${p}`)))
    : report.testResults;
  const parts: string[] = [];
  for (const file of files) {
    if ((file.message ?? "").trim()) parts.push(file.message!.trim());
    if (focused) continue;
    for (const a of file.assertionResults) {
      for (const m of a.failureMessages ?? []) {
        if (m.trim()) parts.push(m.trim());
      }
    }
  }
  return parts.join("\n\n") || output;
};

/**
 * Paths among `paths` whose file still failed to load for a reason other than missing code (empty assertionResults,
 * failed status, message not WAITS_ON_CODE). A findings retry must not advance while any retained writer file is still
 * in this state. Pure.
 */
export const loadBroke = (report: Report, paths: ReadonlyArray<string>): ReadonlyArray<string> =>
  paths.filter((path) => {
    const file = report.testResults.find((r) => r.name === path || r.name.endsWith(`/${path}`));
    if (file === undefined || file.assertionResults.length > 0) return false;
    if (file.status !== undefined && file.status !== "failed") return false;
    return !WAITS_ON_CODE.test(file.message ?? "");
  });

/** The surprises, in the order the first is named: a bug today, a test too weak, no test. */
export const SURPRISES = ["fails_on_base", "already_passes", "cannot_test"] as const;
export const Surprise = Schema.Literals(SURPRISES);
export type Surprise = typeof Surprise.Type;

/** What each surprise says to the owner. `base`: how to name the branch the tests ran on. */
export const surpriseWords = (base: string): Readonly<Record<Surprise, string>> => ({
  fails_on_base: `its test fails on ${base}, where that part should already work: a bug today, or a wrong test`,
  already_passes: `its test passes on ${base}, before any build: the test does not see the change, or it is already done`,
  cannot_test: "the writer says no test can check it",
});

/** One property the owner is asked about. */
export const Found = Schema.Struct({ property: PropertyId, for: Surprise, why: Schema.optionalKey(Schema.String) });
export type Found = typeof Found.Type;

/** One test's result on the base. */
export const Checked = Schema.Struct({ property: PropertyId, result: Result });
export type Checked = typeof Checked.Type;

/** The run on the base, read: each test's result, and each surprise. Or the tests it said nothing for. Pure. */
export const readRun = (
  properties: ReadonlyArray<Property>,
  drafted: Pick<Drafted, "tests" | "cannot">,
  results: ReadonlyArray<{ readonly property: string; readonly result: Result }>,
): { readonly checked: ReadonlyArray<Checked>; readonly found: ReadonlyArray<Found> } | { readonly missing: ReadonlyArray<string> } => {
  const missing: Array<string> = [];
  const checked: Array<Checked> = [];
  const found: Array<Found> = [];
  for (const test of drafted.tests) {
    const property = properties.find((p) => p.id === test.property);
    const result = results.findLast((r) => r.property === test.property)?.result;
    if (property === undefined || result === undefined) {
      missing.push(test.property);
      continue;
    }
    checked.push({ property: property.id, result });
    if (property.behavior === "new" && result === "green") found.push({ property: property.id, for: "already_passes" });
    if (property.behavior === "existing" && result === "red") found.push({ property: property.id, for: "fails_on_base" });
  }
  if (missing.length) return { missing };
  for (const c of drafted.cannot) found.push({ property: c.property, for: "cannot_test", why: c.why });
  return { checked, found };
};

/** Each failing test in a report by name (its file, each describe, its title), with the first line of why. Pure. */
export const failuresOf = (report: Report, root: string): ReadonlyArray<string> =>
  report.testResults.flatMap((file) => {
    const path = file.name.startsWith(`${root}/`) ? file.name.slice(root.length + 1) : file.name;
    const failed = file.assertionResults.filter((a) => a.status === "failed");
    const first = (text: string | null | undefined) => (text ?? "").split("\n").map((l) => l.trim()).find(Boolean)?.slice(0, 200) ?? "";
    if (failed.length) return failed.map((a) => `${[path, ...(a.ancestorTitles ?? []), a.title].join(" > ")}: ${first(a.failureMessages?.[0])}`);
    return file.status === "failed" ? [`${path}: ${first(file.message)}`] : [];
  });
