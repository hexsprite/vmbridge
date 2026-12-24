import { describe, expect, test } from "bun:test";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { recordingBox } from "./vm-program.ts";
import { envNameProblem, envValueProblem, prepareVm, type VmCredentials } from "../src/vm/runtime.ts";

/** The files prepareVm writes into the VM. */
async function vmFiles(credentials: VmCredentials) {
  const { box, written } = recordingBox();
  await prepareVm(box, "1.0.0", credentials, "fingerprint");
  return written;
}

const envFile = async (credentials: VmCredentials) => (await vmFiles(credentials))["/workspace/.vmbridge/env"]!;

describe("environment variables", () => {
  test.each(["bash", "sh"])("values come out of the env file exactly as set, read by %s", async (shell) => {
    const values = {
      SPACES: "  two  spaces  ",
      QUOTES: `it's "quoted" and 'again'`,
      DOLLAR: "$HOME ${PATH} $(whoami) `id` \\n stays",
      NEWLINES: "first\nsecond\n\nfourth\n",
      EMPTY: "",
    };
    const dir = mkdtempSync(join(tmpdir(), "vmbridge-env-"));
    try {
      const file = join(dir, "env");
      writeFileSync(file, await envFile({ env: values }));
      for (const [name, value] of Object.entries(values)) {
        const read = Bun.spawnSync([shell, "-c", `. ${file} && printf '%s' "$${name}"`]);
        expect(read.stdout.toString()).toBe(value);
      }
      // Set even when empty, unlike a variable VM Bridge leaves out.
      expect(Bun.spawnSync([shell, "-c", `. ${file} && printf '%s' "\${EMPTY-unset}"`]).stdout.toString()).toBe("");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("agents are told they run in a sandbox, so Claude Code can skip its prompts on providers that only give root", async () => {
    const dir = mkdtempSync(join(tmpdir(), "vmbridge-env-"));
    try {
      const file = join(dir, "env");
      writeFileSync(file, await envFile({}));
      expect(Bun.spawnSync(["bash", "-c", `. ${file} && bash -c 'printf %s "$IS_SANDBOX"'`]).stdout.toString()).toBe("1");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("names VM Bridge sets, or that would break shells and agents, are refused", () => {
    for (const name of ["PATH", "HOME", "SHELL", "IFS", "CLAUDE_CONFIG_DIR", "CODEX_HOME", "GH_TOKEN", "GITHUB_TOKEN", "GIT_TERMINAL_PROMPT", "ANTHROPIC_API_KEY", "T3CODE_HOME", "T3CODE_ANYTHING", "VMBRIDGE_CREDENTIALS", "LD_PRELOAD"]) {
      expect(envNameProblem(name)).toContain("reserved");
    }
    for (const name of ["", "1ABC", "MY-VAR", "MY VAR", "A=B", "ÄPI"]) expect(envNameProblem(name)).toStartWith("Use letters");
    for (const name of ["API_URL", "_private", "npm_config_registry", "Path", "data", "root"]) expect(envNameProblem(name)).toBeNull();
  });

  test("names bash refuses to assign are refused, so the env file always loads", () => {
    // Bash 5 adds BASHOPTS to these; whichever bash runs the tests, everything it marks readonly is covered.
    const readonly = [...Bun.spawnSync(["bash", "-c", "readonly -p"], { env: {} }).stdout.toString().matchAll(/^declare -\S+ (\w+)/gm)].map((m) => m[1]!);
    expect(readonly).toContain("UID");
    for (const name of [...readonly, "UID", "EUID", "PPID", "SHELLOPTS", "BASHOPTS", "BASHPID", "GROUPS", "FUNCNAME", "BASH_SOURCE"]) {
      expect(envNameProblem(name)).toContain("reserved");
    }
  });

  test("a name saved before it was reserved is left out of the env file", async () => {
    const dir = mkdtempSync(join(tmpdir(), "vmbridge-env-"));
    try {
      const file = join(dir, "env");
      writeFileSync(file, await envFile({ env: { UID: "1000", API_URL: "https://example.com" } }));
      const read = Bun.spawnSync(["bash", "-c", `set -e; . ${file}; printf '%s' "$API_URL"`]);
      expect(read.exitCode).toBe(0);
      expect(read.stdout.toString()).toBe("https://example.com");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("values are limited in UTF-8 bytes", () => {
    expect(envValueProblem("a".repeat(32_768))).toBeNull();
    expect(envValueProblem("é".repeat(16_384))).toBeNull();
    expect(envValueProblem("é".repeat(16_385))).toBe("Use at most 32,768 bytes.");
  });

  test("variables named like the start script's own neither change T3's folders nor get changed for T3", async () => {
    const dir = mkdtempSync(join(tmpdir(), "vmbridge-env-"));
    try {
      // The VM's /workspace, moved into a temporary folder, with a t3 that prints how it was started.
      const vm = (text: string) => text.replaceAll("/workspace", dir);
      const env = { data: "/srv/app", root: "/srv", runtime: "mine", pid: "1", API_URL: "https://example.com" };
      const files = await vmFiles({ env });
      mkdirSync(join(dir, ".vmbridge/npm/bin"), { recursive: true });
      for (const [path, text] of Object.entries(files)) {
        const dest = vm(path);
        mkdirSync(dirname(dest), { recursive: true });
        writeFileSync(dest, vm(text));
      }
      writeFileSync(join(dir, ".vmbridge/npm/bin/t3"), `#!/bin/sh\nprintf '%s\\n' "$*" "$data" "$root" "$runtime" "$pid" "$API_URL"\n`);
      chmodSync(join(dir, ".vmbridge/npm/bin/t3"), 0o755);
      const run = Bun.spawnSync(["bash", join(dir, ".vmbridge/start-t3.sh")], { env: { ...process.env, HOME: dir } });
      expect(run.stderr.toString()).toBe("");
      const [args, ...vars] = run.stdout.toString().trimEnd().split("\n");
      expect(args).toStartWith(`--base-dir ${dir}/.vmbridge/t3 `);
      expect(vars).toEqual(Object.values(env));
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("the start script records the T3 version it starts, so VM Bridge can tell a server left on an older one", async () => {
    const dir = mkdtempSync(join(tmpdir(), "vmbridge-env-"));
    try {
      const vm = (text: string) => text.replaceAll("/workspace", dir);
      mkdirSync(join(dir, ".vmbridge/npm/bin"), { recursive: true });
      for (const [path, text] of Object.entries(await vmFiles({}))) {
        const dest = vm(path);
        mkdirSync(dirname(dest), { recursive: true });
        writeFileSync(dest, vm(text));
      }
      writeFileSync(join(dir, ".vmbridge/npm/bin/t3"), "#!/bin/sh\n");
      chmodSync(join(dir, ".vmbridge/npm/bin/t3"), 0o755);
      const start = () => Bun.spawnSync(["bash", join(dir, ".vmbridge/start-t3.sh")], { env: { ...process.env, HOME: dir } });

      expect(start().exitCode).toBe(0);
      expect(existsSync(join(dir, ".vmbridge/t3/version"))).toBe(false);

      mkdirSync(join(dir, ".vmbridge/npm/lib/node_modules/t3"), { recursive: true });
      writeFileSync(join(dir, ".vmbridge/npm/lib/node_modules/t3/package.json"), '{"name":"t3","version":"0.1.18"}');
      expect(start().exitCode).toBe(0);
      expect(readFileSync(join(dir, ".vmbridge/t3/version"), "utf8").trim()).toBe("0.1.18");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("agents get a Node that runs when one a version manager put first in the login shell does not", async () => {
    const dir = mkdtempSync(join(tmpdir(), "vmbridge-env-"));
    try {
      const vm = (text: string) => text.replaceAll("/workspace", dir);
      const script = (path: string, text: string) => {
        mkdirSync(dirname(join(dir, path)), { recursive: true });
        writeFileSync(join(dir, path), text);
        chmodSync(join(dir, path), 0o755);
      };
      for (const [path, text] of Object.entries(await vmFiles({}))) {
        mkdirSync(dirname(vm(path)), { recursive: true });
        writeFileSync(vm(path), vm(text));
      }
      script(".vmbridge/node/bin/node", "#!/bin/sh\necho v22.0.0\n");
      // As T3 does: PATH comes from the login shell, past what its startup files print, and Codex starts with its first Node.
      script(".vmbridge/npm/bin/t3", `#!/bin/sh\nPATH="$(setsid -w bash -ilc 'printf %s "$PATH"' 2>/dev/null </dev/null | tail -n 1)"\nnode --version\n`);
      script("manager/node", "#!/bin/sh\nexit 127\n");
      const profile = join(dir, ".profile");
      const manager = `PATH="${dir}/manager:$PATH"\n`;
      const start = () => {
        const run = Bun.spawnSync(["bash", join(dir, ".vmbridge/start-t3.sh")], { env: { HOME: dir, PATH: "/usr/bin:/bin" } });
        return run.stdout.toString().trim();
      };

      writeFileSync(profile, manager);
      expect(start()).toBe("v22.0.0");
      const repaired = readFileSync(profile, "utf8");
      expect(repaired).toStartWith(manager);
      expect(start()).toBe("v22.0.0");
      expect(readFileSync(profile, "utf8")).toBe(repaired);

      // An installer that adds its line after VM Bridge's.
      writeFileSync(profile, repaired + manager);
      expect(start()).toBe("v22.0.0");

      // The user's own Node stays first once it runs, and a profile where it does is left alone.
      script("manager/node", "#!/bin/sh\necho v26.0.0\n");
      expect(start()).toBe("v26.0.0");
      writeFileSync(profile, manager);
      expect(start()).toBe("v26.0.0");
      expect(readFileSync(profile, "utf8")).toBe(manager);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
