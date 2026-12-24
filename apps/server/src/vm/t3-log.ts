import type { Box } from "../providers/index.ts";
import { check, root } from "./runtime.ts";

/**
 * Where the sandbox SDK keeps what T3 printed since it last started, up to 10 MB: one record a line, after a letter for
 * its stream. The SDK's own reader only pages from the start, 64 KB a request.
 */
export const logPath = "/tmp/.sandbox-sdk/procs/t3/out.log";
const shownLines = 200;
/** A long line takes several records. */
const readRecords = 400;

/** The text of a log's records. A lowercase letter marks a piece of a line that goes on in the next record. */
export function logText(records: string) {
  let text = "";
  for (const record of records.split("\n")) if (/^[OE]/i.test(record)) text += record.slice(1) + (/^[OE]/.test(record) ? "\n" : "");
  return text;
}

const hidden = "[hidden]";
/** Shorter values are settings, such as "true" or "debug", which hiding would only blot out of every line. */
const secretMinLength = 6;

/** What secrets look like, for those nobody here knows: T3 prints a pairing link, and agents print what they were given. */
const secretShapes: [RegExp, string][] = [
  [/-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?(?:-----END [A-Z ]*PRIVATE KEY-----|$)/g, hidden],
  [/(:\/\/)[^\s/@]+@/g, `$1${hidden}@`],
  [/\b(Bearer|Basic)\s+[\w.~+/=-]{6,}/gi, `$1 ${hidden}`],
  [/\beyJ[\w-]{8,}(?:\.[\w-]+)*/g, hidden],
  [/\b(?:gh[a-z]_|github_pat_|glpat-|npm_|xox[a-z]-|sk[-_]|rt[-_]|AKIA)[\w-]{8,}/g, hidden],
  // `#token=...` in a link, `"apiKey": "..."` in JSON, `DB_PASSWORD=...` in a shell.
  [/((?:token|secret|passw(?:or)?d|passphrase|api[-_]?key|access[-_]?key|private[-_]?key|credential|cookie|authorization|ticket|pairing[-_ ]?code)[\w-]*["']?\s*[=:]\s*["']?)(?!\[hidden\]|Bearer|Basic)[^\s"'&,;]+/gi, `$1${hidden}`],
];

/** `text` without `secrets`, in any of the ways they are usually printed, nor anything else that looks like one. */
export function withoutSecrets(text: string, secrets: Iterable<string>) {
  const values = new Set<string>();
  for (const secret of secrets) {
    // A value of several lines, such as a key file, is printed over several too.
    for (const line of [secret, ...secret.split("\n")]) {
      for (const form of [line.trim(), encodeURIComponent(line.trim()), JSON.stringify(line.trim()).slice(1, -1)]) if (form.length >= secretMinLength) values.add(form);
    }
  }
  // Longest first, so one that contains another goes whole.
  for (const value of [...values].sort((a, b) => b.length - a.length)) text = text.replaceAll(value, hidden);
  for (const [shape, replacement] of secretShapes) text = text.replace(shape, replacement);
  return text;
}

/** The last lines T3 printed on a VM. They come through a file, not as a command's output, which a provider may keep. */
export async function readT3Log(box: Box, secrets: Iterable<string>) {
  const path = `${root}/t3-log-${crypto.randomUUID()}`;
  try {
    await check(box, `umask 077 && { tail -n ${readRecords} ${logPath} 2>/dev/null || true; } > ${path}`, "Reading T3's log", 30_000);
    // Colours, and anything else a terminal would act on.
    const text = logText(await box.files.read(path)).replace(/\x1b\[[0-9;?]*[ -/]*[@-~]|[\x00-\x08\x0b-\x1f\x7f]/g, "");
    // Hidden before the first lines are cut off, so no secret is left by its beginning.
    return withoutSecrets(text, secrets).trimEnd().split("\n").slice(-shownLines).join("\n");
  } finally {
    await box.run(`rm -f ${path}`).catch(() => {});
  }
}
