import { afterEach, beforeEach, expect, spyOn, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { databasePath } from "@vmbridge/server/local";
import { Clients } from "../../server/src/auth/clients.ts";
import { openDatabase } from "../../server/src/bun/sqlite.ts";
import { ask, savedSignIn, signIn } from "../src/sign-in.ts";

const before = process.env.VMBRIDGE_HOME;
let home: string;

beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), "vmbridge-sign-in-"));
  process.env.VMBRIDGE_HOME = home;
  openDatabase(databasePath()).close();
});

afterEach(() => {
  if (before === undefined) delete process.env.VMBRIDGE_HOME;
  else process.env.VMBRIDGE_HOME = before;
  rmSync(home, { recursive: true, force: true });
});

function devices() {
  const db = openDatabase(databasePath());
  try {
    return new Clients(db).list(new Set()).length;
  } finally {
    db.close();
  }
}

test("two requests that sign in at once share one device", async () => {
  const [one, two] = await Promise.all([signIn(), signIn()]);
  expect(one).toEqual(two);
  expect(devices()).toBe(1);
});

test("two requests that find this terminal signed out share one new device", async () => {
  writeFileSync(join(home, "cli.json"), JSON.stringify({ url: "http://127.0.0.1:1", token: "old", local: true }));
  // Never the network: the new sign-in is for the port a real VM Bridge may be on. The second answer comes once the
  // first request has signed in again.
  let refused = 0;
  const answer = async (_url: unknown, init?: RequestInit) => {
    if (new Headers(init?.headers).get("authorization") !== "Bearer old") return new Response("{}");
    if (++refused === 2) while ((savedSignIn()?.token ?? "old") === "old") await Bun.sleep(1);
    return new Response(null, { status: 401 });
  };
  const fetching = spyOn(globalThis, "fetch").mockImplementation(answer as typeof fetch);
  try {
    const [one, two] = await Promise.all([ask("/x", {}), ask("/x", {})]);
    expect(one.session).toEqual(two.session);
    expect(devices()).toBe(1);
  } finally {
    fetching.mockRestore();
  }
});
