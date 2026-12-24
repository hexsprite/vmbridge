// Stands in for the background service in undo.test.ts. The file named by PROGRAM says which version it is and what
// that version does: "old" works, and each other one is an update to 9.9.9 that changes the database first.
import { Database } from "bun:sqlite";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { copyPath, databasePath, openDatabase, Settings } from "@vmbridge/server";
import { copyDatabase } from "../../server/src/bun/backups.ts";
import { pidFile } from "../src/process.ts";
import { saveStartError } from "../src/undo.ts";

const program = readFileSync(process.env.PROGRAM!, "utf8");
process.on("SIGUSR2", () => process.exit(0));

function serve(version: string, schema: number) {
  const db = openDatabase(databasePath());
  new Settings(db).set("served", { version, schema, until: null });
  db.close();
}

function listen() {
  Bun.serve({ hostname: "127.0.0.1", port: Number(process.argv.at(-1)), fetch: () => new Response(program) });
  writeFileSync(pidFile(), String(process.pid));
}

if (program === "old") {
  serve("old", 1);
  listen();
} else {
  const db = new Database(databasePath());
  const copy = copyPath(databasePath(), "9.9.9");
  mkdirSync(dirname(copy), { recursive: true });
  if (!db.query("SELECT 1 FROM migrations WHERE version = 999").get()) {
    copyDatabase(db, copy);
    db.run("INSERT INTO migrations (version, applied_at) VALUES (999, 0)");
  }
  db.close();
  if (program === "works") {
    serve("9.9.9", 999);
    listen();
  } else if (program === "hangs") {
    setInterval(() => {}, 1_000);
  } else {
    if (program === "serves, then fails") serve("9.9.9", 999);
    saveStartError(new Error("The new part is broken"));
    process.exit(1);
  }
}
