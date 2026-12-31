import { Effect } from "effect";
import { FetchHttpClient } from "effect/http";
import { afterEach, expect, it, vi } from "vitest";
import { Forge, layer as forgeLayer, type Repo } from "./forge.ts";

// The assignee calls through the real GitHub layer, over a fetch that answers as GitHub's REST API does.

const repo: Repo = { owner: "acme", name: "web" };
const ISSUE = 146;

afterEach(() => {
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
});

/** GitHub's side of one issue's assignees: its routes, its bodies and its answers. */
const githubWith = (assigned: ReadonlyArray<string>) => {
  let assignees = [...assigned];
  const json = (status: number, value: unknown) =>
    new Response(JSON.stringify(value), { status, headers: { "content-type": "application/json" } });
  const issue = () => ({
    id: 1,
    number: ISSUE,
    title: "Claim an issue",
    body: "the body",
    html_url: `https://github.com/acme/web/issues/${ISSUE}`,
    state: "open",
    labels: [],
    comments: 0,
    assignee: assignees.length === 0 ? null : { login: assignees[0], id: 100, type: "User" },
    assignees: assignees.map((login, i) => ({ login, id: 100 + i, type: "User" })),
  });
  return async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
    const url = new URL(typeof input === "string" ? input : input instanceof URL ? input.href : input.url);
    const method = (init?.method ?? (input instanceof Request ? input.method : "GET")).toUpperCase();
    const text =
      init?.body !== undefined && init.body !== null
        ? await new Response(init.body as BodyInit).text()
        : input instanceof Request
          ? await input.text()
          : "";
    const sent = (text === "" ? {} : JSON.parse(text)) as { readonly assignees?: ReadonlyArray<string> };
    const at = `/repos/acme/web/issues/${ISSUE}`;
    if (url.pathname === at && method === "GET") return json(200, issue());
    if (url.pathname === at && method === "PATCH") {
      // An edit of the issue replaces the whole list.
      if (sent.assignees) assignees = [...sent.assignees];
      return json(200, issue());
    }
    if (url.pathname === `${at}/assignees` && method === "POST") {
      for (const login of sent.assignees ?? []) if (!assignees.includes(login)) assignees.push(login);
      return json(201, issue());
    }
    if (url.pathname === `${at}/assignees` && method === "DELETE") {
      assignees = assignees.filter((a) => !(sent.assignees ?? []).includes(a));
      return json(200, issue());
    }
    return json(404, { message: "Not Found" });
  };
};

it("p12: after one person is added and another removed through the real GitHub layer, the next read lists the right people", async () => {
  vi.stubEnv("GITHUB_TOKEN", "test-token");
  const fakeFetch = githubWith(["ada", "bora", "deniz"]);
  vi.stubGlobal("fetch", fakeFetch);
  const program = Effect.gen(function* () {
    const forge = yield* Forge;
    if (!forge.assignees || !forge.assign || !forge.unassign) throw new Error("the GitHub layer has no assignee calls");
    yield* forge.assign(repo, ISSUE, "cem");
    yield* forge.unassign(repo, ISSUE, ["bora"]);
    return yield* forge.assignees(repo, ISSUE);
  });
  const fetchRef = (FetchHttpClient as unknown as { readonly Fetch?: unknown }).Fetch;
  const withFetch = (fetchRef ? program.pipe(Effect.provideService(fetchRef as never, fakeFetch as never)) : program) as typeof program;
  const now = await Effect.runPromise(withFetch.pipe(Effect.provide(forgeLayer)));
  expect([...now].sort()).toEqual(["ada", "cem", "deniz"]);
});
