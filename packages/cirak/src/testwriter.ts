/**
 * Tests first, as tea's test writer (stages/test-writer): after the owner approves the plan and before any build, one
 * lean writer writes one test per property of the plan, and code runs them on the default branch.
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

export const Written = Schema.Struct({ files: Schema.Array(File), answers: Schema.Array(Answer) });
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
  },
  required: ["files", "answers"],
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

/** The test writer's answer, read: its files, each test by name, and each property no test can check. */
export type Drafted = {
  readonly files: ReadonlyArray<File>;
  readonly tests: ReadonlyArray<Named>;
  readonly cannot: ReadonlyArray<{ readonly property: string; readonly why: string }>;
};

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
  ];
  if (problems.length) return { refused: `fix each of these:\n${problems.map((p) => `- ${p}`).join("\n")}` };
  return {
    value: {
      files: w.files,
      tests: answers.flatMap((a) => (a.kind === "test" ? [{ property: a.id, file: a.file!, name: a.name!.trim() }] : [])),
      cannot: answers.flatMap((a) => (a.kind === "cannot" ? [{ property: a.id, why: a.why!.trim() }] : [])),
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

export const writerPrompt = (ask: {
  readonly issue: string;
  readonly plan: string;
  readonly base: string;
  /** Where `base` is: the default branch (tests first), or the lane's head (tests for a review's findings). */
  readonly on: "default" | "head";
  readonly properties: ReadonlyArray<Property>;
  readonly api: string | null;
  readonly box: Box;
  readonly redo: { readonly note: string; readonly files: ReadonlyArray<File> } | null;
}): string =>
  [
    `# Tests for ${ask.issue}`,
    "You are the test writer. You read the code and write tests; you change nothing in the repository. Hand back each new file whole in the form: code commits them.",
    ask.on === "default"
      ? `Write one test for each property below, against commit ${ask.base} (the default branch, your working folder).`
      : `A review of the build found problems. Before the builder fixes them, write one test for each below, against commit ${ask.base} (the lane's head, your working folder). The builder may not change your tests.`,
    ask.on === "default"
      ? "A `new` property's test must fail on that commit: the feature is not there yet. A test that imports a name the build will add cannot load before the build, and that counts as failing: that is the red the plan asks for."
      : "A `new` property's test must fail on that commit: the problem is still there.",
    "An `existing` property's test must pass on it: that part already works.",
    "If no test can check a property, answer `cannot` for it, and say why. Name each test exactly as its `it`/`test` title reads, inside its file.",
    "## The plan\n\n" + ask.plan,
    ask.api ? `## The names the build will add\n\nA \`new\` test compiles against these:\n\n\`\`\`ts\n${ask.api}\n\`\`\`` : "",
    "## Properties\n\n" +
      ask.properties
        .flatMap((p) => [`- ${p.id} (${p.behavior}): when ${p.when}, ${p.result}.`, `  Why it matters: ${p.why}`, ...p.code.map((c) => `  Checks \`${c.name}\` in \`${c.file}\``)])
        .join("\n"),
    "## What you may write\n\n" +
      ["Only new files, and only where one of these patterns matches:", ...ask.box.includes.map((i) => `- \`${i}\``), "Never change a file that exists, product code or test."].join("\n") +
      (ask.box.taken.length ? `\n\nThese exist already, so they are never written:\n${ask.box.taken.map((t) => `- \`${t}\``).join("\n")}` : ""),
    ask.redo
      ? `## The owner sent your last tests back\n\n${ask.redo.note}\n\nYour last files, to write again as needed:\n\n${ask.redo.files.map((f) => `\`${f.path}\`\n\`\`\`ts\n${f.text}\n\`\`\``).join("\n\n")}`
      : "",
    "Answer with the form: files (each new file, path and whole text), then answers (one per property: kind test with file and name, or kind cannot with why; the unused fields null).",
  ]
    .filter(Boolean)
    .join("\n\n");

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
      if (found.status === "failed") return [{ property: test.property, result: "red" }];
      return [];
    }
    return file.assertionResults.length === 0 && WAITS_ON_CODE.test(file.message ?? "") ? [{ property: test.property, result: "red" }] : [];
  });

/** The surprises, in the order the first is named: a bug today, a test too weak, no test. */
export const SURPRISES = ["fails_on_base", "already_passes", "cannot_test"] as const;
export const Surprise = Schema.Literals(SURPRISES);
export type Surprise = typeof Surprise.Type;

export const SURPRISE_WORDS: Readonly<Record<Surprise, string>> = {
  fails_on_base: "its test fails on the default branch, where that part should already work: a bug today, or a wrong test",
  already_passes: "its test passes on the default branch, before any build: the test does not see the change, or it is already done",
  cannot_test: "the writer says no test can check it",
};

/** One property the owner is asked about. */
export const Found = Schema.Struct({ property: PropertyId, for: Surprise, why: Schema.optionalKey(Schema.String) });
export type Found = typeof Found.Type;

/** One test's result on the base. */
export const Checked = Schema.Struct({ property: PropertyId, result: Result });
export type Checked = typeof Checked.Type;

/** The run on the base, read: each test's result, and each surprise. Or the tests it said nothing for. Pure. */
export const readRun = (
  properties: ReadonlyArray<Property>,
  drafted: Drafted,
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
