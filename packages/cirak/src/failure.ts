import { Cause } from "effect";

/**
 * The one line `cirak` prints when a command fails. A tagged error with a message is one a person or an agent can act
 * on, so its message is enough. Any other failure, and a tagged error whose message is empty (some library errors
 * carry none), gets the whole cause, so the line is never blank. Pure.
 */
export const failureLine = (cause: Cause.Cause<unknown>): string => {
  const failure = cause.reasons.find(Cause.isFailReason);
  const said = failure ? failure.error : undefined;
  return said instanceof Error && "_tag" in said && said.message.trim() !== ""
    ? `cirak: ${said.message}`
    : `cirak: ${Cause.pretty(cause)}`;
};
