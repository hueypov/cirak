/**
 * Tests first: what counts as a test file, so a test writer changes only tests, and which files it wrote, so a builder
 * that changes one stops for the owner.
 */
import type { Event } from "./lane.ts";

/** Test files by the usual names across languages: test folders, `*.test.*` / `*.spec.*`, `*Tests.swift`, `*_test.go`, `test_*.py`. Pure. */
export const isTestPath = (path: string): boolean => {
  const name = path.split("/").at(-1) ?? path;
  return (
    /(^|\/)(tests?|__tests__|spec|specs|[A-Za-z0-9]+Tests)\//.test(path) ||
    /\.(test|spec)\.[A-Za-z0-9]+$/.test(name) ||
    /Tests?\.swift$/.test(name) ||
    /_test\.go$/.test(name) ||
    /^test_.*\.py$/.test(name) ||
    /_test\.py$/.test(name)
  );
};

/** Every file the test writer wrote on this lane, in any round, each once. Pure. */
export const writtenFiles = (events: ReadonlyArray<Event>): ReadonlyArray<string> => [
  ...new Set(events.flatMap((e) => (e._tag === "TestsWritten" || e._tag === "TestsBroke" || e._tag === "MutantsAnswered" ? e.files : []))),
];
