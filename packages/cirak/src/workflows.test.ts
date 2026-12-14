import { readdirSync, readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

// The shared shape (pinned shas, contents: read, no kept credentials, concurrency, triggers) is in
// setup-workflows.test.ts. This file pins each template's own job and the skill step that writes them.
const skill = fileURLToPath(new URL("../../../skills/setup-cirak/", import.meta.url));
const template = (name: string): string => readFileSync(`${skill}workflows/${name}`, "utf8");
const slots = (text: string): ReadonlyArray<string> => [...new Set([...text.matchAll(/\{\{(\w+)\}\}/g)].map((m) => m[1]!))].sort();

describe("setup-cirak's workflow templates", () => {
  it("are exactly check, text-rules, mutation and publish", () => {
    expect(readdirSync(`${skill}workflows`).sort()).toEqual(["check.yaml", "mutation.yaml", "publish.yaml", "text-rules.yaml"]);
  });

  it("leave only the slots the skill fills", () => {
    expect(slots(template("check.yaml"))).toEqual(["install", "steps"]);
    expect(slots(template("mutation.yaml"))).toEqual(["install", "src"]);
    expect(slots(template("publish.yaml"))).toEqual(["install"]);
    expect(slots(template("text-rules.yaml"))).toEqual([]);
  });

  it("check runs the repo's checks after its install, and {{steps}} stands on its own line", () => {
    const text = template("check.yaml");
    expect(text).toMatch(/run: \{\{install\}\}/);
    expect(text).toMatch(/^\{\{steps\}\}$/m);
  });

  it("text-rules runs a pinned gitleaks, checks its sha256 before running it, and fails on any finding", () => {
    const text = template("text-rules.yaml");
    expect(text).toMatch(/GITLEAKS_VERSION:\s*\d+\.\d+\.\d+/);
    expect(text).toMatch(/GITLEAKS_SHA256:\s*[0-9a-f]{64}\b/);
    const verify = text.indexOf("sha256sum -c");
    const scan = text.indexOf("gitleaks dir");
    expect(verify).toBeGreaterThan(0);
    expect(scan).toBeGreaterThan(verify);
    expect(text).toMatch(/gitleaks dir[^\n]*--exit-code 1/);
  });

  it("mutation mutates only changed lines, keeps an incremental cache and writes a summary", () => {
    const text = template("mutation.yaml");
    expect(text).toMatch(/git", \["diff", "--unified=0"/);
    expect(text).toMatch(/incremental: true/);
    expect(text).toMatch(/actions\/cache@/);
    expect(text).toMatch(/GITHUB_STEP_SUMMARY/);
  });

  it("publish runs on a published release and publishes with provenance", () => {
    const text = template("publish.yaml");
    expect(text).toMatch(/^on:\s*\n\s+release:\s*\n\s+types:\s*\[published\]/m);
    expect(text).toMatch(/--provenance/);
    expect(text).toMatch(/id-token:\s*write/);
  });
});

describe("setup-cirak's workflows step", () => {
  const text = readFileSync(`${skill}SKILL.md`, "utf8");
  const step = text.slice(text.indexOf("## 4b."), text.indexOf("## 5."));

  it("writes check and text-rules always, mutation on [mutation], publish on the owner's yes", () => {
    expect(step).toMatch(/`check` and `text-rules`, always/);
    expect(step).toMatch(/`mutation`, only when `\.cirak\.toml` has `\[mutation\]`/);
    expect(step).toMatch(/`publish`, only on the owner's yes/);
    expect(text).toMatch(/"Does this repo publish packages\?"/);
  });

  it("never touches an existing workflow, names a same-named one in the PR, and lints what it wrote", () => {
    expect(step).toMatch(/Never change, move or delete any of them/);
    expect(step).toMatch(/already exists[^\n]*: leave it alone and name it in the PR body/);
    expect(step).toMatch(/`actionlint`/);
    expect(text).toMatch(/settings, records and CI workflows only/);
  });
});
