// This machine's clipboard. A program on a VM can only ask the terminal to copy (OSC 52), which many terminals ignore.

/** The command that takes the text to copy, or null when there is none, or when `vb` runs on a machine the user is not at. */
function copyCommand() {
  const { SSH_CONNECTION, WAYLAND_DISPLAY, DISPLAY } = process.env;
  if (SSH_CONNECTION) return null;
  if (Bun.which("pbcopy")) return ["pbcopy"];
  if (WAYLAND_DISPLAY && Bun.which("wl-copy")) return ["wl-copy"];
  if (DISPLAY && Bun.which("xclip")) return ["xclip", "-selection", "clipboard"];
  return null;
}

/**
 * Copies what an OSC 52 sequence carries, `c;` and base64. Its other form asks what the clipboard holds, which no VM
 * gets from here. Without a command for it, `write` asks the terminal, which is on the user's machine also over SSH.
 */
export function copyFromSequence(data: string, write: (text: string) => void) {
  const text = /^[a-z0-9]*;([A-Za-z0-9+/]+=*)$/.exec(data)?.[1];
  if (!text) return;
  const command = copyCommand();
  if (!command) return write(`\x1b]52;c;${text}\x07`);
  // pbcopy takes the text for another encoding where the locale does not say UTF-8.
  Bun.spawn(command, { stdin: Buffer.from(text, "base64"), stdout: "ignore", stderr: "ignore", env: { ...process.env, LC_ALL: "en_US.UTF-8" } }).unref();
}
