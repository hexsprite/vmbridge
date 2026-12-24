// What the agents have in common whose own app runs in a terminal on a VM: Claude Code, Pi, Grok Build and Droid.
import type { TerminalAgent } from "./launch.ts";
import { Connection } from "./rpc-connection.ts";
import type { TerminalApp } from "./terminal-app.ts";

const terminalClient = () => import("./vm-terminal.ts");

export function inTerminal(app: TerminalApp): Pick<TerminalAgent, "label" | "prompt" | "check" | "begin" | "run"> {
  let connection: Connection | undefined;
  return {
    label: app.label,
    prompt: "draft",
    check() {
      if (!process.stdin.isTTY || !process.stdout.isTTY) throw new Error(`${app.label} needs a terminal. Run this in one.`);
      // Loaded while the VM gets ready.
      void terminalClient();
    },
    // Every VM's terminals are at this address. Opening it takes a few round trips, which would add up after the launch.
    begin(session) {
      connection = new Connection(new URL("/ws", session.url), session.token);
    },
    async run({ ready, session, view }) {
      const { showVmTerminal } = await terminalClient();
      if (!ready.terminal) throw new Error(`This VM Bridge is too old for ${app.label} in a terminal. Update it with \`vb update\`.`);
      return showVmTerminal({
        url: new URL(ready.path, session.url),
        token: session.token,
        connection,
        terminal: ready.terminal,
        vm: ready.vm,
        app,
        ahead: { take: () => app.draftKeys(view.close()), cancelled: view.cancelled },
      });
    },
  };
}
