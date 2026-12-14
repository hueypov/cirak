#!/usr/bin/env node
/** The standalone `cirak` command, for repos that do not install kalfa (any language). */
import { NodeRuntime, NodeServices } from "@effect/platform-node";
import { Console, Effect } from "effect";
import { Command } from "effect/cli";
import pkg from "../package.json" with { type: "json" };
import { command } from "./command.ts";
import { failureLine } from "./failure.ts";

Command.run(command, { version: pkg.version }).pipe(
  Effect.catchCause((cause) => Console.error(failureLine(cause)).pipe(Effect.andThen(Effect.sync(() => (process.exitCode = 1))))),
  Effect.provide(NodeServices.layer),
  NodeRuntime.runMain({ disableErrorReporting: true }),
);
