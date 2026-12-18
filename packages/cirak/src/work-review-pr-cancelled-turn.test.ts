import { it } from "vitest";

// Owner decision (2026-12-18, review round 2): move posts the PR comment, then the issue line, with no comment queue.
// With the queue removed there is no turn to cancel, so this finding gets no test.
it.skip("p5: dropped by the owner's decision to remove the comment queue", () => {});
