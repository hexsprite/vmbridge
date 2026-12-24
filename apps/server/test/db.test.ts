import { Database } from "bun:sqlite";
import { expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { providerIds } from "@vmbridge/contracts";
import { BunSql, compactDatabase, compactEveryMs, openDatabase } from "../src/bun/sqlite.ts";
import { Clients } from "../src/auth/clients.ts";
import { migrate, migrations } from "../src/db.ts";
import { analyticsReport } from "../src/analytics.ts";
import { defaultIdleMinutes } from "../src/providers/index.ts";
import { Secrets, Settings } from "../src/settings.ts";
import { Store } from "../src/store.ts";
import { Traffic } from "../src/traffic.ts";
import { Usage } from "../src/usage.ts";
import { testEncryption } from "./key.ts";

/** A database as the version before the migration with `text` in it left it. `migrate` brings it up to date. */
function openBefore(text: string) {
  const db = new BunSql(new Database(":memory:"));
  db.exec("PRAGMA foreign_keys = ON");
  const done = migrations.slice(0, migrations.findIndex((sql) => sql.includes(text)));
  db.exec("CREATE TABLE migrations (version INTEGER PRIMARY KEY, applied_at INTEGER NOT NULL)");
  done.forEach((sql, index) => {
    db.exec(sql);
    db.run("INSERT INTO migrations (version, applied_at) VALUES (?, 0)", index + 1);
  });
  return db;
}

/** A VM as every version so far has it. The store writes columns an older database does not have yet. */
function insertVm(db: BunSql, vm: { id: string; provider: string; name: string; size: string; state: string }) {
  db.run("INSERT INTO vms (id, provider, name, size, state, created_at) VALUES (?, ?, ?, ?, ?, 0)", vm.id, vm.provider, vm.name, vm.size, vm.state);
}

/** An event as every version so far has it. */
function insertEvent(db: BunSql, vm: { id: string; provider: string; size: string }, kind: string, durationMs: number | null = null, at = 0) {
  db.run("INSERT INTO vm_events (at, vm_id, provider, size, kind, duration_ms) VALUES (?, ?, ?, ?, ?, ?)", at, vm.id, vm.provider, vm.size, kind, durationMs);
}

// placement.test.ts covers a database from before some migrations, which then run.
test("migrations an older version applied by PRAGMA user_version are recorded, not run again", () => {
  const dir = mkdtempSync(join(tmpdir(), "vmbridge-db-"));
  try {
    const path = join(dir, "main.db");
    const old = openDatabase(path);
    old.exec(`DROP TABLE migrations; PRAGMA user_version = ${migrations.length};`);
    old.run("INSERT INTO settings (key, value) VALUES ('kept', '1')");
    old.close();

    // Running any migration again would throw on its CREATE TABLE.
    const db = openDatabase(path);
    const versions = db.all<{ version: number }>("SELECT version FROM migrations ORDER BY version").map((row) => row.version);
    expect(versions).toEqual(migrations.map((_, index) => index + 1));
    expect(db.one("SELECT value FROM settings WHERE key = 'kept'")).toEqual({ value: "1" });
    db.close();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("a database from a build that had only the worktree columns after migration 30 gets every migration since", () => {
  const db = new BunSql(new Database(":memory:"));
  db.exec("PRAGMA foreign_keys = ON; CREATE TABLE migrations (version INTEGER PRIMARY KEY, applied_at INTEGER NOT NULL)");
  // Written out, not read from the list: this is what those databases have, whatever order the list is in.
  const applied = [
    ...migrations.slice(0, 30),
    "ALTER TABLE opencode_worktrees ADD COLUMN agent TEXT NOT NULL DEFAULT 'opencode';",
    "ALTER TABLE opencode_worktrees ADD COLUMN unused INTEGER NOT NULL DEFAULT 0;",
  ];
  applied.forEach((sql, index) => {
    db.exec(sql);
    db.run("INSERT INTO migrations (version, applied_at) VALUES (?, 0)", index + 1);
  });

  migrate(db);
  const fresh = new BunSql(new Database(":memory:"));
  migrate(fresh);
  const columns = (of: BunSql) => of.all("SELECT m.name AS tbl, c.name, c.type, c.\"notnull\", c.dflt_value FROM sqlite_master m, pragma_table_info(m.name) c WHERE m.type = 'table' ORDER BY 1, 2");
  expect(columns(db)).toEqual(columns(fresh));
});

test("the database file gives back the space deleted rows left, at most every 3 days and only when there is enough", () => {
  const dir = mkdtempSync(join(tmpdir(), "vmbridge-db-"));
  try {
    const db = openDatabase(join(dir, "main.db"));
    const settings = new Settings(db);
    db.exec("CREATE TABLE filler (data BLOB NOT NULL)");
    const insert = (rows: number) => db.transaction(() => {
      for (let row = 0; row < rows; row++) db.run("INSERT INTO filler (data) VALUES (?)", new Uint8Array(64 * 1024));
    });
    insert(80);
    db.run("DELETE FROM filler");
    const start = Date.now();
    const sizes = compactDatabase(db, settings, start);
    expect(sizes!.before).toBeGreaterThan(5 * 1024 * 1024);
    expect(sizes!.after).toBeLessThan(sizes!.before / 4);

    // Not again within 3 days, however much is free.
    insert(80);
    db.run("DELETE FROM filler");
    expect(compactDatabase(db, settings, start + compactEveryMs - 1)).toBeUndefined();
    expect(compactDatabase(db, settings, start + compactEveryMs)).toBeDefined();
    // Due, but too little free to be worth rewriting the file.
    insert(80);
    db.run("DELETE FROM filler WHERE rowid = (SELECT MIN(rowid) FROM filler)");
    expect(compactDatabase(db, settings, start + 2 * compactEveryMs)).toBeUndefined();
    db.close();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("only copies of what VMs report skip the wait for the disk, so a power cut cannot lose a VM, a message or a secret", () => {
  const dir = mkdtempSync(join(tmpdir(), "vmbridge-db-"));
  try {
    const db = openDatabase(join(dir, "main.db"));
    const store = new Store(db, testEncryption);
    const settings = new Settings(db);
    const synced = () => db.one<{ synchronous: number }>("PRAGMA synchronous")!.synchronous === 2;
    const waits: boolean[] = [];
    const run = db.run.bind(db);
    db.run = (sql, ...binds) => {
      waits.push(synced());
      return run(sql, ...binds);
    };
    /** Whether every statement `write` runs is on the disk once it returns. */
    const isSynced = (write: () => void) => {
      waits.length = 0;
      write();
      expect(waits.length).toBeGreaterThan(0);
      return waits.every(Boolean);
    };

    expect(isSynced(() => store.insertVm({ id: "vm1", provider: "boxd", name: "vm1", size: "2x8", state: "ready", createdAt: 0 }))).toBe(true);
    expect(isSynced(() => store.updateVm("vm1", { sandboxId: "machine-2", checkpoint: null }))).toBe(true);
    expect(isSynced(() => store.updateVm("vm1", { checkpoint: "checkpoint-1", lastSleptAt: 5 }))).toBe(true);
    expect(isSynced(() => store.saveSnapshot("vm1", "opencode_due", 5))).toBe(true);
    expect(isSynced(() => store.holdCommand("c1", "vm1", { type: "message.dispatch" }, 0))).toBe(true);
    expect(isSynced(() => new Secrets(db, testEncryption).set("key", "value"))).toBe(true);
    expect(isSynced(() => settings.set("providerIdleMinutes", { boxd: 20 }))).toBe(true);

    expect(isSynced(() => store.saveSnapshot("vm1", "shell", { threads: [] }))).toBe(false);
    expect(isSynced(() => store.touchVm("vm1", 7))).toBe(false);
    expect(isSynced(() => settings.set("shellSequence", 3))).toBe(false);
    expect(isSynced(() => store.saveProjection("t1", "vm1", null, null, { thread: { id: "t1" } }))).toBe(false);

    // The next write waits again, also after one that failed.
    expect(() => db.unsynced(() => db.run("INSERT INTO missing VALUES (1)"))).toThrow();
    expect(synced()).toBe(true);
    // SQLite cannot change this halfway through a transaction, so all of it waits.
    db.transaction(() => expect(isSynced(() => store.touchVm("vm1", 9))).toBe(true));
    expect(store.vm("vm1")).toMatchObject({ sandboxId: "machine-2", checkpoint: "checkpoint-1", lastActivityAt: 9 });
    db.close();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("the upgrade enables existing devices and pending links once, then preserves opt-outs", () => {
  const db = openDatabase(":memory:");
  const clients = new Clients(db);
  const device = clients.exchange(clients.createLink("Laptop").token)!;
  const pending = clients.createLink("Phone");
  db.exec("ALTER TABLE clients DROP COLUMN manage_links; ALTER TABLE pairing_links DROP COLUMN manage_links;");
  db.run("INSERT INTO settings (key, value) VALUES ('linkManagers', '[]')");
  // Only this one: the database already has what later ones add.
  db.exec(migrations.find((sql) => sql.includes("ADD COLUMN manage_links"))!);
  const id = clients.authenticate(device)!.id;
  expect(clients.links().find((link) => link.id === pending.link.id)?.manageLinks).toBe(true);
  expect(clients.exchange(pending.token)).toBeString();
  expect(clients.list(new Set()).map((entry) => entry.manageLinks)).toEqual([true, true]);
  clients.setManageLinks(id, false);
  migrate(db);
  expect(clients.list(new Set()).find((entry) => entry.id === id)?.manageLinks).toBe(false);
  db.close();
});

test("the move to each provider's own sizes keeps every VM's machine, and one base snapshot where sizes merged", () => {
  const db = openBefore("CREATE TABLE size_moves");
  const store = new Store(db, testEncryption);
  insertVm(db, { id: "a", provider: "boxd", name: "a", size: "large", state: "ready" });
  insertVm(db, { id: "b", provider: "freestyle", name: "b", size: "small", state: "ready" });
  insertEvent(db, { id: "a", provider: "boxd", size: "large" }, "create");
  const base = "INSERT INTO base_snapshots (provider, size, snapshot, created_at, builder) VALUES (?, ?, ?, ?, ?)";
  db.run(base, "boxd", "medium", "boxd-base", 1, null);
  // Freestyle's three sizes were one machine: the newest snapshot stays, and an older one is deleted at Freestyle.
  db.run(base, "freestyle", "small", "older", 1, null);
  db.run(base, "freestyle", "medium", null, null, "build-vm");
  db.run(base, "freestyle", "large", "newest", 2, null);

  migrate(db);

  expect([store.vm("a")?.size, store.vm("b")?.size]).toEqual(["4x16", "4x8"]);
  expect(db.all("SELECT size FROM vm_events")).toEqual([{ size: "4x16" }]);
  expect(store.base("boxd", "2x8")?.snapshot).toBe("boxd-base");
  expect(db.all("SELECT size, snapshot FROM base_snapshots WHERE provider = 'freestyle'")).toEqual([{ size: "4x8", snapshot: "newest" }]);
  expect(store.retiredSnapshots("freestyle")).toEqual(["older"]);
  // The build VM of a merged size is still deleted on start.
  expect(store.builders("freestyle")).toEqual([{ provider: "freestyle", size: "4x8", repo: "", builder: "build-vm" }]);
  db.close();
});

test("starts from before their steps were kept still show, without steps", () => {
  const db = openBefore("ALTER TABLE vm_events ADD COLUMN steps");
  const store = new Store(db, testEncryption);
  const vm = { id: "a", provider: "boxd", size: "2x8" } as const;
  insertEvent(db, vm, "wake", 5000, 1);
  insertEvent(db, vm, "sleep", 500, 2);
  migrate(db);
  store.recordStart(vm, "wake", 7000, [{ name: "Waiting for boxd", part: "provider", ms: 7000 }], "No room.");
  expect(store.starts("a")).toEqual([
    { at: expect.any(Number), kind: "wake", durationMs: 7000, steps: [{ name: "Waiting for boxd", part: "provider", ms: 7000 }], error: "No room." },
    { at: 1, kind: "wake", durationMs: 5000, steps: [], error: null },
  ]);
  // A failed wake does not count towards how long wakes usually take.
  expect(store.recentWakeMs("boxd")).toEqual([5000]);
  db.close();
});

test("failures from before names were kept get their VM's, also when it is deleted", () => {
  const db = openBefore("ALTER TABLE errors ADD COLUMN vm_name");
  const store = new Store(db, testEncryption);
  insertVm(db, { id: "a", provider: "boxd", name: "here", size: "2x8", state: "sleeping" });
  const usage = "INSERT INTO vm_usage (vm_id, name, provider, size, state, repos, started_at, ended_at, open) VALUES ('b', ?, 'boat', '4x8', 'awake', '[]', ?, ?, 0)";
  db.run(usage, "old name", 0, 1);
  db.run(usage, "deleted", 1, 2);
  for (const vmId of ["a", "b", "c", null]) db.run("INSERT INTO errors (at, kind, operation, vm_id) VALUES (0, 'provider', 'wake VM', ?)", vmId);
  migrate(db);
  expect(new Traffic(db).recent.map((event) => event.vmName)).toEqual(["here", "deleted", undefined, undefined]);
  db.close();
});

test("the one size setting becomes each added provider's size, and rules get their provider's", () => {
  const db = openDatabase(":memory:");
  const old = new Settings(db);
  old.set("providers", ["boxd", "freestyle"]);
  old.set("defaultProvider", "boxd");
  old.set("repoRules", [
    { repo: "acme/api", provider: null, size: "small" },
    { repo: "acme/web", provider: "freestyle", size: "large" },
    { repo: "acme/docs", provider: "boxd", size: null },
  ]);
  db.run(`INSERT INTO settings (key, value) VALUES ('vmSize', '"large"')`);

  const settings = new Settings(db);
  expect(settings.get("vmSizes")).toEqual({ boxd: "4x16", freestyle: "4x8" });
  expect(settings.get("repoRules").map((rule) => rule.size)).toEqual(["1x4", "4x8", null]);
  expect(db.one("SELECT value FROM settings WHERE key = 'vmSize'")).toBeUndefined();
  db.close();
});

test("an idle time saved for every provider stays in force on each, also ones added later, until it is changed", () => {
  const db = openDatabase(":memory:");
  db.run("INSERT INTO settings (key, value) VALUES ('idleMinutes', '45')");

  const idle = new Settings(db).get("providerIdleMinutes");
  expect(providerIds.map((id) => idle[id])).toEqual(providerIds.map(() => 45));

  // A later start leaves what was changed since.
  new Settings(db).set("providerIdleMinutes", { boxd: 10 });
  expect(new Settings(db).get("providerIdleMinutes")).toEqual({ boxd: 10 });
  db.close();
});

test("without a saved idle time each provider keeps its own, and none sleeps sooner than the 5 minutes all had", () => {
  const db = openDatabase(":memory:");
  expect(new Settings(db).get("providerIdleMinutes")).toEqual({});
  expect(providerIds.filter((id) => defaultIdleMinutes(id) < 5)).toEqual([]);
  expect(providerIds.filter((id) => defaultIdleMinutes(id) > 5)).toEqual(["boat", "microsandbox", "ssh", "vast"]);
  db.close();
});

const hour = 3_600_000;

/** A database from before Kubi was removed, with a Kubi VM asleep for the last of its two hours. */
function withKubi() {
  const db = openBefore("DELETE FROM vms WHERE provider = 'kubi'");
  const store = new Store(db, testEncryption);
  const settings = new Settings(db);
  db.run("INSERT INTO vms (id, provider, name, size, state, created_at) VALUES ('k', 'kubi', 'k', '4x8', 'sleeping', 0)");
  db.run("INSERT INTO vm_events (at, vm_id, provider, size, kind) VALUES (0, 'k', 'kubi', '4x8', 'create')");
  for (const [state, start, end, open] of [["awake", 0, hour, 0], ["asleep", hour, 2 * hour, 1]] as const) {
    db.run("INSERT INTO vm_usage (vm_id, name, provider, size, state, repos, started_at, ended_at, open) VALUES ('k', 'k', 'kubi', '4x8', ?, '[]', ?, ?, ?)", state, start, end, open);
  }
  store.insertProject({ id: "p", url: "https://github.com/acme/api.git", branch: null, title: "api", createdAt: 0 });
  store.addProjectVm("p", "k");
  store.setThreadVm("t-k", "k");
  store.saveSnapshot("k", "config", { from: "k" });
  db.run("INSERT INTO settings (key, value) VALUES ('providers', '[\"kubi\"]'), ('defaultProvider', '\"kubi\"')");
  return { db, store, settings };
}

test("an install with Kubi VMs starts without them and keeps the rest", () => {
  const { db, store, settings } = withKubi();
  const secrets = new Secrets(db, testEncryption);
  insertVm(db, { id: "i", provider: "instabox", name: "i", size: "4x8", state: "sleeping" });
  store.addProjectVm("p", "i");
  store.setThreadVm("t-i", "i");
  store.saveSnapshot("i", "config", { from: "i" });
  secrets.set("provider.kubi.apiKey", "gone");
  secrets.set("provider.instabox.apiKey", "kept");
  db.exec(`
    INSERT INTO base_snapshots (provider, size, snapshot, builder) VALUES ('kubi', '4x8', 'base', 'build-vm');
    INSERT INTO retired_snapshots (provider, snapshot) VALUES ('kubi', 'old');
    UPDATE settings SET value = '["kubi","instabox","boat"]' WHERE key = 'providers';
    INSERT INTO settings (key, value) VALUES
      ('providerOptions', '{"kubi":{"lifecycle":"ephemeral"},"boat":{"environment":"base"}}'),
      ('vmSizes', '{"kubi":"4x8","instabox":"8x16"}'),
      ('repoRules', '[{"repo":"acme/api","provider":"kubi","size":"4x8"},{"repo":"acme/web","provider":"boat","size":"2x4"}]');
  `);

  migrate(db);

  expect(store.vms().map((vm) => vm.id)).toEqual(["i"]);
  expect(store.threads()).toEqual([{ id: "t-i", vmId: "i" }]);
  expect(new Store(db, testEncryption).project("p")?.vms.map((vm) => vm.vmId)).toEqual(["i"]);
  // Nothing left for a start to delete at Kubi.
  expect([store.builders(), db.all("SELECT * FROM retired_snapshots")]).toEqual([[], []]);
  expect([secrets.has("provider.kubi.apiKey"), secrets.get("provider.instabox.apiKey")]).toEqual([false, "kept"]);
  expect(settings.get("providers")).toEqual(["instabox", "boat"]);
  expect(settings.get("defaultProvider")).toBe("instabox");
  expect(settings.get("providerOptions")).toEqual({ boat: { environment: "base" } });
  expect(settings.get("vmSizes")).toEqual({ instabox: "8x16" });
  expect(settings.get("repoRules")).toEqual([
    { repo: "acme/api", provider: null, size: null },
    { repo: "acme/web", provider: "boat", size: "2x4" },
  ]);
  // Another VM has T3's config, so none is kept for the ones that went.
  expect(settings.get("fallbackConfig")).toBeNull();
  db.close();
});

test("an install with only Kubi has no provider left, and keeps T3's config and its cost history", () => {
  const { db, store, settings } = withKubi();
  migrate(db);
  expect([settings.get("providers"), settings.get("defaultProvider")]).toEqual([[], null]);
  expect(settings.get("fallbackConfig") as unknown).toEqual({ vmId: "k", config: { from: "k" } });

  const usage = new Usage(store, () => []);
  usage.sync(10 * hour);
  const report = usage.report(0, 10 * hour, 10 * hour);
  // Two hours at $20 a month: the sleeping VM stopped counting when VM Bridge last saw it.
  expect(report.total).toEqual({ amount: expect.closeTo((2 * 20) / 730), partial: false });
  expect(report.providers).toMatchObject([{ provider: "kubi", awakeMs: hour, asleepMs: hour }]);
  expect(report.vms).toMatchObject([{ vmId: "k", sizeLabel: "4 vCPU, 8 GB", deleted: true }]);
  const analytics = analyticsReport(store, usage, 0, 10 * hour, "UTC", (_, model) => model, 10 * hour);
  expect(analytics.providers).toMatchObject([{ provider: "kubi", created: 1 }]);
  expect(analytics.days[0]!.providers).toMatchObject([{ provider: "kubi", awakeMs: hour }]);
  expect(analytics.sizes).toMatchObject([{ provider: "kubi", label: "4 vCPU, 8 GB" }]);
  db.close();
});
