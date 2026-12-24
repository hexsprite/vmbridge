import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Box } from "../src/providers/index.ts";
import { prepareVm, setupStamp, startT3, t3Port, writeCredentials, type VmCredentials } from "../src/vm/runtime.ts";

// A curl that logs every URL and answers only GitHub CLI release downloads, with a fake gh of the asked version,
// and only when GH_DOWNLOADS is set. Everything else fails, as GitHub's API does for anonymous calls from boxd.
const fakeCurl = `#!/bin/bash
for url; do :; done
echo "$url" >> "$CURL_LOG"
case "$url" in
  https://github.com/cli/cli/releases/download/*)
    [ -n "\${GH_DOWNLOADS:-}" ] || exit 22
    version="\${url##*/gh_}"; version="\${version%%_linux*}"
    dir="$(mktemp -d)"; mkdir -p "$dir/gh/bin"
    printf '#!/bin/sh\\necho "gh version %s (test)"\\n' "$version" > "$dir/gh/bin/gh"; chmod +x "$dir/gh/bin/gh"
    tar -cz -C "$dir" gh ;;
  *) exit 22 ;;
esac
`;

// An npm that logs what it was asked to install and leaves each agent CLI in the prefix. The first BROKEN of those
// do not run, as npm leaves a package when the download of its native binary fails.
const fakeNpm = [
  "#!/bin/bash",
  'echo "$*" >> "$NPM_LOG"',
  "prefix=",
  "while [ $# -gt 0 ]; do",
  '  case "$1" in',
  '    --prefix) prefix="$2"; shift ;;',
  "    @openai/codex|@anthropic-ai/claude-code)",
  '      name=codex; [ "$1" = @openai/codex ] || name=claude',
  '      mkdir -p "$prefix/bin" "$prefix/lib/node_modules/$1"',
  '      count=$(cat "$NPM_LOG.broken" 2>/dev/null || echo 0)',
  '      if [ "$count" -lt "${BROKEN:-0}" ]; then echo $((count + 1)) > "$NPM_LOG.broken"; code=1; else code=0; fi',
  '      printf \'#!/bin/sh\\nexit %s\\n\' "$code" > "$prefix/bin/$name"; chmod +x "$prefix/bin/$name" ;;',
  "  esac",
  "  shift",
  "done",
  "",
].join("\n");

let dir: string;
let t3: ReturnType<typeof Bun.serve>;
let t3Up: boolean;
/** Every command run on the fake VM, its stdin and what it printed. */
let runs: { command: string; stdin?: string; stdout: string; stderr: string }[];
let env: Record<string, string>;

/** The VM's /workspace, moved into the temporary folder, and T3's port to the fake T3 server. */
const local = (text: string) => text.replaceAll("/workspace", dir).replaceAll(`127.0.0.1:${t3Port}/`, `127.0.0.1:${t3.port}/`);

/** A VM whose commands run here in bash. Files the program writes are base64, so they are moved into `dir` too. */
const box = {
  run: async (command: string, options: { stdin?: string } = {}) => {
    const stdin = local(options.stdin ?? "").replace(
      /(<<'VMBRIDGE_FILE'\n)([A-Za-z0-9+/=\n]*)(VMBRIDGE_FILE)/g,
      (_, start: string, data: string, end: string) => `${start}${Buffer.from(local(Buffer.from(data, "base64").toString())).toString("base64")}\n${end}`,
    );
    // Not spawnSync: the program calls the fake T3 server, which answers on this event loop.
    const run = Bun.spawn(["bash", "-c", local(command)], { stdin: Buffer.from(stdin), env, stdout: "pipe", stderr: "pipe" });
    const [stdout, stderr, exitCode] = await Promise.all([new Response(run.stdout).text(), new Response(run.stderr).text(), run.exited]);
    runs.push({ command, stdin: options.stdin, stdout, stderr });
    return { ok: exitCode === 0, exitCode, stdout, stderr, output: stdout + stderr };
  },
  files: { read: async (path: string) => readFileSync(local(path), "utf8") },
} as unknown as Box;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "vmbridge-setup-"));
  t3Up = false;
  runs = [];
  t3 = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch: () => (t3Up ? Response.json({ orchestrationProtocolVersion: 2 }) : new Response(null, { status: 503 })),
  });
  const bin = join(dir, "bin");
  mkdirSync(bin);
  // t3 and codex are on the image; claude is not.
  for (const [name, text] of Object.entries({ curl: fakeCurl, npm: fakeNpm, t3: "#!/bin/sh\n", codex: "#!/bin/sh\n" })) {
    writeFileSync(join(bin, name), text);
    chmodSync(join(bin, name), 0o755);
  }
  // The binary itself: a version manager's shim may need more of the environment than these tests give it.
  symlinkSync(Bun.spawnSync(["node", "-p", "process.execPath"]).stdout.toString().trim(), join(bin, "node"));
  // Only the fakes and the system's own tools, so agent CLIs installed on this machine do not count.
  env = { PATH: `${bin}:/usr/bin:/bin`, HOME: dir, CURL_LOG: join(dir, "curl.log"), NPM_LOG: join(dir, "npm.log") };
});
afterEach(() => {
  t3.stop(true);
  rmSync(dir, { recursive: true, force: true });
});

const log = (name: string) => (existsSync(join(dir, name)) ? readFileSync(join(dir, name), "utf8").trim().split("\n") : []);
const vmFile = (path: string) => join(dir, ".vmbridge", path);

describe("VM setup", () => {
  test("on a Kubi VM, installs the agents' screen tools and registers them with Claude Code, Codex and OpenCode", async () => {
    // The screen has xdotool and scrot; sudo only records what it was asked.
    for (const [name, text] of Object.entries({ xdotool: "#!/bin/sh\n", scrot: "#!/bin/sh\n", sudo: '#!/bin/sh\necho "$*" >> "$SUDO_LOG"\n' })) {
      writeFileSync(join(dir, "bin", name), text);
      chmodSync(join(dir, "bin", name), 0o755);
    }
    env.SUDO_LOG = join(dir, "sudo.log");
    const kubiBox = { ...box, id: "scr_1" } as unknown as Box;
    mkdirSync(vmFile("claude"), { recursive: true });
    // What Claude Code keeps there itself, and a server the user added.
    writeFileSync(vmFile("claude/.claude.json"), JSON.stringify({ numStartups: 3, mcpServers: { mine: { type: "stdio", command: "mine" } } }));
    const claude = () => JSON.parse(readFileSync(vmFile("claude/.claude.json"), "utf8")) as { numStartups: number; mcpServers: Record<string, { args?: string[] }> };

    await prepareVm(kubiBox, "1.0.0", { screen: { kubiKey: "kubi_agents" } }, "fingerprint");
    expect(runs.at(-1)!.stderr).not.toContain("Could not set up the browser and desktop tools");
    expect(log("npm.log")).toContain("install -g --prefix /workspace/.vmbridge/npm --no-audit --no-fund --loglevel=error @playwright/mcp@0.0.86".replace("/workspace", dir));
    expect(claude().numStartups).toBe(3);
    expect(Object.keys(claude().mcpServers)).toEqual(["mine", "browser", "desktop", "kubi"]);
    expect(claude().mcpServers.desktop!.args).toEqual(["/workspace/.vmbridge/desktop-mcp.cjs".replace("/workspace", dir), "scr_1"]);
    expect(log("sudo.log")).toEqual([`-n install -D -m 644 ${dir}/.vmbridge/codex-system.toml /etc/codex/config.toml`]);
    const vmEnv = readFileSync(vmFile("env"), "utf8");
    expect(vmEnv).toContain("export KUBI_API_KEY='kubi_agents'");
    expect(vmEnv).toContain(`export OPENCODE_CONFIG='${dir}/.vmbridge/opencode.json'`);
    // Only the env file holds the key.
    for (const file of ["browser-mcp.sh", "desktop-mcp.cjs", "opencode.json", "codex-system.toml", "claude/.claude.json"]) {
      expect(readFileSync(vmFile(file), "utf8")).not.toContain("kubi_agents");
    }

    // As npm would leave it, so later connects skip the install.
    mkdirSync(vmFile("npm/lib/node_modules/@playwright/mcp"), { recursive: true });
    writeFileSync(vmFile("npm/lib/node_modules/@playwright/mcp/package.json"), '{"version":"0.0.86"}');

    // The key is removed: Kubi's own server goes, a copy the user changed stays.
    const changed = { ...claude().mcpServers, kubi: { type: "http", url: "https://mcp.trykubi.com", headers: { Authorization: "Bearer kubi_mine" } } };
    await prepareVm(kubiBox, "1.0.0", { screen: {} }, "fingerprint");
    expect(Object.keys(claude().mcpServers)).toEqual(["mine", "browser", "desktop"]);
    expect(claude().mcpServers.desktop!.args).toEqual(["/workspace/.vmbridge/desktop-mcp.cjs".replace("/workspace", dir)]);
    expect(readFileSync(vmFile("env"), "utf8")).not.toContain("KUBI_API_KEY=");
    writeFileSync(vmFile("claude/.claude.json"), JSON.stringify({ mcpServers: changed }));
    await prepareVm(kubiBox, "1.0.0", { screen: {} }, "fingerprint");
    expect(Object.keys(claude().mcpServers)).toContain("kubi");
    expect(log("npm.log").filter((line) => line.includes("@playwright/mcp"))).toHaveLength(1);
  });

  test("other VMs get no screen tools", async () => {
    await prepareVm(box, "1.0.0", {}, "fingerprint");
    for (const file of ["browser-mcp.sh", "desktop-mcp.cjs", "opencode.json", "codex-system.toml", "claude/.claude.json"]) expect(existsSync(vmFile(file))).toBe(false);
    expect(readFileSync(vmFile("env"), "utf8")).not.toMatch(/KUBI_API_KEY=|OPENCODE_CONFIG=/);
    expect(log("npm.log").join("\n")).not.toContain("@playwright/mcp");
  });

  test("finishes without the GitHub CLI when GitHub refuses its download", async () => {
    await prepareVm(box, "1.0.0", {}, "fingerprint");
    expect(runs.at(-1)!.stderr).toContain("Could not install the GitHub CLI");
    expect(existsSync(vmFile("gh"))).toBe(false);
    expect(readdirSync(vmFile("")).filter((name) => name.startsWith("gh."))).toEqual([]);
    expect(log("curl.log").filter((url) => url.includes("api.github.com"))).toEqual([]);
  });

  test("installs the pinned GitHub CLI from its release download, without GitHub's API, once", async () => {
    env.GH_DOWNLOADS = "1";
    await prepareVm(box, "1.0.0", {}, "fingerprint");
    const urls = log("curl.log");
    expect(urls).toHaveLength(1);
    expect(urls[0]).toMatch(/^https:\/\/github\.com\/cli\/cli\/releases\/download\/v[\d.]+\/gh_[\d.]+_linux_(amd64|arm64)\.tar\.gz$/);
    expect(Bun.spawnSync([vmFile("gh/bin/gh"), "--version"]).stdout.toString()).toStartWith("gh version ");

    // Setup runs again, and finds the pinned gh already there.
    rmSync(vmFile("setup-stamp"));
    await prepareVm(box, "1.0.0", {}, "fingerprint");
    expect(log("curl.log")).toHaveLength(1);
  });

  test("installs only what is missing, then skips setup until the T3 version changes", async () => {
    // OpenCode's CLI installs in the background, and may or may not have started by the time the log is read.
    const installs = () => log("npm.log").filter((line) => !line.includes("@opencode/cli@"));
    await prepareVm(box, "1.0.0", {}, "fingerprint");
    expect(installs()).toEqual([expect.stringMatching(/ t3@1\.0\.0$/), expect.stringMatching(/ @anthropic-ai\/claude-code$/)]);
    expect(readFileSync(vmFile("setup-stamp"), "utf8")).toBe(setupStamp("1.0.0"));

    await prepareVm(box, "1.0.0", {}, "fingerprint");
    expect(installs()).toHaveLength(2);
    expect(log("curl.log")).toHaveLength(1);

    await prepareVm(box, "1.0.1", {}, "fingerprint");
    // Claude Code went in with the first setup and still runs, so only T3 is installed.
    expect(installs().slice(2)).toEqual([expect.stringMatching(/ t3@1\.0\.1$/)]);
    expect(readFileSync(vmFile("setup-stamp"), "utf8")).toBe(setupStamp("1.0.1"));
  });

  test("T3's runtime downloads while npm installs the agent CLIs, and setup waits for both", async () => {
    // A launcher that takes a moment to download, and an npm that notes when it runs. Each writes to the same log.
    writeFileSync(join(dir, "bin", "t3"), '#!/bin/sh\necho "t3 start" >> "$NPM_LOG"; sleep 1; echo "t3 done" >> "$NPM_LOG"\n');
    await prepareVm(box, "1.0.0", {}, "fingerprint");
    const order = log("npm.log").filter((line) => !line.includes("@opencode/cli@")).map((line) => line.replace(/^install .* /, "npm "));
    expect(order.toSorted()).toEqual(["npm @anthropic-ai/claude-code", "npm t3@1.0.0", "t3 done", "t3 start"]);
    // The download starts once T3 is installed, and the agents' install starts before it ends.
    expect(order.indexOf("npm t3@1.0.0")).toBeLessThan(order.indexOf("t3 start"));
    expect(order.indexOf("npm @anthropic-ai/claude-code")).toBeLessThan(order.indexOf("t3 done"));
    expect(readFileSync(vmFile("setup-stamp"), "utf8")).toBe(setupStamp("1.0.0"));
  }, 15_000);

  test("an agent CLI npm left without its binary is installed again, and setup fails if it still does not run", async () => {
    const claudeInstalls = () => log("npm.log").filter((line) => line.endsWith(" @anthropic-ai/claude-code"));
    env.BROKEN = "1";
    await prepareVm(box, "1.0.0", {}, "fingerprint");
    expect(claudeInstalls()).toHaveLength(2);
    expect(Bun.spawnSync([vmFile("npm/bin/claude"), "--version"]).exitCode).toBe(0);
    expect(readFileSync(vmFile("setup-stamp"), "utf8")).toBe(setupStamp("1.0.0"));

    // Broken every time: setup stops before its stamp, so the next connect runs it again.
    rmSync(join(dir, "npm.log.broken"));
    rmSync(vmFile("npm/bin/claude"));
    env.BROKEN = "9";
    await expect(prepareVm(box, "1.0.1", {}, "fingerprint")).rejects.toThrow();
    expect(runs.at(-1)!.stderr).toContain("@anthropic-ai/claude-code installed but does not run, twice.");
    expect(claudeInstalls()).toHaveLength(4);
    expect(readFileSync(vmFile("setup-stamp"), "utf8")).toBe(setupStamp("1.0.0"));
  });

  test("a T3 runtime download cut off partway is tried once more", async () => {
    // Fails the first time, as the launcher does when the connection drops, then works.
    writeFileSync(join(dir, "bin", "t3"), `#!/bin/sh\n[ -e "${dir}/tried" ] && exit 0\ntouch "${dir}/tried"; echo "t3: terminated" >&2; exit 1\n`);
    await prepareVm(box, "1.0.0", {}, "fingerprint");
    expect(runs.at(-1)!.stderr).toContain("t3: terminated");
    expect(readFileSync(vmFile("setup-stamp"), "utf8")).toBe(setupStamp("1.0.0"));
  });

  test("one exec writes the sign-ins from stdin and reports T3, its sign-ins and the skills manifest", async () => {
    const credentials: VmCredentials = {
      github: { token: "github_pat_secret", login: "octo", name: "Octo Cat", email: "octo@example.test" },
      claudeOAuthToken: "claude-secret",
    };
    await prepareVm(box, "1.0.0", credentials, "fingerprint");
    // As T3 and skills would leave them.
    t3Up = true;
    mkdirSync(vmFile("t3"));
    writeFileSync(vmFile("t3/credentials"), "fingerprint");
    writeFileSync(vmFile("t3/version"), "1.0.0\n");
    writeFileSync(vmFile("skills.json"), '{"fingerprint":"f1","skills":{}}');
    runs = [];

    const prepared = await prepareVm(box, "1.0.0", credentials, "fingerprint");
    expect(runs).toHaveLength(1);
    // The sign-ins travel on stdin, never in the command line.
    expect(runs[0]!.command).toBe("bash -s");
    expect(readFileSync(vmFile("git-credentials"), "utf8")).toBe("https://octo:github_pat_secret@github.com\n*\tocto\tgithub_pat_secret\n");
    expect(readFileSync(vmFile("env"), "utf8")).toContain("export CLAUDE_CODE_OAUTH_TOKEN='claude-secret'");
    expect(prepared).toEqual({
      codexAuth: null,
      skillsManifest: '{"fingerprint":"f1","skills":{}}',
      t3: { descriptor: '{"orchestrationProtocolVersion":2}', credentials: "fingerprint", version: "1.0.0" },
    });
  });

  test("Git and gh select a token by owner on a shared VM and forget removed overrides", async () => {
    const github = { login: "octo", name: "Octo", email: "octo@example.test", token: "personal" };
    const githubOwners = [{ owner: "acme", login: "octo", token: "work" }];
    env.GH_DOWNLOADS = "1";
    await prepareVm(box, "1.0.0", { github, githubOwners }, "first");
    const run = (command: string) => {
      const result = Bun.spawnSync(["bash", "-c", `. "${vmFile("env")}"; ${command}`], { env, cwd: dir });
      return result.stdout.toString().trim();
    };
    const fill = (url: string) => run(`printf 'url=%s\\n\\n' '${url}' | git credential fill`);
    expect(fill("https://github.com/AcMe/app.git")).toContain("password=work");
    expect(fill("https://github.com/acme-tools/app")).toContain("password=personal");
    expect(fill("https://github.com.example/acme/app")).toBe("");
    writeFileSync(vmFile("gh/bin/gh"), '#!/bin/sh\necho "${GH_TOKEN:-$GITHUB_TOKEN}"\n');
    run("git init -q && git remote add origin git@github.com:ACME/app.git");
    expect(run("gh pr list")).toBe("work");
    expect(run("gh pr list -R octo/app")).toBe("personal");
    expect(run("gh pr list --repo=acme/other")).toBe("work");
    expect(run("GH_REPO=octo/app gh pr list")).toBe("personal");
    expect(run("gh api /repos/octo/app/pulls")).toBe("personal");
    expect(run("gh api repos/ACME/app/pulls")).toBe("work");
    expect(run("gh api -X GET repos/octo/private/issues")).toBe("personal");
    expect(run("gh api https://api.github.com/repos/octo/private/issues")).toBe("personal");
    expect(run("GH_REPO=octo/app gh api -X GET https://api.github.com/repos/ACME/app/issues")).toBe("work");
    expect(run("gh api https://api.github.com.example/repos/octo/private/issues")).toBe("work");
    expect(run("gh pr view https://github.com/octo/private/pull/1")).toBe("personal");
    expect(run("gh issue view -c https://github.com/octo/private/issues/2#comment")).toBe("personal");
    expect(run("GH_REPO=octo/app gh pr view --json title https://github.com/AcMe/app/pull/3")).toBe("work");
    expect(run("gh issue comment --body https://github.com/octo/private/issues/2 123")).toBe("work");
    expect(run("gh pr edit --title https://github.com/octo/private/pull/1 topic/branch")).toBe("work");
    expect(run("gh pr view topic/branch -R octo/app")).toBe("personal");
    expect(run("gh pr view https://github.com.example/octo/private/pull/1")).toBe("work");
    expect(run("gh api --paginate --jq 'repos/acme/ignore' /repos/octo/private/issues")).toBe("personal");
    expect(run("gh api 'repos/{owner}/{repo}/issues'")).toBe("work");
    expect(run("GH_REPO=octo/app gh api 'repos/{owner}/{repo}/issues'")).toBe("personal");
    expect(run("GH_REPO=octo/app gh api 'repos/ACME/{repo}/issues'")).toBe("work");
    expect(run("gh repo view octo/private")).toBe("personal");
    expect(run("GH_REPO=octo/app gh repo view --branch feature/x acme/other")).toBe("work");
    expect(run("gh repo clone octo/private some/dir")).toBe("personal");
    expect(run("gh repo clone -u upstream octo/private")).toBe("personal");
    expect(run("gh repo fork --remote octo/private")).toBe("personal");
    expect(run("gh repo sync -s acme/source octo/private")).toBe("personal");
    expect(run("gh repo edit --template octo/private")).toBe("personal");
    expect(run("gh pr create --title octo/private")).toBe("work");
    // Explicit GH_TOKEN overrides the wrapper.
    expect(run("GH_TOKEN=mine gh pr list")).toBe("mine");
    expect(run("GH_TOKEN=mine gh pr list -R acme/app")).toBe("mine");
    // Organization commands and origin URLs with a username.
    run("git remote set-url origin https://github.com/octo/app.git");
    expect(run("gh pr list")).toBe("personal");
    expect(run("gh repo list acme")).toBe("work");
    expect(run("gh repo list --limit 10 acme")).toBe("work");
    expect(run("gh api orgs/acme/repos")).toBe("work");
    expect(run("gh api /orgs/acme/members")).toBe("work");
    expect(run("gh search prs --owner acme")).toBe("work");
    expect(run("gh secret list --org acme")).toBe("work");
    expect(run("gh secret list -o acme")).toBe("work");
    // Fork with an upstream remote and no gh-resolved prefers upstream over origin (matching gh).
    run("git remote add upstream https://github.com/acme/app.git");
    expect(run("gh pr list")).toBe("work");
    // Explicit gh-resolved overrides the upstream fallback, including dotted remote names.
    run("git config remote.origin.gh-resolved base");
    expect(run("gh pr list")).toBe("personal");
    run("git config --unset remote.origin.gh-resolved && git remote add work.fork https://github.com/acme/app.git && git config remote.work.fork.gh-resolved base");
    expect(run("gh pr list")).toBe("work");
    run("git config --unset remote.work.fork.gh-resolved && git remote remove work.fork");
    // A non-GitHub upstream remote is skipped in favor of a GitHub remote, and `github` ranks ahead of `origin`.
    run("git remote set-url upstream https://gitlab.com/other/app.git && git remote add github https://github.com/acme/app.git");
    expect(run("gh pr list")).toBe("work");
    run("git remote remove github && git remote set-url origin https://github.com/acme/app.git");
    expect(run("gh pr list")).toBe("work");
    run("git remote set-url origin https://github.com/octo/app.git && git remote set-url upstream https://github.com/acme/app.git && git config remote.upstream.gh-resolved base");
    expect(run("gh pr create")).toBe("work");
    run("git config --unset remote.upstream.gh-resolved && git remote remove upstream");
    // Other GitHub remotes still work when upstream, github and origin are absent.
    run("git remote rename origin corp && git remote set-url corp https://github.com/acme/app.git");
    expect(run("gh pr list")).toBe("work");
    run("git remote rename corp origin");
    // Origin URL containing a username selects that owner without matching lookalike hosts.
    run("git remote set-url origin https://octo@github.com/acme/app.git");
    expect(run("gh pr list")).toBe("work");
    run("git remote set-url origin https://octo@evil.github.com/acme/app.git");
    expect(run("gh pr list")).toBe("personal");
    expect(readFileSync(vmFile("env"), "utf8")).not.toContain("='work'");
    // Owner-only configuration still provides git user.name/user.email so commits work.
    await writeCredentials(box, { githubOwners: [{ owner: "acme", login: "octo", name: "Octo Work", email: "1+octo@users.noreply.github.com", token: "work" }] }, "second");
    expect(readFileSync(vmFile("gitconfig"), "utf8")).toContain('name = "Octo Work"');
    expect(readFileSync(vmFile("gitconfig"), "utf8")).toContain('email = "1+octo@users.noreply.github.com"');
    expect(fill("https://github.com/acme/app")).toContain("password=work");
    expect(fill("https://github.com/octo/app")).toBe("");
    expect(run("GH_TOKEN=mine gh pr list -R acme/app")).toBe("mine");
    expect(run("GITHUB_TOKEN=mine gh pr list -R acme/app")).toBe("mine");
    await writeCredentials(box, { github }, "third");
    expect(fill("https://github.com/acme/app")).toContain("password=personal");
    expect(run("gh pr list")).toBe("personal");
    expect(readFileSync(vmFile("git-credentials"), "utf8")).toBe("https://octo:personal@github.com\n*\tocto\tpersonal\n");
    await writeCredentials(box, {}, "fourth");
    expect(existsSync(vmFile("github-owners"))).toBe(false);
    expect(existsSync(vmFile("git-credentials"))).toBe(false);
  });

  test("Git keeps working after every file write when adding or removing owner rules", async () => {
    const github = { login: "octo", name: "Octo", email: "octo@example.test", token: "personal" };
    const githubOwners = [{ owner: "acme", login: "octo", token: "work" }];
    await prepareVm(box, "1.0.0", { github }, "first");
    const fill = (url: string) =>
      Bun.spawnSync(["bash", "-c", `. "${vmFile("env")}"; printf 'url=%s\\n\\n' '${url}' | git credential fill`], { env, cwd: dir }).stdout.toString().trim();

    const captureWrites = async (credentials: VmCredentials, fingerprint: string) => {
      let program = "";
      const recorder = {
        run: async (_command: string, options: { stdin?: string } = {}) => {
          program = options.stdin ?? "";
          return { ok: true, exitCode: 0, stdout: "", stderr: "", output: "" };
        },
      } as unknown as Box;
      await writeCredentials(recorder, credentials, fingerprint);
      const writes: { path: string; content: string }[] = [];
      for (const match of program.matchAll(/put '([^']+)' <<'VMBRIDGE_FILE'\n([A-Za-z0-9+/=\n]*)VMBRIDGE_FILE/g)) {
        writes.push({ path: match[1]!, content: local(Buffer.from(match[2]!, "base64").toString()) });
      }
      return writes;
    };

    // Replay upgrading from an older `store` gitconfig + URL git-credentials file: zero gap on every write.
    writeFileSync(vmFile("gitconfig"), `[credential "https://github.com"]\n\thelper =\n\thelper = store --file ${vmFile("git-credentials")}\n`);
    writeFileSync(vmFile("git-credentials"), "https://octo:personal@github.com\n");
    rmSync(vmFile("github-owners"), { force: true });
    expect(fill("https://github.com/octo/app")).toContain("password=personal");
    const upgradeWrites = await captureWrites({ github }, "upgraded");
    for (const write of upgradeWrites) {
      writeFileSync(local(write.path), write.content);
      expect(fill("https://github.com/octo/app")).toContain("password=personal");
    }

    const addWrites = await captureWrites({ github, githubOwners }, "second");
    const paths = addWrites.map((entry) => entry.path);
    expect(paths.indexOf("/workspace/.vmbridge/github-owners")).toBeLessThan(paths.indexOf("/workspace/.vmbridge/gitconfig"));
    expect(paths.indexOf("/workspace/.vmbridge/git-credentials")).toBeLessThan(paths.indexOf("/workspace/.vmbridge/gitconfig"));
    for (const write of addWrites) {
      writeFileSync(local(write.path), write.content);
      expect(fill("https://github.com/octo/app")).toContain("password=personal");
      expect(fill("https://github.com/acme/app")).toMatch(/password=(personal|work)/);
    }
    expect(fill("https://github.com/acme/app")).toContain("password=work");

    const removeWrites = await captureWrites({ github }, "third");
    for (const write of removeWrites) {
      writeFileSync(local(write.path), write.content);
      expect(fill("https://github.com/octo/app")).toContain("password=personal");
      expect(fill("https://github.com/acme/app")).toMatch(/password=(personal|work)/);
    }
    expect(fill("https://github.com/acme/app")).toContain("password=personal");
  });

  test("a running agent sees its first owner rule without reloading its environment, and rollback drops the token", async () => {
    const github = { login: "octo", name: "Octo", email: "octo@example.test", token: "personal" };
    env.GH_DOWNLOADS = "1";
    await prepareVm(box, "1.0.0", { github }, "first");
    writeFileSync(vmFile("gh/bin/gh"), '#!/bin/sh\necho "${GH_TOKEN:-$GITHUB_TOKEN}"\n');
    const originalEnv = readFileSync(vmFile("env"), "utf8");
    const run = (command: string) => Bun.spawnSync(["bash", "-c", originalEnv + command], { env, cwd: dir }).stdout.toString().trim();
    expect(run("gh pr list -R acme/app")).toBe("personal");
    await writeCredentials(box, { github, githubOwners: [{ owner: "acme", login: "octo", token: "work-secret" }] }, "second");
    expect(run("gh pr list -R acme/app")).toBe("work-secret");
    expect(run("printf 'url=https://github.com/acme/app\\n\\n' | git credential fill")).toContain("password=work-secret");
    for (const path of ["github-owners", "github-bin/gh", "env", "gitconfig"]) {
      expect(readFileSync(vmFile(path), "utf8")).not.toContain("work-secret");
    }
    // A pre-owner release knows only git-credentials. Its reconnect replaces or removes that file.
    writeFileSync(vmFile("git-credentials"), "https://octo:personal@github.com\n");
    expect(run("gh pr list -R acme/app")).toBe("personal");
  });

  test("the gh wrapper is executable at rename time, while credentials stay private", async () => {
    // Observe the temporary file immediately before publication, including on a live credential refresh.
    writeFileSync(join(dir, "bin", "mv"), `#!/bin/bash
case "$3" in
  */github-bin/gh) [ -x "$2" ] || exit 1 ;;
  */git-credentials) [ ! -x "$2" ] || exit 1 ;;
esac
exec /bin/mv "$@"
`, { mode: 0o755 });
    const credentials = { githubOwners: [{ owner: "acme", login: "octo", token: "work" }] };
    await prepareVm(box, "1.0.0", credentials, "first");
    await writeCredentials(box, credentials, "second");
    expect(statSync(vmFile("github-bin/gh")).mode & 0o777).toBe(0o700);
    expect(statSync(vmFile("git-credentials")).mode & 0o777).toBe(0o600);
  });

  test("switches OpenCode on in T3 with an OpenCode sign-in, keeping what the user set", async () => {
    const settings = () => JSON.parse(readFileSync(vmFile("t3/userdata/settings.json"), "utf8"));
    await prepareVm(box, "1.0.0", {}, "fingerprint");
    expect(existsSync(vmFile("t3/userdata/settings.json"))).toBe(false);

    await prepareVm(box, "1.0.0", { opencodeApiKey: "opencode-secret" }, "fingerprint");
    expect(settings()).toEqual({ providerInstances: { opencode: { driver: "opencode", enabled: true } } });

    // A VM whose user changed other settings, then switched OpenCode off in T3.
    const changed = { defaultThreadEnvMode: "worktree", providerInstances: { opencode: { driver: "opencode", enabled: false } } };
    writeFileSync(vmFile("t3/userdata/settings.json"), JSON.stringify(changed));
    await prepareVm(box, "1.0.0", { opencodeApiKey: "opencode-secret" }, "fingerprint");
    expect(settings()).toEqual(changed);

    // Other settings stay when OpenCode is switched on.
    writeFileSync(vmFile("t3/userdata/settings.json"), JSON.stringify({ defaultThreadEnvMode: "worktree" }));
    await prepareVm(box, "1.0.0", { opencodeApiKey: "opencode-secret" }, "fingerprint");
    expect(settings()).toEqual({ defaultThreadEnvMode: "worktree", providerInstances: { opencode: { driver: "opencode", enabled: true } } });
  });

  test("keeps a Codex sign-in the VM refreshed later than VM Bridge's, and hands it back", async () => {
    const auth = (refreshed: string) => JSON.stringify({ last_refresh: refreshed, tokens: { refresh_token: refreshed } });
    await prepareVm(box, "1.0.0", { codexAuthJson: auth("2026-01-01T00:00:00Z") }, "fingerprint");
    expect(readFileSync(vmFile("codex/auth.json"), "utf8")).toBe(auth("2026-01-01T00:00:00Z"));

    // Codex on the VM refreshed on its own.
    writeFileSync(vmFile("codex/auth.json"), auth("2026-01-02T00:00:00Z"));
    const kept = await prepareVm(box, "1.0.0", { codexAuthJson: auth("2026-01-01T00:00:00Z") }, "fingerprint");
    expect(kept.codexAuth).toBe(auth("2026-01-02T00:00:00Z"));
    expect(readFileSync(vmFile("codex/auth.json"), "utf8")).toBe(auth("2026-01-02T00:00:00Z"));

    // VM Bridge refreshed since: the VM gets its file.
    const replaced = await prepareVm(box, "1.0.0", { codexAuthJson: auth("2026-01-03T00:00:00Z") }, "fingerprint");
    expect(replaced.codexAuth).toBeNull();
    expect(readFileSync(vmFile("codex/auth.json"), "utf8")).toBe(auth("2026-01-03T00:00:00Z"));
    expect(readdirSync(vmFile("codex"))).toEqual(["auth.json"]);
  });

  /** What every command printed, with base64 words decoded too, as an encoded secret is still one. */
  const printed = () =>
    runs.flatMap(({ stdout, stderr }) => [stdout, stderr, ...`${stdout} ${stderr}`.split(/\s+/).map((word) => Buffer.from(word, "base64").toString())]).join("\n");

  test("a Codex sign-in the VM refreshed is never printed, as a provider may keep what commands print", async () => {
    const auth = (refreshed: string, token: string) => JSON.stringify({ last_refresh: refreshed, tokens: { refresh_token: token } });
    await prepareVm(box, "1.0.0", { codexAuthJson: auth("2026-01-01T00:00:00Z", "codex-old") }, "fingerprint");
    writeFileSync(vmFile("codex/auth.json"), auth("2026-01-02T00:00:00Z", "codex-secret"));
    const kept = await prepareVm(box, "1.0.0", { codexAuthJson: auth("2026-01-01T00:00:00Z", "codex-old") }, "fingerprint");

    expect(kept.codexAuth).toContain("codex-secret");
    expect(printed()).not.toContain("codex-secret");
  });

  test("a damaged Codex sign-in on the VM is replaced, and not quoted in an error", async () => {
    const ours = JSON.stringify({ last_refresh: "2026-01-01T00:00:00Z", tokens: { refresh_token: "ours" } });
    await prepareVm(box, "1.0.0", { codexAuthJson: ours }, "fingerprint");
    writeFileSync(vmFile("codex/auth.json"), '{"tokens":{"refresh_token":"codex-secret"}');
    const prepared = await prepareVm(box, "1.0.0", { codexAuthJson: ours }, "fingerprint");

    expect(prepared.codexAuth).toBeNull();
    expect(readFileSync(vmFile("codex/auth.json"), "utf8")).toBe(ours);
    expect(printed()).not.toContain("codex-secret");
  });

  test("a newer Codex sign-in that cannot be read fails the setup, as it may be another account's", async () => {
    const auth = (refreshed: string) => JSON.stringify({ last_refresh: refreshed });
    await prepareVm(box, "1.0.0", { codexAuthJson: auth("2026-01-01T00:00:00Z") }, "fingerprint");
    writeFileSync(vmFile("codex/auth.json"), auth("2026-01-02T00:00:00Z"));
    const unreadable = { ...box, files: { read: async () => Promise.reject(new Error("The download broke off.")) } } as unknown as Box;
    await expect(prepareVm(unreadable, "1.0.0", { codexAuthJson: auth("2026-01-01T00:00:00Z") }, "fingerprint")).rejects.toThrow("Codex sign-in");
  });

  test("a new T3 session token is never printed: it comes back in a file only the VM's user can read, then removed", async () => {
    t3Up = true;
    await prepareVm(box, "1.0.0", {}, "fingerprint");
    writeFileSync(join(dir, "bin", "t3"), "#!/bin/sh\necho t3-session-secret\n");
    const modes: number[] = [];
    const reading = {
      ...box,
      files: {
        read: async (path: string) => {
          if (path.includes("/t3-session-")) modes.push(statSync(local(path)).mode & 0o777);
          return readFileSync(local(path), "utf8");
        },
      },
    } as unknown as Box;
    const server = await startT3(reading, null);

    expect(server.token).toBe("t3-session-secret");
    expect(modes).toEqual([0o600]);
    expect(printed()).not.toContain("t3-session-secret");
    expect(readdirSync(vmFile("")).filter((name) => name.startsWith("t3-session-"))).toEqual([]);
  });
});
