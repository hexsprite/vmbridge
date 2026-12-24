/**
 * A program that changes a JSON file agents on the VM write too. `change` gets the file's content as `state` and the
 * program's other arguments as `args`, and calls `save` once it changed anything. This takes the lock those agents take,
 * a folder beside the file that counts as left behind after ten seconds, and keeps all else that is there.
 */
export const editJson = (change: string) => `const fs = require("fs");
const [path, ...args] = process.argv.slice(1);
const lock = path + ".lock";
const pause = () => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 20);
const json = (path) => {
  try {
    return JSON.parse(fs.readFileSync(path, "utf8"));
  } catch (error) {
    if (error.code !== "ENOENT") throw error;
    return {};
  }
};
const replace = (path, value) => {
  fs.mkdirSync(require("path").dirname(path), { recursive: true });
  const temp = path + ".vmbridge-" + require("crypto").randomUUID();
  fs.writeFileSync(temp, JSON.stringify(value, null, 2), { mode: 0o600 });
  fs.renameSync(temp, path);
};
// The settings that differ from those last sent.
const changedSince = (before, now) =>
  [...new Set([...Object.keys(now), ...Object.keys(before)])].filter((key) => JSON.stringify(now[key]) !== JSON.stringify(before[key]));
const change = (state, save) => {
${change}
};
fs.mkdirSync(require("path").dirname(path), { recursive: true });
for (const started = Date.now(); ; pause()) {
  try {
    fs.mkdirSync(lock);
    break;
  } catch (error) {
    if (error.code !== "EEXIST" || Date.now() - started > 20_000) throw error;
  }
  try {
    if (Date.now() - fs.statSync(lock).mtimeMs > 10_000) fs.rmdirSync(lock);
  } catch {}
}
try {
  const state = json(path);
  change(state, () => replace(path, state));
} finally {
  fs.rmdirSync(lock);
}`;
