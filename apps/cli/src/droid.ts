// `vmbridge droid`: Factory's Droid on a VM, shown in this terminal, with this machine's settings.
import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { portableDroidSettings } from "@vmbridge/contracts";
import { draftKeys } from "./claude.ts";
import type { TerminalAgent } from "./launch.ts";
import type { TerminalApp } from "./terminal-app.ts";
import { inTerminal } from "./vm-agent.ts";

/** Droid's settings from this machine, which may have comments in them. Its folder has secrets too, so nothing else there is read. */
function settings() {
  try {
    return portableDroidSettings(Bun.JSONC.parse(readFileSync(join(process.env.FACTORY_HOME_OVERRIDE || homedir(), ".factory", "settings.json"), "utf8")));
  } catch {
    // Not there, or not one Droid could read either.
    return {};
  }
}

export const droidApp: TerminalApp = {
  label: "Droid",
  // It draws on the usual screen.
  startModes: () => "\x1b[?1004h\x1b[?2004h\x1b[?2031h\x1b[?25l",
  readsKeys: "\x1b[?2004h",
  // It first asks the terminal what it can do, for a second. It reads keys from that time all at once, where an Enter could
  // count as part of the text.
  takesEnter: "\x1b[?2031h",
  // As one paste, which opens no list of files or commands that would take the Enter.
  draftKeys: (draft) => (draft.send ? [`\x1b[200~${draft.text}\x1b[201~`, "\r", draft.rest].filter(Boolean) : draftKeys(draft)),
  quitLetters: ["c"],
  // It says itself when it ends.
  quits: () => false,
  advice: "To resume this session, run:",
  // How it draws its input is not known here, so typed text shows once Droid drew it.
  box: () => null,
  empties: () => false,
  pasted: /^\x1b\[200~([ -~]{1,200})\x1b\[201~$/,
};

export const droid: TerminalAgent = { kind: "droid", ...inTerminal(droidApp), settings };
