import { Database } from "bun:sqlite";
import { afterEach, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openDatabase } from "../src/bun/sqlite.ts";
import { migrate, migrations } from "../src/db.ts";
import { SavedThreadSearch } from "../src/gateway/search.ts";
import type { Projection } from "../src/gateway/types.ts";
import { databasePath, start } from "../src/index.ts";
import { Store } from "../src/store.ts";
import { testEncryption } from "./key.ts";

const temps: string[] = [];
afterEach(() => {
  for (const dir of temps.splice(0)) rmSync(dir, { recursive: true, force: true });
});

const step = migrations.findIndex((sql) => sql.includes("unsealed_projections"));

/** A thread whose one message is `text`, padded over several stored parts when `long`. */
const thread = (text: string, long = false): Projection => ({
  visibleTurnItems: [{ visibility: "local", item: { type: "user_message", messageId: "m", text } }],
  messages: [{ id: "m", text, createdAt: "2026-12-01T00:00:00.000Z" }],
  ...(long ? { filler: "é".repeat(1_300_000) } : {}),
});

/** Saves threads the way versions before this one did, in a database that then gets the change. */
function withOldThreads(path: string, threads: Record<string, Projection>) {
  const db = openDatabase(path);
  db.exec("DROP TABLE unsealed_projections");
  db.run("DELETE FROM migrations WHERE version > ?", step);
  db.run("INSERT INTO vms (id, provider, name, size, state, created_at) VALUES ('vm', 'e2b', 'vm', '2x2', 'sleeping', 0)");
  for (const [id, data] of Object.entries(threads)) {
    const text = JSON.stringify(data);
    db.run("INSERT INTO projections (thread_id, vm_id, updated_at, data) VALUES (?, 'vm', '1', ?)", id, text.slice(0, 600_000));
    for (let seq = 1; seq * 600_000 < text.length; seq++) {
      db.run("INSERT INTO projection_parts (thread_id, seq, data) VALUES (?, ?, ?)", id, seq, text.slice(seq * 600_000, (seq + 1) * 600_000));
    }
  }
  return db;
}

const stored = (db: Pick<ReturnType<typeof openDatabase>, "all">) =>
  db.all<{ data: string }>("SELECT data FROM projections UNION ALL SELECT data FROM projection_parts").map((row) => row.data);

test("threads saved before stay readable and searchable while they are encrypted, a few at a time", async () => {
  const threads = { a: thread("the zebra password", true), b: thread("a second zebra"), c: thread("nothing here") };
  const db = withOldThreads(":memory:", threads);
  migrate(db);
  const store = new Store(db, testEncryption);
  const search = async () => {
    const saved = Object.keys(threads).map((threadId) => ({ threadId, projectId: "p", vmId: "vm", version: "1" }));
    const hits = await new SavedThreadSearch((threadId, vmId) => store.projection(threadId, vmId)).search("zebra", 10, saved, new AbortController().signal);
    return hits.map((hit) => hit.threadId).sort();
  };

  const left = () => db.one<{ left: number }>("SELECT COUNT(*) AS left FROM unsealed_projections")!.left;
  for (const expected of [3, 2, 1, 0]) {
    expect(left()).toBe(expected);
    expect(await search()).toEqual(["a", "b"]);
    for (const [id, data] of Object.entries(threads)) expect(store.projection<Projection>(id, "vm")).toEqual(data);
    store.sealProjections(1);
  }
  expect(store.hasUnsealedProjections()).toBe(false);
  for (const data of stored(db)) {
    expect(data).toStartWith("v1:");
    // Durable Objects take values of at most 2 MB.
    expect(data.length).toBeLessThan(2_000_000);
  }
});

test("a thread saved again before its turn is encrypted by that", () => {
  const db = withOldThreads(":memory:", { a: thread("old") });
  migrate(db);
  const store = new Store(db, testEncryption);
  store.saveProjection("a", "vm", "2", null, thread("new"));
  expect(store.hasUnsealedProjections()).toBe(false);
  expect(stored(db)[0]).toStartWith("v1:");
  expect(store.projection<Projection>("a", "vm")).toEqual(thread("new"));
});

test("a thread put in the database unencrypted, or moved from another one, is not shown", () => {
  const db = openDatabase(":memory:");
  const store = new Store(db, testEncryption);
  store.insertVm({ id: "vm", provider: "e2b", name: "vm", size: "2x2", state: "sleeping", createdAt: 0 });
  store.saveProjection("a", "vm", null, null, thread("mine"));
  db.run("INSERT INTO projections (thread_id, vm_id, data) VALUES ('planted', 'vm', ?)", JSON.stringify(thread("planted")));
  db.run("INSERT INTO projections (thread_id, vm_id, data) SELECT 'moved', 'vm', data FROM projections WHERE thread_id = 'a'");
  expect(store.projection("planted", "vm")).toBeNull();
  expect(store.projection("moved", "vm")).toBeNull();
  expect(store.projection<Projection>("a", "vm")).toEqual(thread("mine"));
});

test("a running VM Bridge encrypts what was saved before, and the next start clears the old text from the file", async () => {
  const dir = mkdtempSync(join(tmpdir(), "vmbridge-sealed-"));
  temps.push(dir);
  const words = Object.fromEntries(Array.from({ length: 30 }, (_, index) => [`t${index}`, thread(`zebra-in-plain-text ${"x".repeat(9_000)}`)]));
  withOldThreads(databasePath(dir), words).close();
  const file = async () => Buffer.from(await Bun.file(databasePath(dir)).bytes()).includes("zebra-in-plain-text");
  expect(await file()).toBe(true);

  const bridge = await start({ dir, host: "127.0.0.1", port: 0 });
  const watch = new Database(databasePath(dir), { readonly: true });
  while (watch.query("SELECT 1 FROM unsealed_projections LIMIT 1").get()) await Bun.sleep(50);
  watch.close();
  await bridge.stop();
  await (await start({ dir, host: "127.0.0.1", port: 0 })).stop();
  expect(await file()).toBe(false);
}, 30_000);
