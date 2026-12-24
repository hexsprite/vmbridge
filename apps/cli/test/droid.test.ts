import { afterEach, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { droid } from "../src/droid.ts";

const cleanups: (() => void)[] = [];
afterEach(() => {
  for (const cleanup of cleanups.splice(0)) cleanup();
});

test("takes the user's portable settings along, also from files with comments, and stops when they cannot be read", () => {
  const dir = mkdtempSync(join(tmpdir(), "vmbridge-droid-"));
  const before = process.env.FACTORY_HOME_OVERRIDE;
  cleanups.push(() => {
    if (before === undefined) delete process.env.FACTORY_HOME_OVERRIDE;
    else process.env.FACTORY_HOME_OVERRIDE = before;
    rmSync(dir, { recursive: true, force: true });
  });
  process.env.FACTORY_HOME_OVERRIDE = dir;
  mkdirSync(join(dir, ".factory"));
  const save = (settings: string) => writeFileSync(join(dir, ".factory", "settings.json"), settings);
  expect(droid.settings!(dir)).toEqual({});
  save('{ "theme": ');
  // The VM would take a missing setting for one the user removed.
  expect(() => droid.settings!(dir)).toThrow("settings.json cannot be read");
  save('{\n  // Factory\'s website gets no copy.\n  "cloudSessionSync": false,\n  "customModels": [{ "apiKey": "secret" }]\n}');
  expect(droid.settings!(dir)).toEqual({ cloudSessionSync: false });
  save('{ "cloudSessionSync": true, "theme": "one", "sessionDefaultSettings": { "interactionMode": "spec", "autonomyLevel": "low" } }');
  writeFileSync(join(dir, ".factory", "settings.local.json"), '{ "cloudSessionSync": false, "sessionDefaultSettings": { "autonomyLevel": "high" } }');
  expect(droid.settings!(dir)).toEqual({ cloudSessionSync: false, theme: "one", sessionDefaultSettings: { interactionMode: "spec", autonomyLevel: "high" } });
});
