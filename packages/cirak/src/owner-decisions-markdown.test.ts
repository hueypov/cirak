import { expect, it } from "vitest";
import { briefOf } from "./briefs.ts";
import { defaults } from "./config.ts";
import { criteriaOf } from "./criteria.ts";
import { ownerWords } from "./review.ts";

it("p1 keeps a fenced decision example in a list out of the build decision slot", () => {
  const body = [
    "- ```markdown",
    "  ## Owner decision (example)",
    "  Add a guard.",
    "  ```",
    "",
    "## Background",
    "Ordinary instructions.",
  ].join("\n");
  const ticket = { title: "Move requests", body, open: true, url: "https://github.com/acme/moves/issues/76" };
  const brief = {
    criteria: criteriaOf(["Handle move requests"]), plan: "Implement move handling.",
    tasks: [], deviations: [], properties: [], api: null, tests: null,
  };
  const prompt = briefOf({ _tag: "Build", brief, task: 0 }, { owner: "acme", name: "moves" }, 76, ticket, defaults, []);
  const slot = prompt.match(/^# Owner decisions\s*\n([\s\S]*?)(?=^# )/m)?.[1];
  expect(slot).toBeDefined();
  expect(slot).toMatch(/^None\.$/m);
  expect(slot).not.toContain("Owner decision (example)");
  expect(slot).not.toContain("Add a guard.");
  expect(slot).not.toContain("Ordinary instructions.");
  expect(prompt.slice(prompt.lastIndexOf("# The ticket"))).toContain(body);
});

it("p2 ends an owner decision at an underlined heading of the same or higher level", () => {
  for (const underline of ["----------", "=========="]) {
    const body = [
      "## Owner decision",
      "Keep move unchanged.",
      "",
      "Background",
      underline,
      "Add a guard in move.",
    ].join("\n");
    const binding = ownerWords({ title: "Move requests", body }, []);
    expect(binding, underline).toContain("## Owner decision");
    expect(binding, underline).toContain("Keep move unchanged.");
    expect(binding, underline).not.toContain("Background");
    expect(binding, underline).not.toContain("Add a guard in move.");
  }
});
