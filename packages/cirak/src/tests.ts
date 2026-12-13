/**
 * Tests first: what counts as a test file, so a test writer changes only tests and a builder cannot quietly rewrite
 * the tests it must pass.
 */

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

/**
 * The tests a builder changed without saying so: each changed test file that no deviation names. A builder that must
 * change a test lists it as a deviation, with why, for the reviewer to judge. Pure.
 */
export const silentTestChanges = (changed: ReadonlyArray<string>, deviations: ReadonlyArray<string>): ReadonlyArray<string> =>
  changed.filter((path) => !deviations.some((d) => d.includes(path)));
