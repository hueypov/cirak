import { expect, it } from "vitest";
import { loadCommitted } from "./config.ts";

// A shared repo can require the çırak that stops a lane after a take-over (issue #180).

it("p21: settings that need çırak version 2 are accepted", () => {
  expect(() => loadCommitted("[cirak]\nminimum = 2\n", "acme/web@main:.cirak.toml")).not.toThrow();
});
