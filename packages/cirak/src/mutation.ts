/**
 * The mutation step, tea's (stages/mutation): after the checks pass and before review, code runs StrykerJS on the
 * source lines the change added. No agent sits in it.
 *
 *   list       Stryker's own instrumenter makes every mutant on the lines; the ignorer (arid.ts) takes some out
 *   sample     at most `most` of them, drawn with a seed: the same on every run
 *   run        Stryker on those mutants only, against the repo's own vitest tests
 *   typecheck  each mutant no test killed, put in alone, then the repo's typecheck. One it rejects is a compile error,
 *              not counted: no build could ship it
 *
 * Every mutant that survives blocks, and goes to the test writer (testwriter.ts, work.ts): a test that kills it, or why
 * none can (`cannot`, the owner says) or should (`noise`, the owner rates it).
 *
 * Stryker is added to the run's throwaway copy with the repo's own package manager, so it finds the repo's vitest;
 * nothing in the project changes. It runs from the copy's root, as tea's does, so its sandbox holds the whole repo.
 */
import { existsSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, relative } from "node:path";
import { fileURLToPath } from "node:url";
import { Schema } from "effect";
import { IGNORER } from "./arid.ts";
import { execute, run } from "./check.ts";
import type { Config } from "./config.ts";
import type { Added } from "./exam.ts";
import { type Job, jobsWords } from "./guides.ts";
import { idOf, type Lives, mutantText, type Survived } from "./mutant.ts";
import { ownerWords, type Decision, fenced, type Ticket } from "./review.ts";
import { stopLeftIn } from "./strays.ts";
import { File, onceEach, type Property, saidLines, testCommandWords, ticketSlot } from "./testwriter.ts";
import { fillBrief, loadBrief } from "./prompts.ts";

/** Lines `from` to `to` of one file, both in, counted from 1. */
export type Span = { readonly file: string; readonly from: number; readonly to: number };

/** A file Stryker can mutate and a test is not: a test's own lines are not graded (tea: scope.ts, `isSource`). Pure. */
export const isSource = (path: string): boolean =>
  /\.[cm]?[jt]sx?$/.test(path) && !/\.(test|spec)\.[cm]?[jt]sx?$/.test(path) && !/\.d\.[cm]?ts$/.test(path) && !/(^|\/)[^/]*\.config\.[cm]?[jt]s$/.test(path);

/** The lines to mutate: each source line the change added, joined into spans, by file then line. Pure. */
export const spansOf = (added: ReadonlyArray<Added>): ReadonlyArray<Span> => {
  const lines = added.filter((a) => isSource(a.path)).sort((a, b) => (a.path === b.path ? a.line - b.line : a.path < b.path ? -1 : 1));
  const out: Array<{ file: string; from: number; to: number }> = [];
  for (const a of lines) {
    const last = out.at(-1);
    if (last !== undefined && last.file === a.path && a.line <= last.to + 1) last.to = Math.max(last.to, a.line);
    else out.push({ file: a.path, from: a.line, to: a.line });
  }
  return out;
};

/** A tiny seeded generator (mulberry32), so a sample is the same on every run. */
const seeded = (seed: number): (() => number) => {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
};

/** At most `most` of `items`, drawn with `seed`, in their first order; all of them when they fit. Pure. */
export const sampleOf = <T>(items: ReadonlyArray<T>, seed: number, most: number): ReadonlyArray<T> => {
  if (items.length <= most) return items;
  const at = items.map((_, i) => i);
  const next = seeded(seed);
  for (let i = at.length - 1; i > 0; i--) {
    const j = Math.floor(next() * (i + 1));
    [at[i], at[j]] = [at[j]!, at[i]!];
  }
  return at
    .slice(0, most)
    .sort((a, b) => a - b)
    .map((i) => items[i]!);
};

/** What one run found. */
export type Ran = {
  /** Mutants made on the lines, the ignored ones left out. */
  readonly found: number;
  readonly ignored: number;
  /** The sample Stryker ran. */
  readonly ran: number;
  readonly killed: number;
  readonly compileErrors: number;
  readonly survived: ReadonlyArray<Survived>;
};

const Position = Schema.Struct({ line: Schema.Int, column: Schema.Int });

/** One mutant as the instrumenter makes it: lines and columns from 0. */
const Made = Schema.Struct({
  fileName: Schema.String,
  mutatorName: Schema.String,
  replacement: Schema.String,
  status: Schema.optionalKey(Schema.NullOr(Schema.String)),
  location: Schema.Struct({ start: Position, end: Position }),
});
type Made = typeof Made.Type;

/** As much of Stryker's JSON report as is read: lines and columns from 1. */
const StrykerReport = Schema.Struct({
  files: Schema.Record(
    Schema.String,
    Schema.Struct({
      mutants: Schema.Array(
        Schema.Struct({
          mutatorName: Schema.String,
          replacement: Schema.optionalKey(Schema.String),
          status: Schema.String,
          location: Schema.Struct({ start: Position, end: Position }),
        }),
      ),
    }),
  ),
});
type Reported = (typeof StrykerReport.Type)["files"][string]["mutants"][number];

const decodeMade = Schema.decodeUnknownSync(Schema.fromJsonString(Schema.Array(Made)));
const decodeReport = Schema.decodeUnknownSync(Schema.fromJsonString(StrykerReport));

const KILLED = new Set(["Killed", "Timeout"]);
const UNCAUGHT = new Set(["Survived", "NoCoverage"]);

/** What Stryker says, and exits 1 on, when no test reaches the code it mutates: every mutant is uncaught. */
const NO_TESTS = "No tests were executed";

/** The offset of a report position (from 1) in `text`. Pure. */
const offsetOf = (text: string, at: { readonly line: number; readonly column: number }): number => {
  let off = 0;
  for (let l = 1; l < at.line; l++) off = text.indexOf("\n", off) + 1;
  return off + at.column - 1;
};

/**
 * `text` with one mutant put in by hand, as Stryker's own code has it. Stryker swaps a node of the tree, so a logical
 * operator's new text goes in brackets: `a && b || c` put in bare inside `... && d` would read another way. Pure.
 */
export const withMutant = (
  text: string,
  m: Pick<Reported, "mutatorName" | "replacement" | "location">,
): { readonly original: string; readonly text: string } => {
  const a = offsetOf(text, m.location.start);
  const b = offsetOf(text, m.location.end);
  const put = m.mutatorName === "LogicalOperator" ? `(${m.replacement ?? ""})` : (m.replacement ?? "");
  return { original: text.slice(a, b), text: `${text.slice(0, a)}${put}${text.slice(b)}` };
};

/** StrykerJS, its vitest runner, and its instrumenter: tea's version (experiment 124). */
const STRYKER = ["@stryker-mutator/core@10.1.1", "@stryker-mutator/vitest-runner@10.1.1", "@stryker-mutator/instrumenter@10.1.1"];

/** How to add dev packages with the repo's own package manager, by its lockfile. */
const addCommand = (copy: string): ReadonlyArray<string> =>
  existsSync(join(copy, "pnpm-lock.yaml"))
    ? ["pnpm", "add", "-D", "--silent"]
    : existsSync(join(copy, "yarn.lock"))
      ? ["yarn", "add", "-D", "--silent"]
      : existsSync(join(copy, "bun.lockb")) || existsSync(join(copy, "bun.lock"))
        ? ["bun", "add", "-d"]
        : ["npm", "install", "--no-save", "--silent"];

/** The folder of the package that owns `path` (its nearest package.json), if that package tests with vitest. */
const vitestPackageOf = (copy: string, path: string): string | null => {
  for (let dir = dirname(join(copy, path)); dir.startsWith(copy); dir = dirname(dir)) {
    const manifest = join(dir, "package.json");
    if (existsSync(manifest)) return /"vitest"\s*:/.test(readFileSync(manifest, "utf8")) ? dir : null;
    if (dir === copy) break;
  }
  return null;
};

/** The package's own vitest config file, if it has one, for Stryker's vitest runner. */
const vitestConfigOf = (pkg: string): { readonly configFile?: string } => {
  const found = ["vitest.config.ts", "vitest.config.mts", "vitest.config.js", "vitest.config.mjs", "vite.config.ts", "vite.config.mts", "vite.config.js", "vite.config.mjs"].find((f) =>
    existsSync(join(pkg, f)),
  );
  return found === undefined ? {} : { configFile: join(pkg, found) };
};

const ARID = fileURLToPath(new URL("./arid.ts", import.meta.url));

/** Lists every mutant on the spans with Stryker's instrumenter, resolved from the package, and the arid ignorer. */
const LIST = `
import { createRequire } from "node:module";
import { readFileSync } from "node:fs";
const [pkg, spansJson, arid] = process.argv.slice(2);
const require = createRequire(pkg + "/package.json");
const { Instrumenter } = await import(require.resolve("@stryker-mutator/instrumenter"));
const { shouldIgnore } = await import(arid);
const quiet = () => {};
const no = () => false;
const logger = { trace: quiet, debug: quiet, info: quiet, warn: quiet, error: quiet, fatal: quiet, isTraceEnabled: no, isDebugEnabled: no, isInfoEnabled: no, isWarnEnabled: no, isErrorEnabled: no, isFatalEnabled: no };
const spans = JSON.parse(spansJson);
const files = [...new Set(spans.map((s) => s.file))].map((name) => ({
  name,
  content: readFileSync(name, "utf8"),
  mutate: spans.filter((s) => s.file === name).map((s) => ({ start: { line: s.from - 1, column: 0 }, end: { line: s.to - 1, column: Number.MAX_SAFE_INTEGER } })),
}));
const made = await new Instrumenter(logger).instrument(files, { plugins: null, excludedMutations: [], ignorers: [{ shouldIgnore }] });
process.stdout.write(JSON.stringify(made.mutants.map((m) => ({ fileName: m.fileName, mutatorName: m.mutatorName, replacement: m.replacement, status: m.status ?? null, location: m.location }))));
`;

class Broke extends Error {}

const must = async (cwd: string, command: ReadonlyArray<string>, seconds: number, what: string, stop?: AbortSignal): Promise<string> => {
  const done = await run(cwd, command, seconds, stop);
  if (!done.ok) throw new Broke(`${what} failed:\n${done.output}`);
  return done.output;
};

/**
 * Runs the mutation step on `spans` (repo paths) in `copy`, a throwaway copy at the head. `typecheck`: the repo's own,
 * run from the copy's root. Answers what it found, or why it could not run.
 */
export const mutateIn = async (
  at: string,
  spans: ReadonlyArray<Span>,
  ask: { readonly seed: number; readonly most: number },
  config: Config,
  stop?: AbortSignal,
): Promise<Ran | { readonly broken: string }> => {
  // The real path: vitest finds the tests of a mutated file by it, and a temp folder is a link on macOS.
  const copy = realpathSync(at);
  const scratch = realpathSync(mkdtempSync(join(tmpdir(), "cirak-mutation-")));
  try {
    const byPackage = new Map<string, Array<Span>>();
    for (const span of spans) {
      const pkg = vitestPackageOf(copy, span.file);
      if (pkg !== null) byPackage.set(pkg, [...(byPackage.get(pkg) ?? []), span]);
    }
    const lister = join(scratch, "list.mjs");
    writeFileSync(lister, LIST);
    const made: Array<{ pkg: string; m: Made; file: string }> = [];
    for (const [pkg, mine] of byPackage) {
      await must(pkg, [...addCommand(copy), ...STRYKER], config.within, "adding Stryker", stop);
      const listed = await execute(
        pkg,
        ["node", lister, pkg, JSON.stringify(mine.map((s) => ({ ...s, file: join(copy, s.file) }))), ARID],
        { env: process.env, seconds: null, most: 256 * 1024 * 1024 },
        stop,
      );
      if (listed.ended._tag !== "Exited" || listed.ended.code !== 0) throw new Broke(`listing the mutants failed:\n${listed.stderr.trim().split("\n").slice(-15).join("\n")}`);
      for (const m of decodeMade(listed.stdout)) made.push({ pkg, m, file: relative(copy, m.fileName) });
    }
    const kept = made.filter((x) => x.m.status !== "Ignored");
    const picked = sampleOf(kept, ask.seed, ask.most);
    const none: Ran = { found: kept.length, ignored: made.length - kept.length, ran: 0, killed: 0, compileErrors: 0, survived: [] };
    if (picked.length === 0) return none;

    const idOfMade = (x: (typeof made)[number]) =>
      idOf({ file: x.file, line: x.m.location.start.line + 1, column: x.m.location.start.column + 1, mutator: x.m.mutatorName, replacement: x.m.replacement });
    const wanted = new Set(picked.map(idOfMade));
    const reported: Array<{ file: string; m: Reported }> = [];
    for (const pkg of byPackage.keys()) {
      const here = picked.filter((x) => x.pkg === pkg);
      if (here.length === 0) continue;
      const mutate = here.map((x) => {
        const { start, end } = x.m.location;
        return `${relative(copy, x.m.fileName)}:${start.line + 1}:${start.column}-${end.line + 1}:${end.column}`;
      });
      const out = join(scratch, `report-${reported.length}.json`);
      const configFile = join(scratch, `stryker-${reported.length}.json`);
      writeFileSync(
        configFile,
        JSON.stringify({
          testRunner: "vitest",
          // From the repo's root, as tea runs it (mutation/stryker.ts:370, :392): the sandbox is the whole repo, so a test
          // may read any file of it. Vitest runs in the package, with its own config when it has one.
          vitest: { dir: relative(copy, pkg) || ".", ...vitestConfigOf(pkg) },
          plugins: ["@stryker-mutator/vitest-runner", ARID],
          ignorers: [IGNORER],
          coverageAnalysis: "perTest",
          mutate,
          // Only these tests, when the repo names them (tea: stryker.config.json `testFiles`).
          ...(config.mutation.tests === null ? {} : { testFiles: config.mutation.tests }),
          concurrency: 2,
          reporters: ["json"],
          jsonReporter: { fileName: out },
          tempDirName: join(scratch, "sandbox"),
          // Stryker rewrites a tsconfig with TypeScript's JavaScript API, which TypeScript 7 does not have.
          tsconfigFile: join(scratch, "no-tsconfig.json"),
          timeoutMS: 60_000,
        }),
      );
      const ran = await run(copy, [join(pkg, "node_modules", ".bin", "stryker"), "run", configFile], config.within, stop);
      if (ran.ok) {
        const report = decodeReport(readFileSync(out, "utf8"));
        for (const [name, entry] of Object.entries(report.files)) for (const m of entry.mutants) reported.push({ file: relative(copy, join(copy, name)), m });
      } else if (ran.output.includes(NO_TESTS)) {
        // No test reaches these lines: every mutant is uncaught, never a broken run.
        for (const x of here)
          reported.push({
            file: x.file,
            m: {
              mutatorName: x.m.mutatorName,
              replacement: x.m.replacement,
              status: "NoCoverage",
              location: {
                start: { line: x.m.location.start.line + 1, column: x.m.location.start.column + 1 },
                end: { line: x.m.location.end.line + 1, column: x.m.location.end.column + 1 },
              },
            },
          });
      } else throw new Broke(`Stryker failed:\n${ran.output}`);
    }

    // A refusal by the typecheck only counts when the code passes it with no mutant in.
    let clean: boolean | null = null;
    const takes = async (file: string, m: Reported): Promise<{ readonly takes: boolean; readonly original: string }> => {
      const at = join(copy, file);
      const text = readFileSync(at, "utf8");
      const mutated = withMutant(text, m);
      if (config.mutation.typecheck === null) return { takes: true, original: mutated.original };
      writeFileSync(at, mutated.text);
      let ok: boolean;
      try {
        ok = (await run(copy, config.mutation.typecheck, config.within, stop)).ok;
      } finally {
        writeFileSync(at, text);
      }
      if (ok) return { takes: true, original: mutated.original };
      clean ??= (await run(copy, config.mutation.typecheck, config.within, stop)).ok;
      return { takes: !clean, original: mutated.original };
    };

    let killed = 0;
    let compileErrors = 0;
    const survived: Array<Survived> = [];
    const counted = new Set<string>();
    for (const { file, m } of reported) {
      const id = idOf({ file, line: m.location.start.line, column: m.location.start.column, mutator: m.mutatorName, replacement: m.replacement ?? "" });
      // Each mutant once: two of Stryker's at one start with one replacement share an id.
      if (!wanted.has(id) || counted.has(id)) continue;
      counted.add(id);
      if (KILLED.has(m.status)) killed++;
      else if (!UNCAUGHT.has(m.status)) compileErrors++;
      else {
        const said = await takes(file, m);
        if (!said.takes) compileErrors++;
        else survived.push({ mutant: id, mutator: m.mutatorName, original: said.original, replacement: m.replacement ?? "" });
      }
    }
    return { ...none, ran: picked.length, killed, compileErrors, survived };
  } catch (e) {
    return { broken: e instanceof Broke ? e.message : `the mutation step broke: ${e instanceof Error ? e.message : String(e)}` };
  } finally {
    // Stryker's test runs work in here, not in the copy.
    if (stop?.aborted) stopLeftIn([scratch]);
    rmSync(scratch, { recursive: true, force: true });
  }
};

// --- The test writer's mutants job (tea: test-writer/mutants.ts) ---

const MutantAnswer = Schema.Struct({
  mutant: Schema.String,
  answer: Schema.Literals(["test", "cannot", "noise"]),
  /** For `test`: the test's name, in `file`. */
  test: Schema.NullOr(Schema.String),
  file: Schema.NullOr(Schema.String),
  /** For `cannot` and `noise`. */
  why: Schema.NullOr(Schema.String),
});

/** `gaps` is tea's (test-writer-mutants.md): what the brief left unclear. Missing in a form from before #28. */
const Answered = Schema.Struct({ files: Schema.Array(File), answers: Schema.Array(MutantAnswer), gaps: Schema.optionalKey(Schema.Array(Schema.String)) });
const decodeAnswered = Schema.decodeUnknownSync(Answered);

export const mutantsForm = {
  type: "object",
  properties: {
    stuck: { type: ["string", "null"] },
    files: {
      type: "array",
      items: { type: "object", properties: { path: { type: "string" }, text: { type: "string" } }, required: ["path", "text"], additionalProperties: false },
    },
    answers: {
      type: "array",
      items: {
        type: "object",
        properties: {
          mutant: { type: "string" },
          answer: { type: "string", enum: ["test", "cannot", "noise"] },
          test: { type: ["string", "null"] },
          file: { type: ["string", "null"] },
          why: { type: ["string", "null"] },
        },
        required: ["mutant", "answer", "test", "file", "why"],
        additionalProperties: false,
      },
    },
    gaps: { type: "array", items: { type: "string" } },
  },
  required: ["files", "answers", "gaps"],
  additionalProperties: false,
} as const;

/** The writer's answers, read. */
export type MutantsDrafted = {
  readonly files: ReadonlyArray<File>;
  readonly tests: ReadonlyArray<{ readonly mutant: string; readonly file: string; readonly test: string }>;
  readonly cannot: ReadonlyArray<Lives>;
  readonly noise: ReadonlyArray<Lives>;
  /** What the brief left unclear, and what the writer did. */
  readonly gaps: ReadonlyArray<string>;
};

/** Reads the writer's answers, or every problem with them: the box's wall, and one answer per mutant. Pure. */
export const readAnswered = (
  form: unknown,
  survived: ReadonlyArray<Survived>,
  problemsOfFiles: (files: ReadonlyArray<File>) => ReadonlyArray<string>,
): { readonly value: MutantsDrafted } | { readonly refused: string } => {
  let read: typeof Answered.Type;
  try {
    read = decodeAnswered(form);
  } catch (e) {
    return { refused: `the form does not fit: ${e instanceof Error ? e.message : String(e)}` };
  }
  const answers = read.answers.map((a) => ({ ...a, id: a.mutant, kind: a.answer }));
  const problems = [
    ...problemsOfFiles(read.files),
    ...onceEach(answers, survived.map((m) => m.mutant), read.files, "a mutant that survived"),
    ...answers.flatMap((a) =>
      a.answer === "test" && !a.test?.trim() ? [`${a.id}'s test has no name.`] : a.answer !== "test" && !a.why?.trim() ? [`${a.id} says ${a.answer} without why.`] : [],
    ),
  ];
  if (problems.length) return { refused: `fix each of these:\n${problems.map((p) => `- ${p}`).join("\n")}` };
  const lives = (kind: "cannot" | "noise") => answers.flatMap((a) => (a.answer === kind ? [{ mutant: a.id, why: a.why!.trim() }] : []));
  return {
    value: {
      files: read.files,
      tests: answers.flatMap((a) => (a.answer === "test" ? [{ mutant: a.id, file: a.file!, test: a.test!.trim() }] : [])),
      cannot: lives("cannot"),
      noise: lives("noise"),
      gaps: saidLines(read.gaps),
    },
  };
};

/** What the writer is sent for its mutants job: briefs/test-writer-mutants.md (tea: brief.ts, `mutantsWriter`). Pure. */
export const mutantsPrompt = (ask: {
  readonly issue: string;
  /** The issue's title, text and comments, from the forge. */
  readonly ticket?: Ticket;
  readonly head: string;
  readonly survived: ReadonlyArray<Survived>;
  /** The plan's Properties, so an answer can name what a mutant touches. Missing: none (tea: `carry.plan?.properties ?? []`). */
  readonly properties?: ReadonlyArray<Property>;
  /** What the owner decided before the plan. Missing: none (tea: `carry.decided?.questions ?? []`). */
  readonly decisions?: ReadonlyArray<Decision>;
  /** The plan's jobs. Missing: none (tea: `jobsList(carry.plan)` of no plan). */
  readonly jobs?: ReadonlyArray<Job>;
  readonly includes: ReadonlyArray<string>;
  readonly taken: ReadonlyArray<string>;
  /** The repo's test command, config's `tests.run`. Missing: none (tea: `settings.test_writer?.run ?? []`). */
  readonly testCommand?: ReadonlyArray<string> | null;
  readonly note: string | null;
}): string => {
  const properties = ask.properties ?? [];
  // tea program.ts:1490 (the `mutants` step) tells the mutants step these slots. (:660 is the test writer's redo.)
  return fillBrief(loadBrief("test-writer-mutants"), {
    // tea: ticketWords(at), the title and body fenced (program.ts:757).
    ticket: ticketSlot(ask),
    // tea: jobsList(plan).
    jobs: jobsWords(ask.jobs ?? []),
    // tea: decidedWords(carry).
    decided: ownerWords(ask.ticket, ask.decisions),
    head: ask.head,
    // tea: the survivors as fenced JSON. çırak's own line per mutant names the same id, mutator, original and replacement.
    survived: ask.survived.map((m) => `- ${mutantText(m)}`).join("\n"),
    // tea: propertiesOf(carry, 1), fenced as JSON. çırak says "None." for a plan with none, as its build brief does.
    properties: properties.length ? fenced(JSON.stringify(properties, null, 1), "json") : "None.",
    includes: listedPaths(ask.includes),
    taken: listedPaths(ask.taken),
    // tea: settings.test_writer.run, joined. çırak's repo may set none: see testCommandWords.
    test_command: testCommandWords(ask.testCommand),
    // tea sends its note in place of the brief; çırak sends it with the brief.
    last: ask.note ?? "None.",
  });
};

/** A list of paths, or "None.", as tea's `listed`. */
const listedPaths = (items: ReadonlyArray<string>) => (items.length ? items.map((i) => `- \`${i}\``).join("\n") : "None.");
