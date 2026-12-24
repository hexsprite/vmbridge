import { afterEach, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Box } from "../src/providers/index.ts";
import { deleteFolder, DiskFull, isDiskFull, largestFolders, pickFolders } from "../src/vm/disk.ts";

const temps: string[] = [];
afterEach(() => {
  for (const dir of temps.splice(0)) rmSync(dir, { recursive: true, force: true });
});

/** `du`'s output for folders by size in MB, with the line naming the home folder. */
const sizes = (folders: Record<string, number>, home = "/home/user") =>
  [`home ${home}`, ...Object.entries(folders).map(([path, mb]) => `${mb * 1024}\t${path}`)].join("\n");
const paths = (folders: Record<string, number>, home?: string) => pickFolders(sizes(folders, home)).map(({ path }) => path);

describe("the folders to free space from", () => {
  test("are the specific ones, the largest first, and none inside another", () => {
    expect(
      pickFolders(
        sizes({
          "/workspace/": 9000,
          "/workspace/app": 3000,
          "/workspace/app/.git": 200,
          "/workspace/app/node_modules": 2500,
          "/workspace/app/node_modules/next": 1500,
          "/workspace/models": 900,
          "/workspace/models/a": 300,
          "/workspace/models/b": 300,
          "/home/user/": 1500,
          "/home/user/.npm": 1400,
          "/home/user/.npm/_cacache": 1390,
        }),
      ),
    ).toEqual([
      { path: "/workspace/app/node_modules", bytes: 2500 * 2 ** 20 },
      { path: "/home/user/.npm", bytes: 1400 * 2 ** 20 },
      { path: "/workspace/models", bytes: 900 * 2 ** 20 },
    ]);
  });

  test("never hold a checkout or a worktree, whatever its size, only folders inside one", () => {
    expect(
      paths({
        // Spread over many folders, so none of its own stands in for it.
        "/workspace/app": 1000,
        "/workspace/app/.git": 1,
        "/workspace/app/one": 300,
        "/workspace/app/two": 300,
        "/home/user/projects": 800,
        "/home/user/projects/site": 100,
        "/home/user/projects/site/.git": 1,
        "/workspace/.worktrees": 700,
        "/workspace/.worktrees/app": 700,
        "/workspace/.worktrees/app/fix": 300,
        "/workspace/.worktrees/app/fix/dist": 60,
        "/workspace/.vmbridge/t3/worktrees": 900,
        "/workspace/.vmbridge/t3/worktrees/app": 900,
        "/workspace/.vmbridge/t3/worktrees/app/t3-1": 450,
        "/workspace/.vmbridge/t3/worktrees/app/t3-1/node_modules": 400,
      }),
    ).toEqual(["/workspace/.vmbridge/t3/worktrees/app/t3-1/node_modules", "/workspace/app/one", "/workspace/app/two", "/workspace/.worktrees/app/fix/dist"]);
  });

  test("never are VM Bridge's, T3's or OpenCode's own, a base folder, or outside them", () => {
    expect(
      paths({
        "/workspace/": 5000,
        "/workspace/.vmbridge": 4000,
        "/workspace/.vmbridge/t3": 900,
        "/workspace/.vmbridge/t3/userdata": 800,
        "/workspace/.vmbridge/opencode/v2/data": 700,
        "/workspace/.vmbridge/claude": 600,
        "/home/user/": 3000,
        "/home/user/.local": 2000,
        "/home/user/.local/share": 2000,
        "/home/user/.local/share/opencode": 1500,
        "/home/user/.local/share/pnpm": 400,
        "/usr/lib": 3000,
        "/workspace-other/data": 900,
      }),
    ).toEqual(["/home/user/.local/share/pnpm"]);
    expect(paths({ "/home/user//": 900, "/home/user/data": 100 }, "/home/user/")).toEqual(["/home/user/data"]);
    // Without a home folder to tell what is the user's, nothing outside /workspace counts.
    expect(paths({ "/etc": 900, "/usr": 900, "/workspace/data": 100 }, "/")).toEqual(["/workspace/data"]);
  });

  test("come from the VM's real sizes", async () => {
    const dir = mkdtempSync(join(tmpdir(), "vmbridge-disk-"));
    temps.push(dir);
    const file = (path: string, mb: number) => {
      mkdirSync(join(dir, path, ".."), { recursive: true });
      expect(Bun.spawnSync(["fallocate", "-l", `${mb}M`, join(dir, path)]).exitCode).toBe(0);
    };
    mkdirSync(join(dir, "workspace/my app/.git"), { recursive: true });
    file("workspace/my app/node_modules/big/file", 80);
    file("workspace/my app/src/file", 1);
    file("home/.cache/tool/file", 60);
    file("home/small/file", 10);
    const box = {
      run: async (command: string) => {
        const run = Bun.spawnSync(["bash", "-c", command.replaceAll("/workspace", `${dir}/workspace`)], { env: { ...process.env, HOME: join(dir, "home") } });
        return { ok: true, stdout: run.stdout.toString().replaceAll(`${dir}/workspace`, "/workspace") };
      },
    } as unknown as Box;
    expect((await largestFolders(box)).map(({ path }) => path)).toEqual(["/workspace/my app/node_modules", join(dir, "home/.cache/tool")]);
  });
});

test("deleting a folder deletes that one only, whatever its name", async () => {
  const dir = mkdtempSync(join(tmpdir(), "vmbridge-disk-"));
  temps.push(dir);
  const box = {
    run: async (command: string) => {
      const run = Bun.spawnSync(["bash", "-c", command], { cwd: dir });
      return { ok: run.exitCode === 0, exitCode: run.exitCode, stdout: "", output: run.stderr.toString() };
    },
  } as unknown as Box;
  mkdirSync(join(dir, "elsewhere/kept"), { recursive: true });
  for (const name of ["it's $(touch ran) `touch ran` \"x\" *", "-rf", "two words"]) {
    mkdirSync(join(dir, "in", name, "deep"), { recursive: true });
    symlinkSync(join(dir, "elsewhere"), join(dir, "in", name, "link"));
    mkdirSync(join(dir, "in", "two"), { recursive: true });
    await deleteFolder(box, join(dir, "in", name));
    expect(readdirSync(join(dir, "in"))).toEqual(["two"]);
  }
  expect(readdirSync(dir).toSorted()).toEqual(["elsewhere", "in"]);
  expect(existsSync(join(dir, "elsewhere/kept"))).toBe(true);
});

describe("a full disk", () => {
  const df = (...free: number[]) =>
    ({ run: async () => ({ ok: true, stdout: ["Filesystem 1024-blocks Used Available Capacity Mounted on", ...free.map((kb, i) => `/dev/vd${i} 8000000 7000000 ${kb} 90% /mnt/${i}`)].join("\n") }) }) as unknown as Box;

  test("shows in the error, or in how little is free where VM Bridge and the home folder are", async () => {
    // The real text, from a device that is always full.
    const { stderr } = Bun.spawnSync(["bash", "-c", "echo x | base64 > /dev/full"]);
    expect(await isDiskFull(df(5_000_000), new Error(`VM setup failed (exit 1): ${stderr}`))).toBe(true);
    expect(await isDiskFull(df(5_000_000), new Error("npm error code ENOSPC"))).toBe(true);
    expect(await isDiskFull(df(5_000_000, 5_000_000), new Error("T3 does not answer."))).toBe(false);
    expect(await isDiskFull(df(5_000_000, 20), new Error("T3 does not answer."))).toBe(true);
  });

  test("is not assumed when the VM does not answer", async () => {
    const gone = { run: async () => Promise.reject(new Error("The sandbox was not found.")) } as unknown as Box;
    expect(await isDiskFull(gone, new Error("The sandbox was not found."))).toBe(false);
  });

  test("names the three largest folders", () => {
    const gb = 2 ** 30;
    const folders = ["/a", "/b", "/c", "/d"].map((path, i) => ({ path, bytes: (4 - i) * gb }));
    expect(new DiskFull(folders).message).toBe("Disk full. Largest folders: /a (4.0 GB), /b (3.0 GB), /c (2.0 GB)");
    expect(new DiskFull([]).message).toBe("Disk full.");
  });
});
