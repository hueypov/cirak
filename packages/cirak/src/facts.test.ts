import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { githubPath, readFacts } from "./facts.ts";

const made: Array<string> = [];
const repo = (files: Record<string, string>) => {
  const root = mkdtempSync(join(tmpdir(), "cirak-facts-"));
  made.push(root);
  execFileSync("git", ["init", "-q", root]);
  for (const [path, text] of Object.entries(files)) {
    mkdirSync(join(root, path, ".."), { recursive: true });
    writeFileSync(join(root, path), text);
  }
  return root;
};
afterEach(() => made.splice(0).forEach((root) => rmSync(root, { recursive: true, force: true })));

describe("githubPath", () => {
  it.each([
    ["https://github.com/acme/web.git", "acme/web"],
    ["git@github.com:acme/web.git", "acme/web"],
    ["https://github.com/acme/web", "acme/web"],
    ["https://gitlab.com/acme/web.git", null],
  ])("%s → %s", (origin, path) => expect(githubPath(origin)).toBe(path));
});

describe("readFacts", () => {
  it("calls a repo with only a README empty", () => {
    expect(readFacts(repo({ "README.md": "# x" })).empty).toBe(true);
  });

  it("reads the package manager from the lockfile and only the checks the scripts have", () => {
    const facts = readFacts(
      repo({ "package.json": JSON.stringify({ scripts: { test: "vitest", build: "tsc" } }), "pnpm-lock.yaml": "" }),
    );
    expect(facts.node?.packageManager).toBe("pnpm");
    expect(facts.install).toEqual(["pnpm", "install", "--frozen-lockfile"]);
    expect(facts.checks).toEqual([{ name: "test", run: ["pnpm", "run", "test"] }]);
  });

  it("prefers the packageManager field over a lockfile", () => {
    const facts = readFacts(repo({ "package.json": JSON.stringify({ packageManager: "bun@1.3.0" }), "package-lock.json": "{}" }));
    expect(facts.node?.packageManager).toBe("bun");
  });

  it("names the records layout the repo already uses", () => {
    expect(readFacts(repo({ ".decisions/0001-x.md": "x" })).records.layout).toBe("fabrika");
    expect(readFacts(repo({ ".kalfa/kalfa.toml": "", ".decisions/0001-x.md": "x" })).records.layout).toBe("kalfa");
    expect(readFacts(repo({ "src/a.ts": "" })).records.layout).toBe(null);
  });

  it("finds rust and go checks", () => {
    const names = readFacts(repo({ "Cargo.toml": "", "go.mod": "" })).checks.map((c) => c.run.join(" "));
    expect(names).toEqual(["cargo check", "cargo test", "go vet ./...", "go test ./..."]);
  });
});
