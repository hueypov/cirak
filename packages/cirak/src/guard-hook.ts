// The builder guard (./guard.ts) as a PreToolUse command hook, set once in
// the user's own settings of each agent (Claude Code's ~/.claude/settings.json,
// Codex's ~/.codex/config.toml), so it runs before every tool call of every
// session on this machine. Both send the call alike:
//
//   node <this file>     {"session_id": "…", "cwd": "…", "tool_name": "Read", "tool_input": {…}} on stdin
//
// A session `cirak workspace` never marked is let through at once. A marked
// one gets nothing for a call it may make, and a PreToolUse deny with the
// reason for one it may not, which the model reads (tea's check-hook.ts).
// Once a newer copy was made for its step, a marked one may make no call.
//
// Exit 2 is the CLI's "block this call"; any other failure of a hook lets the
// call through. So once the session is known to be guarded, every way this
// script can fail ends in exit 2: it fails closed there, and only there.
import { guardedCopy, handedOn, newerCopy, refusal, temps } from "./guard.ts";

let guarded = false;

const refuse = (why: string): never => {
  process.stderr.write(`${why}\n`);
  process.exit(2);
};

process.on("uncaughtException", () => (guarded ? refuse("The call could not be checked, so it is refused.") : process.exit(0)));

const chunks: Buffer[] = [];
for await (const chunk of process.stdin) chunks.push(chunk as Buffer);

const parsed: unknown = JSON.parse(Buffer.concat(chunks).toString("utf8"));
const call: { session_id?: unknown; cwd?: unknown; tool_name?: unknown; tool_input?: unknown } =
  typeof parsed === "object" && parsed !== null ? parsed : {};

const copy = typeof call.session_id === "string" ? guardedCopy(call.session_id) : null;

if (copy !== null) {
  guarded = true;
  const tool = typeof call.tool_name === "string" ? call.tool_name : "unknown";
  const input = typeof call.tool_input === "object" && call.tool_input !== null ? (call.tool_input as Record<string, unknown>) : {};
  const cwd = typeof call.cwd === "string" && call.cwd !== "" ? call.cwd : copy;
  const newer = newerCopy(copy);
  const why = newer !== null ? handedOn(newer) : refusal(copy, cwd, temps(), tool, input);
  if (why !== null)
    process.stdout.write(
      JSON.stringify({
        hookSpecificOutput: { hookEventName: "PreToolUse", permissionDecision: "deny", permissionDecisionReason: why },
      }),
    );
}
