import { execFileSync } from "node:child_process";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { NodeServices } from "@effect/platform-node";
import { Effect } from "effect";
import { Command } from "effect/cli";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { command } from "./command.ts";
import type { WhoRow } from "./work.ts";

// `cirak who` as a whole command, through the real GitHub layer, over a fetch that answers as GitHub's REST API does.

let dir: string;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "cirak-who-test-"));
  vi.stubEnv("GITHUB_TOKEN", "test-token");
  vi.stubEnv("CIRAK_HOME", join(dir, "cirak-home"));
  vi.stubEnv("XDG_CONFIG_HOME", join(dir, "config"));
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

const issue = (number: number, labels: ReadonlyArray<string>, more: object = {}) => ({
  number,
  title: `Issue ${number}`,
  state: "open",
  labels: labels.map((name) => ({ name })),
  assignees: [{ login: "ada" }],
  updated_at: "2026-12-30T10:00:00Z",
  ...more,
});
const pull = (number: number, ref: string, from: string | null = "acme/web") => ({
  number,
  html_url: `https://github.com/acme/web/pull/${number}`,
  head: { ref, repo: from === null ? null : { full_name: from } },
  base: { repo: { full_name: "acme/web" } },
});

/** Runs `cirak who` against a GitHub that holds these; answers what it printed and the methods it sent. */
const who = async (github: { issues: ReadonlyArray<object>; pulls?: ReadonlyArray<object>; brokenPage?: number }) => {
  const methods: Array<string> = [];
  const json = (status: number, value: unknown) =>
    new Response(JSON.stringify(value), { status, headers: { "content-type": "application/json" } });
  vi.stubGlobal("fetch", async (input: string | URL | Request, init?: RequestInit) => {
    const url = new URL(input instanceof Request ? input.url : input);
    methods.push((init?.method ?? (input instanceof Request ? input.method : "GET")).toUpperCase());
    const page = Number(url.searchParams.get("page") ?? 1);
    const size = Number(url.searchParams.get("per_page") ?? 30);
    const paged = (all: ReadonlyArray<object>) => json(200, all.slice((page - 1) * size, page * size));
    if (url.pathname === "/repos/acme/web") return json(200, { full_name: "acme/web", default_branch: "main" });
    if (url.pathname === "/repos/acme/web/issues")
      return page === github.brokenPage ? json(422, { message: "broken page" }) : paged(github.issues);
    if (url.pathname === "/repos/acme/web/pulls") return paged(github.pulls ?? []);
    return json(404, { message: "Not Found" });
  });
  const printed: Array<string> = [];
  vi.spyOn(console, "log").mockImplementation((line: string) => void printed.push(line));
  const run = Command.runWith(command, { version: "0.0.0" })(["who"]).pipe(Effect.provide(NodeServices.layer));
  const exit = await Effect.runPromiseExit(run as Effect.Effect<void, unknown, never>);
  const rows = () => {
    if (exit._tag === "Failure") throw new Error(`cirak who failed: ${String(exit)}`);
    return JSON.parse(printed.join("\n")) as ReadonlyArray<WhoRow>;
  };
  return { exit, printed, methods, rows };
};

/** `count` issues çırak does not work on, numbered from 1000. */
const others = (count: number) => Array.from({ length: count }, (_, i) => issue(1000 + i, ["bug"]));

it("p1: lists the lanes of every page with their fields, last changed first", async () => {
  const first = issue(7, ["bug", "cirak:build"], { title: "First page", updated_at: "2026-12-29T10:00:00Z" });
  const second = issue(8, ["cirak:done", "cirak:needs-you"], {
    title: "Second page",
    assignees: [{ login: "bora" }, { login: "cem" }],
    updated_at: "2026-12-30T10:00:00Z",
  });
  const got = await who({ issues: [first, ...others(110), second] });
  expect(got.rows()).toEqual([
    { number: 8, title: "Second page", assignees: ["bora", "cem"], unassigned: false, step: "needs-you", pr: null, changed: "2026-12-30T10:00:00Z" },
    { number: 7, title: "First page", assignees: ["ada"], unassigned: false, step: "build", pr: null, changed: "2026-12-29T10:00:00Z" },
  ]);
});

it("p1: prints no part of the list when a later page fails", async () => {
  const got = await who({ issues: [issue(7, ["cirak:build"]), ...others(110)], brokenPage: 2 });
  expect(got.exit).toMatchObject({ _tag: "Failure" });
  expect(String(got.exit)).toContain("broken page");
  expect(got.printed).toEqual([]);
});

it("p2: lists a lane nobody is assigned to as unassigned", async () => {
  const got = await who({ issues: [issue(7, ["cirak:plan"], { assignees: [] })] });
  expect(got.rows()).toMatchObject([{ number: 7, step: "plan", assignees: [], unassigned: true }]);
});

it("p3: with no history here, lists a lane started elsewhere, sends only reads and makes no lane database", async () => {
  const got = await who({ issues: [issue(7, ["cirak:build"])] });
  expect(got.rows().map((row) => row.number)).toEqual([7]);
  expect(new Set(got.methods)).toEqual(new Set(["GET"]));
  expect(existsSync(join(dir, "cirak-home"))).toBe(false);
});

it("p4: gives each issue its own PR, by whole number and never from a fork", async () => {
  const got = await who({
    issues: [15, 20, 30, 40, 151].map((n) => issue(n, ["cirak:review"])),
    pulls: [
      ...Array.from({ length: 100 }, (_, i) => pull(500 + i, `by-hand-${i}`)),
      pull(201, "cirak-151"),
      pull(202, "ada/cirak-15"),
      pull(203, "cirak-20-rules"),
      pull(204, "cirak-30", "eve/web"),
      pull(205, "cirak-30", null),
      pull(206, "cirak-40-rules"),
      pull(207, "cirak-40"),
    ],
  });
  const at = (number: number) => ({ number, url: `https://github.com/acme/web/pull/${number}` });
  expect(Object.fromEntries(got.rows().map((row) => [row.number, row.pr]))).toEqual({
    15: at(202),
    20: at(203),
    30: null,
    40: at(207),
    151: at(201),
  });
});

it("p5: leaves out ended lanes, unrelated issues and pull requests", async () => {
  const got = await who({
    issues: [
      issue(1, ["bug"]),
      issue(2, ["cirak:closed"]),
      issue(3, ["cirak:done"]),
      issue(4, ["cirak:build"], { pull_request: { url: "https://api.github.com/repos/acme/web/pulls/4" } }),
      issue(5, ["cirak:build"]),
    ],
  });
  expect(got.rows().map((row) => row.number)).toEqual([5]);
});
