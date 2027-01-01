import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { NodeServices } from "@effect/platform-node";
import { Effect, Layer, Logger } from "effect";
import { Command } from "effect/cli";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { command } from "./command.ts";
import { defaults, rulesOf } from "./config.ts";
import { failureLine } from "./failure.ts";
import type { Event } from "./lane.ts";
import { saveLane } from "./local.ts";
import { layer as storeLayer, Store } from "./store.ts";

// `cirak share` as a whole command, in a public repo (issue #204): through the real GitHub layer, over a fetch that
// answers as GitHub does. Git, the secret check and the lane database are real, in a temp folder.

const repo = { owner: "acme", name: "web" };
const ISSUE = 8;
const BRANCH = "cirak-8";

const json = (status: number, value: unknown) => new Response(JSON.stringify(value), { status, headers: { "content-type": "application/json" } });

/** A public acme/web, whose issue 8 is ada's, the signed-in user. */
const github = async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
  const url = new URL(input instanceof Request ? input.url : input);
  const method = (init?.method ?? (input instanceof Request ? input.method : "GET")).toUpperCase();
  switch (`${method} ${url.pathname}`) {
    case "GET /user":
      return json(200, { login: "ada", id: 1 });
    case "GET /repos/acme/web":
      return json(200, { full_name: "acme/web", default_branch: "main", private: false });
    case `GET /repos/acme/web/issues/${ISSUE}`:
      return json(200, {
        id: 1,
        number: ISSUE,
        title: "Posts",
        body: "Posts work",
        html_url: `https://github.com/acme/web/issues/${ISSUE}`,
        state: "open",
        labels: [],
        assignees: [{ login: "ada", id: 1, type: "User" }],
      });
    default:
      return json(404, { message: "Not Found" });
  }
};

const sh = (cwd: string, ...args: ReadonlyArray<string>) =>
  execFileSync("git", ["-C", cwd, ...args], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim();

let dir = "";
let origin = "";
let project = "";
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "cirak-share-command-"));
  vi.stubEnv("GITHUB_TOKEN", "test-token");
  vi.stubEnv("HOME", join(dir, "home"));
  vi.stubEnv("CIRAK_HOME", join(dir, "cirak-home"));
  vi.stubEnv("XDG_CONFIG_HOME", join(dir, "config"));
  vi.stubGlobal("fetch", github);
  // A local origin whose path names github.com/acme/web, so the folder reads as that repo.
  origin = join(dir, "github.com", "acme", "web.git");
  project = join(dir, "project");
  execFileSync("git", ["init", "-q", "--bare", "-b", "main", origin]);
  execFileSync("git", ["init", "-q", "-b", "main", project]);
  sh(project, "remote", "add", "origin", origin);
  for (const [key, value] of [["user.email", "t@t"], ["user.name", "t"], ["commit.gpgsign", "false"]] as const) sh(project, "config", key, value);
  vi.spyOn(process, "cwd").mockReturnValue(project);
});
afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
  rmSync(dir, { recursive: true, force: true });
});

const commit = (file: string, text: string): string => {
  writeFileSync(join(project, file), text);
  sh(project, "add", "-A");
  sh(project, "commit", "-q", "-m", file);
  return sh(project, "rev-parse", "HEAD");
};

/** Every branch on origin but main, with its commit. */
const shared = (): ReadonlyArray<string> =>
  sh(origin, "for-each-ref", "--format=%(refname:strip=2) %(objectname)", "refs/heads")
    .split("\n")
    .filter((line) => !line.startsWith("main "));

/** What one `cirak` command did. `refusal`: the line it failed with; null when it worked. */
const cirak = async (...args: ReadonlyArray<string>): Promise<{ readonly refusal: string | null; readonly printed: string }> => {
  const lines: Array<string> = [];
  vi.spyOn(console, "log").mockImplementation((line: string) => void lines.push(line));
  const run = Command.runWith(command, { version: "0.0.0" })([...args]).pipe(Effect.provide(NodeServices.layer));
  const exit = await Effect.runPromiseExit(run as Effect.Effect<void, unknown, never>);
  return { refusal: exit._tag === "Failure" ? failureLine(exit.cause) : null, printed: lines.join("\n") };
};

it("p8: cirak share in a public repo pushes nothing and prints the command with --public, and pushes the lane's commits once --public is given", { timeout: 60_000 }, async () => {
  commit(".cirak.toml", '[checks]\ngithub = "none"\n\n[[checks.run]]\nname = "gitleaks"\nrun = ["true"]\n');
  sh(project, "push", "-q", "origin", "main");
  sh(project, "checkout", "-q", "--detach");
  commit("one.txt", "one");
  const work = commit("two.txt", "two");
  sh(project, "checkout", "-q", "main");
  saveLane(project, { issue: ISSUE, branch: BRANCH, published: false }, work);

  const events: ReadonlyArray<Event> = [
    { _tag: "Triaged", doneWhen: ["posts work"] },
    { _tag: "Planned", plan: "Finish the posts" },
    { _tag: "PlanApproved" },
    { _tag: "Built", summary: "Finished the posts" },
  ];
  await Effect.runPromise(
    Effect.gen(function* () {
      const store = yield* Store;
      const rules = rulesOf(defaults);
      for (const event of events) yield* store.append(repo, ISSUE, yield* store.read(repo, ISSUE, rules), event, rules);
    }).pipe(Effect.provide(Layer.mergeAll(storeLayer, Logger.layer([Logger.make(() => {})])))) as Effect.Effect<void, unknown>,
  );

  const without = await cirak("share", "--issue", String(ISSUE));
  expect(shared(), "nothing is pushed without --public").toEqual([]);
  expect(without.refusal).toBeNull();
  const printed = /cirak share\b[^\n`]*/.exec(without.printed)?.[0] ?? "";
  expect(printed, without.printed).toMatch(/\s--public\b/);
  expect(printed).toMatch(new RegExp(`--issue[ =]${ISSUE}\\b`));

  const given = await cirak("share", "--issue", String(ISSUE), "--public");
  expect(given.refusal).toBeNull();
  expect(shared()).toEqual([`${BRANCH} ${work}`]);
});
