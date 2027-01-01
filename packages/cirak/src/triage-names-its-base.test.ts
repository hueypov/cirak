import { expect, it } from "vitest";
import { type IntakePack, triagePrompt } from "./intake.ts";

// The triage prompt names the commit its working folder is at (issue #212).

const pack: IntakePack = {
  issue: { number: 142, title: "Posts", body: "Posts work", comments: [] },
  rules: [],
  paths: ["own.ts"],
  morePaths: 0,
  others: [],
};

const sentencesOn = (text: string) => text.split(/(?<=\.)\s+/).filter((s) => /\bfolder\b/i.test(s));
/** What the brief itself says about the working folder, before its first section. */
const introOn = (prompt: string) => sentencesOn(prompt.slice(0, prompt.indexOf("\n## "))).join(" ");
/** Without the words that only say where the folder is not. */
const claims = (sentence: string) => sentence.replace(/\bnot (at |on |of )?(the|its) default branch/gi, "");

it("p10: for a lane on another branch, the working folder's sentence names it, and none says the default branch", () => {
  const prompt = triagePrompt({ ...pack, on: { branch: "cirak-139", sha: "a".repeat(40) } });
  expect(introOn(prompt)).toContain("cirak-139");
  for (const sentence of sentencesOn(prompt)) expect(claims(sentence)).not.toMatch(/default branch/i);
});

it("p11: for a lane that continues earlier work, the working folder's sentence names that branch and its last commit", () => {
  const sha = "b".repeat(40);
  const prompt = triagePrompt({
    ...pack,
    work: { branch: "ada/cirak-142", sha, pr: null, commits: ["abc1234 Start the posts"], moreCommits: 0, files: ["own.ts"], moreFiles: 0 },
  });
  expect(introOn(prompt)).toContain("ada/cirak-142");
  expect(introOn(prompt)).toContain(sha);
});
