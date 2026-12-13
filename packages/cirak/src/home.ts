// Where çırak keeps its files on this machine. Node built-ins only: the
// builder guard (./guard-hook.ts) loads this once per tool call.
import { homedir } from "node:os";
import { join } from "node:path";

/** `~/.cirak`, or `CIRAK_HOME`. */
export const home = () => process.env.CIRAK_HOME ?? join(homedir(), ".cirak");

/** Where the agents' copies live, one folder each. */
export const workRoot = () => join(home(), "work");
