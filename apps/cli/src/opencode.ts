// `vmbridge opencode`: OpenCode's own terminal app, on the OpenCode server VM Bridge runs on a VM.
import type { TerminalAgent } from "./launch.ts";
import { sidebarConfig } from "./opencode-sidebar.ts";

/** OpenCode 2's terminal app, which speaks to the OpenCode servers VM Bridge runs. */
function checkOpenCode() {
  const found = Bun.which("opencode");
  const version = found ? Bun.spawnSync([found, "--version"], { stderr: "pipe" }).stdout.toString().trim() : "";
  if (!/^opencode v2\./.test(version)) {
    throw new Error(`${found ? `This is ${version || "an unknown OpenCode"}, and VM Bridge needs OpenCode 2` : "OpenCode is not installed"}. Install it with \`npm install -g @opencode/cli\`, then run this again.`);
  }
  return found!;
}

export const openCode: TerminalAgent = {
  kind: "opencode",
  label: "OpenCode",
  prompt: "none",
  check: () => void checkOpenCode(),
  async run({ ready, session, root, view }) {
    view.close();
    // OpenCode runs here, in this repository's folder. The VM has no such folder, so OpenCode works in the worktree.
    const args = [checkOpenCode(), "--server", new URL(ready.path, session.url).toString()];
    if (ready.sessionId) args.push("--session", ready.sessionId);
    const child = Bun.spawn(args, {
      cwd: root,
      env: {
        ...process.env,
        OPENCODE_PASSWORD: ready.password,
        OPENCODE_CLI_CONFIG_CONTENT: sidebarConfig({
          repository: ready.project,
          repositoryUrl: ready.repositoryUrl ?? null,
          vm: ready.provider ? `${ready.vm} (${ready.provider})` : ready.vm,
          status: new URL(`${ready.path}/vmbridge/status`, session.url).toString(),
        }),
      },
      stdio: ["inherit", "inherit", "inherit"],
    });
    return await child.exited;
  },
};
