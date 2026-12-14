import { readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

const skill = fileURLToPath(new URL("../../../skills/setup-cirak/", import.meta.url));
const read = (rel: string): string => readFileSync(join(skill, rel), "utf8");

/** The text of section 4b (Workflows) of setup-cirak's SKILL.md. */
const workflowsSection = (): string => {
  const text = read("SKILL.md");
  const start = text.search(/^## 4b\b/m);
  expect(start, "SKILL.md has a section 4b").toBeGreaterThanOrEqual(0);
  const rest = text.slice(start + 1);
  const end = rest.search(/^## /m);
  return end === -1 ? rest : rest.slice(0, end);
};

describe("setup-cirak on a yarn repo", () => {
  it("writes publish and mutation workflows that log in, publish and add Stryker with yarn 1 and yarn 2+", () => {
    const section = workflowsSection();
    const publish = read("workflows/publish.yaml");
    const mutation = read("workflows/mutation.yaml");
    const problems: string[] = [];

    // Publish: `yarn npm publish` is Yarn 2+ only and reads npmAuthToken / YARN_NPM_AUTH_TOKEN, never .npmrc's
    // NODE_AUTH_TOKEN. If the skill uses it, it must give yarn its token and say what Yarn 1 does instead.
    if (/yarn npm publish/.test(section)) {
      if (!/YARN_NPM_AUTH_TOKEN|npmAuthToken/.test(section + "\n" + publish)) {
        problems.push("`yarn npm publish` with only NODE_AUTH_TOKEN set: Yarn 2+ never reads it");
      }
      if (!/yarn\s*(?:v?1\b|classic)|yarn@1|classic yarn/i.test(section)) {
        problems.push("`yarn npm publish` does not exist in Yarn 1, and the skill does not say what Yarn 1 does");
      }
    }

    // Mutation: the pnpm add line keeps `--silent` when the agent swaps in `yarn add -D …`, and Yarn 2+'s add has
    // no such option. Either the template's add line has no --silent, or the skill tells the agent to drop it.
    const addLine = mutation.split("\n").find((line) => /\bpnpm add\b/.test(line));
    const yarnInSkill = /\byarn add\b/.test(section);
    if (addLine !== undefined && /--silent\b/.test(addLine) && yarnInSkill && !/--silent/.test(section)) {
      problems.push("mutation's add line keeps --silent, which `yarn add` in Yarn 2+ rejects");
    }

    expect(problems, problems.join("; ")).toEqual([]);
  });
});
