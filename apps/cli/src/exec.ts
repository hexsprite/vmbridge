// `vmbridge exec`: runs a command on a VM as if it ran here. Its output and exit code are the command's own.
import { constants } from "node:os";
import type { ExecEvent } from "@vmbridge/contracts";
import { jsonLines } from "./json-lines.ts";
import { git, repository } from "./launch.ts";
import { ask } from "./sign-in.ts";
import { progress } from "./vms.ts";

/** The exit code when VM Bridge could not run the command, as `timeout`, `env` and `docker run` have it for themselves. */
export const failedExit = 125;

export async function exec(command: string[], { vm, rm }: { vm?: string; rm?: boolean }) {
  if (!command.length) throw new Error("Put the command after --, as in: vb exec -- bun test");
  if (vm !== undefined && rm) throw new Error("--rm makes a VM of its own, so leave out --vm.");
  const inRepository = vm === undefined && (await git(["rev-parse", "--show-toplevel"])) !== null;
  if (vm === undefined && !rm && !inRepository) throw new Error("Run this inside a git repository, or name a VM with --vm.");
  const { remote, branch } = inRepository ? await repository() : {};

  // Leaving is what stops the command: VM Bridge ends it once this connection closes.
  for (const signal of ["SIGINT", "SIGTERM", "SIGHUP"] as const) process.once(signal, () => process.exit(128 + constants.signals[signal]));
  // As a pipe into `head` does once it has enough.
  process.stdout.once("error", () => process.exit(128 + constants.signals.SIGPIPE));

  const { response } = await ask("/api/vmbridge/exec", { method: "POST", body: JSON.stringify({ command, vm, rm, remote, branch }) });
  const shown = progress();
  try {
    for await (const event of jsonLines<ExecEvent>(response)) {
      if ("step" in event) shown.step(event.step);
      else if ("detail" in event) shown.detail(event.detail);
      else {
        shown.clear();
        if ("stdout" in event) process.stdout.write(event.stdout);
        else if ("stderr" in event) process.stderr.write(event.stderr);
        else if ("notice" in event) process.stderr.write(`${event.notice}\n`);
        else if ("error" in event) throw new Error(event.error);
        else {
          process.exitCode = event.exit;
          return;
        }
      }
    }
  } finally {
    shown.clear();
  }
  throw new Error("VM Bridge stopped answering before the command finished.");
}
