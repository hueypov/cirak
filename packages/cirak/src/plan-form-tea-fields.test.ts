import { describe, expect, it } from "vitest";
import { planForm } from "./intake.ts";

// Review finding (c4): tea's plan brief asks for PlanDraft fields çırak's plan form lacked (pointers, jobs). They
// were reworded away, and writerPrompt and build.md filled `pointers` and `jobs` with a hard-coded "None.".
// c4 says a field the brief asks for is added to the form.
describe("the plan form and tea's PlanDraft fields", () => {
  it("planForm has the pointers and jobs fields tea's plan brief asks for", () => {
    const fields = Object.keys(planForm.properties);
    expect(fields).toContain("pointers");
    expect(fields).toContain("jobs");
  });
});
