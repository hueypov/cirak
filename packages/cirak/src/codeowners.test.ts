import { describe, expect, it } from "vitest";
import { approvalOf, ownerRulesOf, ownersOf, patternOf } from "./codeowners.ts";

const matches = (pattern: string, path: string) => patternOf(pattern).test(path);

describe("patternOf", () => {
  it("matches a bare name or glob at any depth, and a folder's whole tree", () => {
    expect(matches("*", "a/b/c.ts")).toBe(true);
    expect(matches("*.js", "src/deep/x.js")).toBe(true);
    expect(matches("*.js", "src/x.ts")).toBe(false);
    expect(matches("build/", "app/build/out.txt")).toBe(true);
  });

  it("anchors a pattern with a leading or inner slash to the root", () => {
    expect(matches("/docs/", "docs/a/b.md")).toBe(true);
    expect(matches("/docs/", "src/docs/a.md")).toBe(false);
    expect(matches("apps/web", "apps/web/x.tsx")).toBe(true);
    expect(matches("apps/web", "x/apps/web/y.tsx")).toBe(false);
  });

  it("keeps `/*` to the folder's own files, and lets `**` cross folders", () => {
    expect(matches("docs/*", "docs/a.md")).toBe(true);
    expect(matches("docs/*", "docs/deep/a.md")).toBe(false);
    expect(matches("**/logs", "a/b/logs/x.log")).toBe(true);
    expect(matches("/infra/**/main.tf", "infra/a/b/main.tf")).toBe(true);
    expect(matches("a.b", "aXb")).toBe(false);
  });
});

describe("owners", () => {
  const rules = ownerRulesOf(`
# everything is mine
*            @huey
/infra/      @acme/ops   # the ops team
/infra/dev/
*.sql        @dba @huey
`);

  it("lets the last matching rule win, and a rule with no owners free the path", () => {
    expect(ownersOf(rules, "src/a.ts")).toEqual(["@huey"]);
    expect(ownersOf(rules, "infra/prod/main.tf")).toEqual(["@acme/ops"]);
    expect(ownersOf(rules, "infra/dev/main.tf")).toEqual([]);
    expect(ownersOf(rules, "infra/x.sql")).toEqual(["@dba", "@huey"]);
  });

  const head = "h".repeat(40);
  const approved = (login: string, commit = head) => ({ login, state: "APPROVED", commit });

  it("needs nothing when no changed file has an owner", () => {
    expect(approvalOf(rules, ["infra/dev/x.tf"], "huey", false, [], head)).toEqual({ _tag: "not_needed" });
  });

  it("asks my own yes for files only I own, as tea's self-approval", () => {
    expect(approvalOf(rules, ["src/a.ts"], "Huey", false, [], head)).toMatchObject({ _tag: "missing", wants: [expect.stringContaining("your yes for src/a.ts")] });
    expect(approvalOf(rules, ["src/a.ts"], "huey", true, [], head)).toEqual({ _tag: "given" });
  });

  it("needs an approving review at the head from another owner, and never counts mine or an older head's", () => {
    expect(approvalOf(rules, ["db/m.sql"], "huey", true, [approved("huey"), approved("dba", "old")], head)).toMatchObject({
      _tag: "missing",
      wants: [`an approving GitHub review at hhhhhhh from @dba for db/m.sql`],
    });
    expect(approvalOf(rules, ["db/m.sql"], "huey", true, [approved("DBA")], head)).toEqual({ _tag: "given" });
  });

  it("cannot tell for a file only a team owns", () => {
    expect(approvalOf(rules, ["infra/prod/main.tf"], "huey", true, [approved("someone")], head)).toMatchObject({ _tag: "unknown" });
  });
});
