import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { NodeServices } from "@effect/platform-node";
import { Effect } from "effect";
import { Command } from "effect/cli";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { command } from "./command.ts";
import { failureLine } from "./failure.ts";

// `cirak operator` and `cirak next` as whole commands, through the real GitHub layer, over a fetch that answers as
// GitHub's REST API does. The lane database is a real file in a temp home.

// No test here may start a model, also when `cirak next` wrongly goes on.
vi.mock("./lean.ts", async (importOriginal) => {
  const real = await importOriginal<typeof import("./lean.ts")>();
  const { Effect: E, Layer } = await import("effect");
  return { ...real, layer: Layer.succeed(real.Lean, real.Lean.of({ run: () => E.die(new Error("a model was asked to run")) })) };
});

const ISSUE = 146;

const json = (status: number, value: unknown) =>
  new Response(JSON.stringify(value), { status, headers: { "content-type": "application/json" } });

/** A GitHub that holds acme/web's issue 146; the signed-in user is ada. */
const github = (assigned: ReadonlyArray<string>) => {
  let assignees = [...assigned];
  const comments: Array<string> = [];
  /** Every call that is not a read. */
  const writes: Array<string> = [];
  const at = `/repos/acme/web/issues/${ISSUE}`;
  const issue = () => ({
    id: 1,
    number: ISSUE,
    title: "Claim an issue",
    body: "the body",
    html_url: `https://github.com/acme/web/issues/${ISSUE}`,
    state: "open",
    labels: [],
    assignees: assignees.map((login, i) => ({ login, id: 100 + i, type: "User" })),
  });
  const answer = async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
    const url = new URL(input instanceof Request ? input.url : input);
    const method = (init?.method ?? (input instanceof Request ? input.method : "GET")).toUpperCase();
    const text =
      init?.body !== undefined && init.body !== null
        ? await new Response(init.body as BodyInit).text()
        : input instanceof Request
          ? await input.text()
          : "";
    const sent = (text === "" ? {} : JSON.parse(text)) as { readonly assignees?: ReadonlyArray<string>; readonly body?: string };
    if (method !== "GET") writes.push(`${method} ${url.pathname}`);
    const route = `${method} ${url.pathname}`;
    if (route === "GET /user") return json(200, { login: "ada", id: 1 });
    if (route === "GET /repos/acme/web") return json(200, { full_name: "acme/web", default_branch: "main" });
    if (route === "GET /repos/acme/web/branches") return json(200, []);
    if (route === `GET ${at}`) return json(200, issue());
    if (route === `GET ${at}/comments` || route === `GET ${at}/labels`) return json(200, []);
    if (route === `POST ${at}/labels`) return json(200, []);
    if (route === `POST ${at}/assignees`) {
      for (const login of sent.assignees ?? []) if (!assignees.includes(login)) assignees.push(login);
      return json(201, issue());
    }
    if (route === `DELETE ${at}/assignees`) {
      assignees = assignees.filter((a) => !(sent.assignees ?? []).includes(a));
      return json(200, issue());
    }
    if (route === `POST ${at}/comments`) {
      comments.push(sent.body ?? "");
      return json(201, { id: comments.length, html_url: `https://github.com/acme/web/issues/${ISSUE}#issuecomment-${comments.length}` });
    }
    return json(404, { message: "Not Found" });
  };
  return {
    answer,
    comments,
    writes,
    assignees: () => [...assignees],
    /** Someone changes the assignees on GitHub's page. */
    reassign: (now: ReadonlyArray<string>) => void (assignees = [...now]),
  };
};

let dir: string;
let hub: ReturnType<typeof github>;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "cirak-take-test-"));
  vi.stubEnv("GITHUB_TOKEN", "test-token");
  vi.stubEnv("CIRAK_HOME", join(dir, "cirak-home"));
  vi.stubEnv("XDG_CONFIG_HOME", join(dir, "config"));
  vi.stubGlobal("fetch", (input: string | URL | Request, init?: RequestInit) => hub.answer(input, init));
  // A local origin whose path names github.com/acme/web, so the folder reads as that repo.
  const origin = join(dir, "github.com", "acme", "web.git");
  const project = join(dir, "project");
  const git = (...args: ReadonlyArray<string>) => execFileSync("git", args, { stdio: "ignore" });
  git("init", "-q", "--bare", "-b", "main", origin);
  git("clone", "-q", origin, project);
  git("-C", project, "-c", "user.email=t@t", "-c", "user.name=t", "commit", "-q", "--allow-empty", "-m", "main");
  git("-C", project, "push", "-q", "origin", "HEAD:main");
  vi.spyOn(process, "cwd").mockReturnValue(project);
});
afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
  rmSync(dir, { recursive: true, force: true });
});

/** What one `cirak` command did. `refusal`: the line it failed with; null when it worked. */
type Ran = { readonly refusal: string | null; readonly printed: string };

const cirak = async (...args: ReadonlyArray<string>): Promise<Ran> => {
  const lines: Array<string> = [];
  vi.spyOn(console, "log").mockImplementation((line: string) => void lines.push(line));
  const run = Command.runWith(command, { version: "0.0.0" })([...args]).pipe(Effect.provide(NodeServices.layer));
  const exit = await Effect.runPromiseExit(run as Effect.Effect<void, unknown, never>);
  return { refusal: exit._tag === "Failure" ? failureLine(exit.cause) : null, printed: lines.join("\n") };
};

/** Checks the command printed an operator's target and task, and answers the task. */
const taskOf = (ran: Ran, label: string): string => {
  expect(ran.refusal, label).toBeNull();
  const operator = JSON.parse(ran.printed) as { readonly target: unknown; readonly task: string };
  expect(operator, label).toEqual({
    target: { providerInstanceId: expect.any(String), model: expect.any(String) },
    task: expect.stringContaining(`acme/web#${ISSUE}`),
  });
  return operator.task;
};

it("p3: the take-over command a refusal prints names the people assigned, and run as it is it makes the user the only assignee", { timeout: 30_000 }, async () => {
  for (const people of [["bora"], ["bora", "cem"]]) {
    const label = people.join(" + ");
    // Each round has its own empty lane database.
    vi.stubEnv("CIRAK_HOME", join(dir, `home-of-${people.length}`));
    hub = github(people);

    const first = await cirak("operator", "--issue", `${ISSUE}`);
    expect(first.refusal, label).not.toBeNull();
    expect(hub.writes, label).toEqual([]);

    const command = /cirak (operator\b[^`\n]*?--take-issue[ =]([@A-Za-z0-9,-]+))/.exec(first.refusal ?? "");
    expect(command, `a command with names in: ${first.refusal}`).not.toBeNull();
    const [, args = "", names = ""] = command ?? [];
    expect(names.split(",").map((name) => name.replace(/^@/, "")).sort(), label).toEqual(people);

    const second = await cirak(...args.split(/\s+/));
    taskOf(second, label);
    expect(hub.assignees(), label).toEqual(["ada"]);
  }
});

it("p4: --take-over on an issue assigned only to the user replaces the earlier operator and changes nothing on the issue", { timeout: 30_000 }, async () => {
  hub = github(["ada"]);
  const earlier = taskOf(await cirak("operator", "--issue", `${ISSUE}`), "the earlier operator");
  // The fixture holds: without the flag, the earlier operator keeps the lane.
  expect((await cirak("operator", "--issue", `${ISSUE}`)).refusal).toMatch(/another operator/i);

  const task = taskOf(await cirak("operator", "--issue", `${ISSUE}`, "--take-over"), "the new operator");
  // The task holds the operator's own id.
  expect(task).not.toBe(earlier);
  expect(hub.writes).toEqual([]);
  expect(hub.assignees()).toEqual(["ada"]);
});

it("p5: --take-over on an issue assigned to someone else is refused, names them and changes nothing on the issue", { timeout: 30_000 }, async () => {
  // With a free lane, then with an earlier operator of the user on it.
  hub = github(["bora"]);
  const free = await cirak("operator", "--issue", `${ISSUE}`, "--take-over");
  expect(free.refusal).toContain("bora");
  expect(hub.writes).toEqual([]);
  expect(hub.assignees()).toEqual(["bora"]);

  hub.reassign(["ada"]);
  taskOf(await cirak("operator", "--issue", `${ISSUE}`), "the earlier operator");
  hub.reassign(["bora"]);
  const held = await cirak("operator", "--issue", `${ISSUE}`, "--take-over");
  expect(held.refusal).toContain("bora");
  expect(hub.writes).toEqual([]);
  expect(hub.assignees()).toEqual(["bora"]);
});

it("p6: next run by hand on a lane with no steps, while someone else is assigned, is refused, names them and sends GitHub only reads", { timeout: 30_000 }, async () => {
  hub = github(["bora"]);
  const ran = await cirak("next", "--issue", `${ISSUE}`);
  expect(hub.writes).toEqual([]);
  expect(ran.refusal).toContain("bora");
  expect(hub.assignees()).toEqual(["bora"]);
});

it("#173 p4: --take-issue takes names with a leading @, for all of the people or only some", { timeout: 30_000 }, async () => {
  for (const [i, { people, names }] of [
    { people: ["bora"], names: "@bora" },
    { people: ["bora", "cem"], names: "@bora,@cem" },
    { people: ["bora", "cem"], names: "bora,@cem" },
  ].entries()) {
    // Each round has its own empty lane database.
    vi.stubEnv("CIRAK_HOME", join(dir, `home-${i}`));
    hub = github(people);
    taskOf(await cirak("operator", "--issue", `${ISSUE}`, "--take-issue", names), names);
    expect(hub.assignees(), names).toEqual(["ada"]);
  }
});

it("#173 p5: --take-issue without a real name fails on a free issue, prints no task and changes nothing on GitHub", { timeout: 30_000 }, async () => {
  for (const names of [",", "@", " , @"]) {
    // Nobody is assigned: a later check would refuse an empty list on an issue someone else has.
    hub = github([]);
    const ran = await cirak("operator", "--issue", `${ISSUE}`, "--take-issue", names);
    expect(ran.refusal, names).not.toBeNull();
    expect(ran.printed, names).not.toContain(`acme/web#${ISSUE}`);
    expect(hub.writes, names).toEqual([]);
    expect(hub.assignees(), names).toEqual([]);
  }
});
