#!/usr/bin/env node
/** The standalone `cirak` command, for repos that do not install kalfa (any language). */
import { NodeRuntime, NodeServices } from "@effect/platform-node";
import { Effect } from "effect";
import { Command } from "effect/cli";
import pkg from "../package.json" with { type: "json" };
import { command } from "./command.ts";

Command.run(command, { version: pkg.version }).pipe(Effect.provide(NodeServices.layer), NodeRuntime.runMain);
