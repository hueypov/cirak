import { Effect } from "effect";
import { FetchHttpClient } from "effect/http";
import { afterEach, expect, it, vi } from "vitest";
import { Forge, layer as forgeLayer, type Repo } from "./forge.ts";

const repo: Repo = { owner: "acme", name: "web" };
const ISSUE = 58;
const TOTAL = 250;

afterEach(() => {
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
});

const ASSOCIATIONS = ["OWNER", "NONE", "MEMBER", "CONTRIBUTOR", "COLLABORATOR"];
const START = Date.UTC(2026, 0, 1);
/** The issue's comments as GitHub keeps them, oldest first. The account behind the eighth is gone. */
const onGitHub = Array.from({ length: TOTAL }, (_, i) => ({
  id: 9000 + i,
  html_url: `https://github.com/acme/web/issues/${ISSUE}#issuecomment-${9000 + i}`,
  user: i === 7 ? null : { login: `person-${i % 9}`, id: 100 + (i % 9) },
  author_association: ASSOCIATIONS[i % ASSOCIATIONS.length]!,
  created_at: new Date(START + i * 3_600_000).toISOString().replace(".000Z", "Z"),
  updated_at: "2026-11-11T11:11:11Z",
  body: `comment ${i}\n\nwith a second line`,
}));

/** Reads the issue through the real GitHub layer, over a fetch that pages as GitHub does. */
const readIssue = (brokenPage: number | null) => {
  vi.stubEnv("GITHUB_TOKEN", "test-token");
  const fakeFetch = async (input: string | URL | Request): Promise<Response> => {
    const url = new URL(typeof input === "string" ? input : input instanceof URL ? input.href : input.url);
    const json = (status: number, value: unknown, headers: Record<string, string> = {}) =>
      new Response(JSON.stringify(value), { status, headers: { "content-type": "application/json", ...headers } });
    if (url.pathname === `/repos/acme/web/issues/${ISSUE}`)
      return json(200, { number: ISSUE, title: "Free a lane", body: "the body", html_url: `https://github.com/acme/web/issues/${ISSUE}`, state: "open", comments: TOTAL });
    if (url.pathname === `/repos/acme/web/issues/${ISSUE}/comments`) {
      const size = Math.min(100, Number(url.searchParams.get("per_page") ?? 30));
      const page = Number(url.searchParams.get("page") ?? 1);
      if (page === brokenPage) return json(422, { message: "this page is broken" });
      const after = new URL(url);
      after.searchParams.set("page", String(page + 1));
      return json(200, onGitHub.slice((page - 1) * size, page * size), page * size < TOTAL ? { link: `<${after.href}>; rel="next"` } : {});
    }
    return json(404, { message: "Not Found" });
  };
  vi.stubGlobal("fetch", fakeFetch);
  const program = Effect.gen(function* () {
    return yield* (yield* Forge).issue(repo, ISSUE).pipe(Effect.result);
  });
  const fetchRef = (FetchHttpClient as unknown as { readonly Fetch?: unknown }).Fetch;
  const withFetch = (fetchRef ? program.pipe(Effect.provideService(fetchRef as never, fakeFetch as never)) : program) as typeof program;
  return Effect.runPromise(withFetch.pipe(Effect.provide(forgeLayer)));
};

it("p9: an issue with 250 comments comes back with all of them, oldest first, each with login, association, date and body", async () => {
  const read = await readIssue(null);
  if (read._tag === "Failure") throw new Error(`the read failed: ${read.failure.why}`);
  expect(read.success).toMatchObject({ title: "Free a lane", body: "the body", open: true });
  expect(read.success.comments).toHaveLength(TOTAL);
  expect(read.success.comments).toEqual(
    onGitHub.map((c) => ({ login: c.user === null ? null : c.user.login, association: c.author_association, at: c.created_at, body: c.body })),
  );
});

it("p10: a failure on the second page of comments fails the whole read, with GitHub's reason", async () => {
  const read = await readIssue(2);
  expect(read._tag).toBe("Failure");
  if (read._tag !== "Failure") return;
  expect(read.failure.why).toMatch(/422|this page is broken/);
});
