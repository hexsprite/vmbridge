import { afterEach, beforeEach, expect, jest, test } from "bun:test";
import { envUndoMs } from "@vmbridge/contracts";
import { Admin, type AdminDeps } from "../src/admin.ts";
import { openDatabase } from "../src/bun/sqlite.ts";
import { envVars, saveEnvVars, Secrets } from "../src/settings.ts";
import { testEncryption } from "./key.ts";

let secrets: Secrets;
let admin: Admin;

beforeEach(() => {
  jest.useFakeTimers();
  const db = openDatabase(":memory:");
  secrets = new Secrets(db, testEncryption);
  saveEnvVars(secrets, { API_URL: "https://example.com", TOKEN: "s3cret value" });
  admin = new Admin({
    network: { allows: async () => true },
    auth: { authenticated: () => true },
    secrets,
    store: { db },
    fleet: { emit() {} },
    hub: { credentialsChanged: async () => {} },
  } as unknown as AdminDeps);
});
afterEach(() => void jest.useRealTimers());

const send = async (method: string, path: string, body?: unknown) => {
  const request = new Request(`http://bridge/admin/api${path}`, {
    method,
    headers: { host: "bridge", origin: "http://bridge", "content-type": "application/json" },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const response = await admin.fetch(request, { address: "127.0.0.1", secure: false });
  return { status: response.status, text: await response.text() };
};

test("a removed variable is gone at once and comes back with its value, which no response carries", async () => {
  const removed = await send("DELETE", "/env/TOKEN");
  expect(envVars(secrets)).toEqual({ API_URL: "https://example.com" });
  const undone = await send("POST", "/env/TOKEN/undo", {});
  expect(envVars(secrets)).toEqual({ API_URL: "https://example.com", TOKEN: "s3cret value" });
  expect([removed.status, undone.status]).toEqual([200, 200]);
  expect(removed.text + undone.text).not.toContain("s3cret");
  // Once only: the value is not kept after it is back.
  expect((await send("POST", "/env/TOKEN/undo", {})).status).toBe(400);
});

test("the value is dropped when the time to undo is over", async () => {
  await send("DELETE", "/env/TOKEN");
  jest.advanceTimersByTime(envUndoMs);
  await send("POST", "/env/TOKEN/undo", {});
  expect(envVars(secrets).TOKEN).toBe("s3cret value");

  await send("DELETE", "/env/TOKEN");
  jest.advanceTimersByTime(envUndoMs + 2_000);
  expect(await send("POST", "/env/TOKEN/undo", {})).toMatchObject({ status: 400, text: expect.stringContaining("too late") });
  expect(envVars(secrets)).toEqual({ API_URL: "https://example.com" });
});

test("undo never replaces a value saved since", async () => {
  for (const save of [() => send("PUT", "/env/TOKEN", { value: "new" }), () => send("PUT", "/env", { vars: { TOKEN: "new" } })]) {
    saveEnvVars(secrets, { TOKEN: "old" });
    await send("DELETE", "/env/TOKEN");
    await save();
    expect((await send("POST", "/env/TOKEN/undo", {})).status).toBe(400);
    expect(envVars(secrets)).toEqual({ TOKEN: "new" });
  }
});

test("removing a variable twice gives the second removal its full time", async () => {
  await send("DELETE", "/env/TOKEN");
  jest.advanceTimersByTime(envUndoMs - 1_000);
  await send("POST", "/env/TOKEN/undo", {});
  await send("DELETE", "/env/TOKEN");
  jest.advanceTimersByTime(envUndoMs - 1_000);
  expect((await send("POST", "/env/TOKEN/undo", {})).status).toBe(200);
});
