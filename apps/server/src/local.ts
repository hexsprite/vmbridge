// What the command line needs to know of VM Bridge on this machine. Apart from the server, whose code takes ten times as
// long to load as a command such as `vb claude` takes to show something.
import { homedir } from "node:os";
import { join } from "node:path";
import { version } from "../../../package.json" with { type: "json" };

export { version };
export { childEnv } from "./bun/env.ts";
export const defaultPort = 3774;
export const dataDir = () => process.env.VMBRIDGE_HOME || join(homedir(), ".vmbridge");
export const databasePath = (dir = dataDir()) => join(dir, "main.db");
/** Running as the compiled release binary, not with Bun from source. Only the binary can update itself. */
export const compiled = Bun.main.startsWith("/$bunfs/") || Bun.main.startsWith("B:/~BUN/");
