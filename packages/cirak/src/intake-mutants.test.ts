import { describe, expect, it } from "vitest";
import { criteriaOf } from "./criteria.ts";
import { type IntakePack, planPrompt } from "./intake.ts";

const pack: IntakePack = { issue: { number: 9, title: "Title", body: "Body text" }, rules: [], paths: [], morePaths: 0, others: [] };

describe("planPrompt, as the mutants found it", () => {
  it("fences the ticket's title and body as markdown", () => {
    const text = planPrompt(pack, criteriaOf(["it works"]), null);
    expect(text).toContain("# The ticket\n\n```markdown\n# Title\n\nBody text\n```");
  });

  it("says no names were gathered", () => {
    const text = planPrompt(pack, criteriaOf(["it works"]), null);
    expect(text).toContain("# Names a user meets\n\nNone gathered.");
  });

  it("says None. when the owner asked nothing of the last plan", () => {
    const text = planPrompt(pack, criteriaOf(["it works"]), null);
    expect(text).toContain("# What the owner asked of the last plan\n\nNone.");
  });
});
