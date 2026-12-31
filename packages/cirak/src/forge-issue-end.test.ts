import { Effect } from "effect";
import { afterEach, expect, it, vi } from "vitest";
import { Forge, layer as forgeLayer, type Repo } from "./forge.ts";

// How an issue stands, through the real GitHub layer, over a fetch that answers as GitHub's GraphQL API does (issue #180).

const repo: Repo = { owner: "acme", name: "web" };
const ISSUE = 146;

afterEach(() => {
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
});

const json = (status: number, value: unknown) =>
  new Response(JSON.stringify(value), { status, headers: { "content-type": "application/json" } });

/** Answers only for acme/web's issue 146, and, as GitHub does, only what the query asks for. */
const github = async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
  const url = input instanceof Request ? input.url : String(input);
  if (url !== "https://api.github.com/graphql") return json(404, { message: "Not Found" });
  const text = init?.body !== undefined && init.body !== null ? await new Response(init.body as BodyInit).text() : input instanceof Request ? await input.text() : "";
  const { query } = JSON.parse(text) as { readonly query: string };
  const names = ["acme", "web", `${ISSUE}`].every((word) => new RegExp(`\\b${word}\\b`).test(text));
  if (!names || !/\bissue\s*\(/.test(query)) return json(200, { data: { repository: { issue: null } }, errors: [{ message: "Could not resolve to an Issue" }] });
  const asked = (field: string) => new RegExp(`\\b${field}\\b`).test(query);
  // Without includeClosedPrs, GitHub leaves out every PR that is not open.
  const prs = /includeClosedPrs\s*:\s*true/.test(query) ? [{ number: 14, merged: false }, { number: 15, merged: true }] : [];
  const nodes = prs.map((pr) => ({ ...(asked("number") && { number: pr.number }), ...(asked("merged") && { merged: pr.merged }) }));
  return json(200, {
    data: {
      repository: {
        issue: { ...(asked("state") && { state: "CLOSED" }), ...(asked("closedByPullRequestsReferences") && { closedByPullRequestsReferences: { nodes } }) },
      },
    },
  });
};

it("p22: the real GitHub layer reads a closed issue and the number of its merged PR", async () => {
  vi.stubEnv("GITHUB_TOKEN", "test-token");
  vi.stubGlobal("fetch", github);
  const end = await Effect.runPromise(
    Effect.gen(function* () {
      const forge = yield* Forge;
      if (!forge.issueEnd) throw new Error("the GitHub layer cannot say how an issue stands");
      return yield* forge.issueEnd(repo, ISSUE);
    }).pipe(Effect.provide(forgeLayer)),
  );
  expect(end).toMatchObject({ open: false, merged: 15 });
});
