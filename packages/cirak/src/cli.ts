/** `./cli`: the `cirak` subcommand `kalfa` finds through this package's `kalfa.cli` field. */
import * as Subcommand from "@kalfa/cli/Subcommand";
import { Layer } from "effect";
import { command } from "./command.ts";

export const subcommand = Subcommand.make(command, { layer: Layer.empty, diagnostics: [] });
