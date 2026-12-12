#!/usr/bin/env node
/** The standalone `cirak` command, for repos that do not install kalfa (any language). */
import { NodeRuntime, NodeServices } from "@effect/platform-node";
import { Cause, Console, Effect } from "effect";
import { Command } from "effect/cli";
import pkg from "../package.json" with { type: "json" };
import { command } from "./command.ts";

/** One plain line for a failure a person or an agent can act on; a stack only for a real bug. */
const report = (cause: Cause.Cause<unknown>) => {
  const failure = cause.reasons.find(Cause.isFailReason);
  const said = failure ? failure.error : undefined;
  return said instanceof Error && "_tag" in said
    ? Console.error(`cirak: ${said.message}`)
    : Console.error(`cirak: ${Cause.pretty(cause)}`);
};

Command.run(command, { version: pkg.version }).pipe(
  Effect.catchCause((cause) => report(cause).pipe(Effect.andThen(Effect.sync(() => (process.exitCode = 1))))),
  Effect.provide(NodeServices.layer),
  NodeRuntime.runMain({ disableErrorReporting: true }),
);
