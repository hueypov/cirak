import { it } from "vitest";

// Owner decision (2026-12-18, review round 2): recovering a post lost when the process stops between the PR post
// and the issue post is out of scope. GitHub comments stay best-effort, so this finding gets no test.
it.skip("p4: dropped by the owner's decision that a post lost on a stop is not recovered", () => {});
