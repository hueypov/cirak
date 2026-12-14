import { describe, expect, it } from "vitest";
import { criteriaOf } from "./criteria.ts";
import { type IntakePack, planPrompt } from "./intake.ts";

const body = "UNIQUE-BODY-7f3a91 the widget breaks on save";
const pack: IntakePack = {
  issue: { number: 41, title: "Widget breaks", body },
  rules: [{ file: "AGENTS.md", text: "Be kind." }],
  paths: ["src/a.ts"],
  morePaths: 0,
  others: [],
};

const count = (text: string, part: string) => text.split(part).length - 1;

describe("planPrompt sends the ticket once", () => {
  it("holds the issue's text once, under # The ticket", () => {
    const text = planPrompt(pack, criteriaOf(["it works"]), null);
    expect(count(text, body)).toBe(1);
    expect(text.indexOf(body)).toBeGreaterThan(text.indexOf("# The ticket"));
    expect(text).not.toContain("## Issue #41:");
  });
});
