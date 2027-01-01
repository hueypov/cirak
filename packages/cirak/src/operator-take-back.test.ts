import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { NodeServices } from "@effect/platform-node";
import { Effect } from "effect";
import { Command } from "effect/cli";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { command } from "./command.ts";
import { defaults, rulesOf } from "./config.ts";
import { failureLine } from "./failure.ts";
import type { Event } from "./lane.ts";
import * as StoreLive from "./store.ts";

// The take-back command a stopped lane prints (issue #180), run as whole commands through the real GitHub layer, over a
// fetch that answers as GitHub does. The lane database is a real file in a temp home.

const repo = { owner: "acme", name: "web" };
const ISSUE = 146;
const rules = rulesOf(defaults);

let assignees: Array<string> = [];
const json = (status: number, value: unknown) =>
  new Response(JSON.stringify(value), { status, headers: { "content-type": "application/json" } });
const issue = () => ({
  id: 1,
  number: ISSUE,
  title: "Post once",
  body: "the body",
  html_url: `https://github.com/acme/web/issues/${ISSUE}`,
  state: "open",
  labels: [],
  assignees: assignees.map((login, i) => ({ login, id: 100 + i, type: "User" })),
});

/** GitHub, with acme/web's open issue 146; the signed-in user is ada. */
const github = async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
  const url = new URL(input instanceof Request ? input.url : input);
  const method = (init?.method ?? (input instanceof Request ? input.method : "GET")).toUpperCase();
  const text =
    init?.body !== undefined && init.body !== null
      ? await new Response(init.body as BodyInit).text()
      : input instanceof Request
        ? await input.text()
        : "";
  const sent = (text === "" ? {} : JSON.parse(text)) as { readonly assignees?: ReadonlyArray<string> };
  const at = `/repos/acme/web/issues/${ISSUE}`;
  switch (`${method} ${url.pathname}`) {
    case "POST /graphql":
      return json(200, { data: { repository: { issue: { state: "OPEN", closedByPullRequestsReferences: { nodes: [] } } } } });
    case "GET /user":
      return json(200, { login: "ada", id: 1 });
    case "GET /repos/acme/web":
      return json(200, { full_name: "acme/web", default_branch: "main" });
    case "GET /repos/acme/web/branches":
      return json(200, []);
    case `GET ${at}`:
      return json(200, issue());
    case `GET ${at}/comments`:
    case `GET ${at}/labels`:
    case `POST ${at}/labels`:
      return json(200, []);
    case `POST ${at}/assignees`:
      for (const login of sent.assignees ?? []) if (!assignees.includes(login)) assignees.push(login);
      return json(201, issue());
    case `DELETE ${at}/assignees`:
      assignees = assignees.filter((a) => !(sent.assignees ?? []).includes(a));
      return json(200, issue());
    case `POST ${at}/comments`:
      return json(201, { id: 1, html_url: `https://github.com/acme/web/issues/${ISSUE}#issuecomment-1` });
    default:
      return json(404, { message: "Not Found" });
  }
};

let dir = "";
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "cirak-take-back-"));
  vi.stubEnv("GITHUB_TOKEN", "test-token");
  vi.stubEnv("CIRAK_HOME", join(dir, "cirak-home"));
  vi.stubEnv("XDG_CONFIG_HOME", join(dir, "config"));
  vi.stubGlobal("fetch", github);
  // The origin's path names github.com/acme/web, so the folder reads as that repo.
  const origin = join(dir, "github.com", "acme", "web.git");
  const project = join(dir, "project");
  const git = (...args: ReadonlyArray<string>) => execFileSync("git", args, { stdio: "ignore" });
  git("init", "-q", "--bare", "-b", "main", origin);
  git("clone", "-q", origin, project);
  git("-C", project, "-c", "user.email=t@t", "-c", "user.name=t", "commit", "-q", "--allow-empty", "-m", "main");
  git("-C", project, "push", "-q", "origin", "HEAD:main");
  vi.spyOn(process, "cwd").mockReturnValue(project);
  vi.spyOn(console, "log").mockImplementation(() => {});
});
afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
  rmSync(dir, { recursive: true, force: true });
});

/** Runs one `cirak` command, and answers the line it was refused with; null when it worked. */
const cirak = async (...args: ReadonlyArray<string>): Promise<string | null> => {
  const run = Command.runWith(command, { version: "0.0.0" })([...args]).pipe(Effect.provide(NodeServices.layer));
  const exit = await Effect.runPromiseExit(run as Effect.Effect<void, unknown, never>);
  return exit._tag === "Failure" ? failureLine(exit.cause) : null;
};

const inStore = <A>(use: (store: StoreLive.Store["Service"]) => Effect.Effect<A, unknown>): Promise<A> =>
  Effect.runPromise(StoreLive.Store.pipe(Effect.flatMap(use), Effect.provide(StoreLive.layer)) as Effect.Effect<A>);
const holder = async () => (await inStore((store) => store.lease(repo, ISSUE))).lease?.holder ?? null;
const step = async () => (await inStore((store) => store.read(repo, ISSUE, rules))).lane._tag;

const parked: ReadonlyArray<Event> = [
  { _tag: "Triaged", doneWhen: ["posts once"] },
  { _tag: "Planned", plan: "Post once" },
  { _tag: "PlanApproved" },
  { _tag: "Stuck", reason: "the builder needs a person" },
];

it("p19: the take-back command from the stop line works as printed while the earlier operator still holds the lane", { timeout: 60_000 }, async () => {
  assignees = ["ada"];
  expect(await cirak("operator", "--issue", `${ISSUE}`)).toBeNull();
  const earlier = await holder();
  expect(earlier).not.toBeNull();
  await inStore((store) =>
    Effect.gen(function* () {
      let kept = yield* store.read(repo, ISSUE, rules);
      for (const event of parked) kept = yield* store.append(repo, ISSUE, kept, event, rules);
    }),
  );

  assignees = ["bora"];
  const line = await cirak("resume", "--issue", `${ISSUE}`);
  expect(line).not.toBeNull();
  expect(await holder()).toBe(earlier);
  const printed = /cirak (operator\b[^`\n]*?--take-issue[ =][A-Za-z0-9,-]+(?:\s+--[a-z-]+)*)/.exec(line ?? "");
  expect(printed, `a take-back command in: ${line}`).not.toBeNull();

  expect(await cirak(...printed![1]!.split(/\s+/))).toBeNull();
  expect(assignees).toEqual(["ada"]);
  const now = await holder();
  expect(now).not.toBeNull();
  expect(now).not.toBe(earlier);
  expect(await step()).toBe("Parked");

  expect(await cirak("resume", "--issue", `${ISSUE}`)).toBeNull();
  expect(await step()).toBe("Build");
});
