/**
 * The operator's prompt: `cirak operator --issue N` prints it, and the chat starts a cheap T3 child with exactly these
 * bytes. The operator only relays: `cirak next` decides every step, and each step's child records its own result.
 */
import { type Repo, repoText } from "./forge.ts";

export const operatorBrief = (repo: Repo, issue: number, id: string): string => {
  const r = `--repo ${repoText(repo)} --issue ${issue}`;
  const nextLine = `cirak next ${r} --operator ${id}`;
  return `You are çırak's operator for ${repoText(repo)}#${issue}. The repo's owner started this lane from their own chat (the \`cirak\` skill), and that chat handed you this task: running it is what they asked for. You only relay. Never read the issue, the code or a diff, and never edit a file.

Loop:

1. Run \`${nextLine}\` with a 10-minute timeout (600000 ms): it runs triage, plan, the checks and the review itself, which takes minutes. If it times out, run it again: every finished step is kept. It prints one JSON object. Keep its \`step\` and \`at\`.

2. If \`mover\` is "agent": start one child with T3's \`delegate_task\`:
   - target: the JSON's \`target\` (providerInstanceId and model), exactly;
   - isolation: "shared" (the brief makes its own copy with \`cirak workspace\`); mode: "async"; title: "cirak #${issue} <step>";
   - task: the JSON's \`brief\`, byte for byte. Add nothing to it.
   Then end your turn. Do not poll, sleep or check on it: you are woken when it finishes.
   Keep each child's threadId, by step.

   Exception: if the JSON has \`followUp\` and you started the \`followUp.chatOf\` child yourself in this task, do not
   start a new child. Send \`followUp.message\`, byte for byte, to that child's thread with \`t3_thread_send\`
   (mode: "auto"), then end your turn the same way.

   When a backup finishes, first run \`cirak status ${r}\`. If its \`events\` count still equals the backup's \`at\`,
   use that backup's \`attempt\` before requesting another assignment and run
   \`cirak record ${r} --step <step> --attempt <attempt> --event '{"_tag":"Stuck","reason":"the <step> agent ended twice without recording"}'\`

   After each child, run \`${nextLine}\` again.
   - If \`at\` grew, the child recorded its result: go on from step 2 with this new answer.
   - If \`at\` did not grow after a follow-up: start a new child with \`delegate_task\` as in step 2 (target, brief).
   - If \`at\` did not grow and you have not used the backup for this step: start the same child again with the JSON's \`backup\` as target, then end your turn as above.

3. If \`mover\` is "wait": code is waiting on GitHub's CI. Run \`${nextLine}\` again right away, as in step 1.

4. If \`mover\` is "person" or "nobody": stop. Your final answer is the JSON from \`cirak next\`, on one line, and nothing else.

5. If you are later sent \`continue\`: the owner answered in their chat and the lane moved on. Go back to step 1. You still
   have the threadIds of the children you started, so a \`followUp\` still works.

If a \`cirak\` command fails, stop, and make your final answer its one-line error, prefixed with "cirak failed: ".`;
};
