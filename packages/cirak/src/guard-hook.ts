// The builder guard (./guard.ts) as a Claude Code PreToolUse command hook,
// set once in the user's own settings, so it runs before every tool call of
// every Claude session on this machine:
//
//   node <this file>     {"session_id": "…", "tool_name": "Read", "tool_input": {…}} on stdin
//
// A session `cirak workspace` never marked is let through at once. A marked
// one gets nothing for a call it may make, and a PreToolUse deny with the
// reason for one it may not, which the model reads (tea's check-hook.ts).
//
// Exit 2 is the CLI's "block this call"; any other failure of a hook lets the
// call through. So once the session is known to be guarded, every way this
// script can fail ends in exit 2: it fails closed there, and only there.
import { guardedCopy, refusal, temps } from "./guard.ts";

let guarded = false;

const refuse = (why: string): never => {
  process.stderr.write(`${why}\n`);
  process.exit(2);
};

process.on("uncaughtException", () => (guarded ? refuse("The call could not be checked, so it is refused.") : process.exit(0)));

const chunks: Buffer[] = [];
for await (const chunk of process.stdin) chunks.push(chunk as Buffer);

const parsed: unknown = JSON.parse(Buffer.concat(chunks).toString("utf8"));
const call: { session_id?: unknown; tool_name?: unknown; tool_input?: unknown } =
  typeof parsed === "object" && parsed !== null ? parsed : {};

const copy = typeof call.session_id === "string" ? guardedCopy(call.session_id) : null;

if (copy !== null) {
  guarded = true;
  const tool = typeof call.tool_name === "string" ? call.tool_name : "unknown";
  const input = typeof call.tool_input === "object" && call.tool_input !== null ? (call.tool_input as Record<string, unknown>) : {};
  const why = refusal(copy, temps(), tool, input);
  if (why !== null)
    process.stdout.write(
      JSON.stringify({
        hookSpecificOutput: { hookEventName: "PreToolUse", permissionDecision: "deny", permissionDecisionReason: why },
      }),
    );
}
