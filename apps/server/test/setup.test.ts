import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import { chmodSync, copyFileSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, readlinkSync, renameSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Box } from "../src/providers/index.ts";
import agents from "../src/vm/agents/package.json" with { type: "json" };
import { clearCaches, partialClone, prepareBase, prepareVm, removeOldT3, settledRelease, setupStamp, startT3, t3Port, writeCredentials, writeGitHubTokens, type VmCredentials } from "../src/vm/runtime.ts";

// A curl that logs every URL and answers only GitHub CLI release downloads, with a fake gh of the asked version,
// and only when GH_DOWNLOADS is set, and nodejs.org from the folder NODE_DIST. Everything else fails, as GitHub's API
// does for anonymous calls from boxd.
const fakeCurl = `#!/bin/bash
for url; do :; done
echo "$url" >> "$CURL_LOG"
case "$url" in
  https://nodejs.org/dist/latest-v22.x/*) cat "\${NODE_DIST:-/missing}/\${url##*/}" 2>/dev/null || exit 22 ;;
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
// do not run, as npm leaves a package when the download of its native binary fails. It also notes the variables it got,
// and VM Bridge's files that hold a sign-in, as a package's install script could read them.
const fakeNpm = [
  "#!/bin/bash",
  'echo "$*" >> "$NPM_LOG"',
  'env >> "$NPM_LOG.env"',
  'grep -rl s3cr3t "$HOME/.vmbridge" >> "$NPM_LOG.saw"',
  "prefix=",
  "while [ $# -gt 0 ]; do",
  '  case "$1" in',
  '    --prefix) prefix="$2"; shift ;;',
  "    @openai/codex@*|@anthropic-ai/claude-code@*)",
  '      name=codex; [[ "$1" == @openai/codex@* ]] || name=claude',
  '      mkdir -p "$prefix/bin" "$prefix/lib/node_modules/${1%@*}"',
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
/** Runs when the fake T3 server is asked, before it answers. */
let onProbe: () => void;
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
  onProbe = () => {};
  runs = [];
  t3 = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch: () => (onProbe(), t3Up ? Response.json({ orchestrationProtocolVersion: 2 }) : new Response(null, { status: 503 })),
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

const claudePackage = `@anthropic-ai/claude-code@${agents.dependencies["@anthropic-ai/claude-code"]}`;

const log = (name: string) => (existsSync(join(dir, name)) ? readFileSync(join(dir, name), "utf8").trim().split("\n") : []);
const vmFile = (path: string) => join(dir, ".vmbridge", path);

describe("the T3 release VMs take on their own", () => {
  const now = Date.parse("2026-12-24T12:00:00Z");
  /** A registry answer, given each version's age in days. */
  const released = (latest: string, ages: Record<string, number>, deprecated?: string) => ({
    "dist-tags": { latest },
    time: Object.fromEntries(Object.entries(ages).map(([version, days]) => [version, new Date(now - days * 24 * 60 * 60_000).toISOString()])),
    versions: Object.fromEntries(Object.keys(ages).map((version) => [version, version === deprecated ? { deprecated: "Broken." } : {}])),
  });

  test("is the newest one that has been out for 3 days", () => {
    expect(settledRelease(released("0.1.10", { "0.1.8": 20, "0.1.9": 3, "0.1.10": 2.9 }), now)).toBe("0.1.9");
    expect(settledRelease(released("0.1.10", { "0.1.8": 20, "0.1.9": 6, "0.1.10": 3 }), now)).toBe("0.1.10");
  });

  test("is never a nightly, a deprecated release, or one npm's latest tag was moved back from", () => {
    expect(settledRelease(released("0.1.9", { "0.1.9": 9, "0.1.10-nightly.1": 5 }), now)).toBe("0.1.9");
    expect(settledRelease(released("0.1.10", { "0.1.9": 9, "0.1.10": 5 }, "0.1.10"), now)).toBe("0.1.9");
    expect(settledRelease(released("0.1.9", { "0.1.9": 9, "0.1.10": 5 }), now)).toBe("0.1.9");
  });

  test("is never one npm has no date for, or has removed", () => {
    const removed = released("0.1.10", { "0.1.8": 20, "0.1.9": 9, "0.1.10": 5 });
    delete (removed.versions as Record<string, object>)["0.1.10"];
    delete removed.time["0.1.9"];
    expect(settledRelease(removed, now)).toBe("0.1.8");
    expect(() => settledRelease(released("0.1.10", { "0.1.10": 1 }), now)).toThrow("3 days old");
  });
});

describe("VM setup", () => {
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
    expect(installs()).toEqual([expect.stringMatching(/ t3@1\.0\.0$/), expect.stringMatching(new RegExp(` ${claudePackage}$`))]);
    expect(readFileSync(vmFile("setup-stamp"), "utf8")).toBe(setupStamp("1.0.0"));

    await prepareVm(box, "1.0.0", {}, "fingerprint");
    expect(installs()).toHaveLength(2);
    expect(log("curl.log")).toHaveLength(1);

    await prepareVm(box, "1.0.1", {}, "fingerprint");
    // Claude Code went in with the first setup and still runs, so only T3 is installed.
    expect(installs().slice(2)).toEqual([expect.stringMatching(/ t3@1\.0\.1$/)]);
    expect(readFileSync(vmFile("setup-stamp"), "utf8")).toBe(setupStamp("1.0.1"));
  });

  test("installs on a new VM find no sign-in, neither in their variables nor in a file", async () => {
    const credentials: VmCredentials = {
      github: { token: "s3cr3t-github", login: "octo", name: "Octo Cat", email: "octo@example.test" },
      codexAuthJson: '{"tokens":"s3cr3t-codex"}',
      claudeOAuthToken: "s3cr3t-claude",
      opencodeApiKey: "s3cr3t-opencode",
      env: { DATABASE_URL: "s3cr3t-dashboard" },
    };
    // The shell that starts setup can hold an earlier set, as login shells read the env file.
    Object.assign(env, { GH_TOKEN: "s3cr3t-shell", DATABASE_URL: "s3cr3t-shell", IMAGE_NODE_HOME: "/opt/node" });
    // OpenCode's CLI installs in the background, past the point where the sign-ins are written.
    writeFileSync(join(dir, "bin", "setsid"), "#!/bin/sh\n", { mode: 0o755 });
    await prepareVm(box, "1.0.0", credentials, "fingerprint");

    expect(log("npm.log").map((line) => line.replace(/^.* /, ""))).toEqual(["t3@1.0.0", claudePackage, `opencode-ai@${agents.dependencies["opencode-ai"]}`]);
    const seen = readFileSync(join(dir, "npm.log.env"), "utf8");
    expect(seen).not.toContain("s3cr3t");
    expect(readFileSync(join(dir, "npm.log.saw"), "utf8")).toBe("");
    // The image's own variables stay, as its Node may need them.
    expect(seen).toContain("IMAGE_NODE_HOME=/opt/node");
    // The agents still get theirs.
    expect(readFileSync(vmFile("env"), "utf8")).toContain("export DATABASE_URL='s3cr3t-dashboard'");
    expect(readFileSync(vmFile("codex/auth.json"), "utf8")).toContain("s3cr3t-codex");
  });

  describe("on an image with an old Node", () => {
    const name = `node-v22.99.0-linux-${process.arch === "arm64" ? "arm64" : "x64"}.tar.gz`;

    /** nodejs.org with one release, whose Node hands over to this machine's. */
    function publishNode() {
      const real = readlinkSync(join(dir, "bin", "node"));
      env.NODE_DIST = join(dir, "node-dist");
      mkdirSync(env.NODE_DIST);
      mkdirSync(join(dir, "release", "node", "bin"), { recursive: true });
      writeFileSync(join(dir, "release", "node", "bin", "node"), `#!/bin/sh\nexec "${real}" "$@"\n`, { mode: 0o755 });
      expect(Bun.spawnSync(["tar", "-czf", join(env.NODE_DIST, name), "-C", join(dir, "release"), "node"]).exitCode).toBe(0);
      const hash = new Bun.CryptoHasher("sha256").update(readFileSync(join(env.NODE_DIST, name))).digest("hex");
      const others = [`${"0".repeat(64)}  ${name.replace(".tar.gz", "-musl.tar.gz")}`, `${"1".repeat(64)}  node-v22.99.0.tar.gz`];
      writeFileSync(join(env.NODE_DIST, "SHASUMS256.txt"), `${others[0]}\n${hash}  ${name}\n${others[1]}\n`);
      rmSync(join(dir, "bin", "node"));
      writeFileSync(join(dir, "bin", "node"), "#!/bin/sh\nexit 1\n", { mode: 0o755 });
    }

    test("installs Node when the download matches its published hash", async () => {
      publishNode();
      await prepareVm(box, "1.0.0", {}, "fingerprint");
      expect(existsSync(vmFile("node/bin/node"))).toBe(true);
      expect(readFileSync(vmFile("setup-stamp"), "utf8")).toBe(setupStamp("1.0.0"));
      expect(readdirSync(vmFile("")).filter((entry) => entry.startsWith("node."))).toEqual([]);
    });

    test("stops before anything is installed when the download does not match", async () => {
      publishNode();
      writeFileSync(join(env.NODE_DIST!, name), "another file");
      await expect(prepareVm(box, "1.0.0", {}, "fingerprint")).rejects.toThrow("does not match its published hash");
      expect(readdirSync(vmFile("")).filter((entry) => entry.startsWith("node"))).toEqual([]);
      expect(log("npm.log")).toEqual([]);
    });
  });

  test("agent CLIs are pinned to exact versions, and one already on the VM is left as it is", async () => {
    // A range would let npm pick a release nobody here has seen.
    for (const version of Object.values(agents.dependencies)) expect(version).toMatch(/^\d+\.\d+\.\d+$/);

    // Newer than the pin, as after an update from T3.
    const newer = '#!/bin/sh\necho "999.0.0 (Claude Code)"\n';
    mkdirSync(vmFile("npm/bin"), { recursive: true });
    writeFileSync(vmFile("npm/bin/claude"), newer, { mode: 0o755 });
    await prepareVm(box, "1.0.0", {}, "fingerprint");
    expect(log("npm.log").filter((line) => line.includes("claude-code@"))).toEqual([]);
    expect(readFileSync(vmFile("npm/bin/claude"), "utf8")).toBe(newer);
  });

  test("T3's runtime downloads while npm installs the agent CLIs, and setup waits for both", async () => {
    // A launcher that takes a moment to download, and an npm that notes when it runs. Each writes to the same log.
    writeFileSync(join(dir, "bin", "t3"), '#!/bin/sh\necho "t3 start" >> "$NPM_LOG"; sleep 1; echo "t3 done" >> "$NPM_LOG"\n');
    await prepareVm(box, "1.0.0", {}, "fingerprint");
    const order = log("npm.log").filter((line) => !line.includes("@opencode/cli@")).map((line) => line.replace(/^install .* /, "npm "));
    expect(order.toSorted()).toEqual([`npm ${claudePackage}`, "npm t3@1.0.0", "t3 done", "t3 start"]);
    // The download starts once T3 is installed, and the agents' install starts before it ends.
    expect(order.indexOf("npm t3@1.0.0")).toBeLessThan(order.indexOf("t3 start"));
    expect(order.indexOf(`npm ${claudePackage}`)).toBeLessThan(order.indexOf("t3 done"));
    expect(readFileSync(vmFile("setup-stamp"), "utf8")).toBe(setupStamp("1.0.0"));
  }, 15_000);

  test("an agent CLI npm left without its binary is installed again, and setup fails if it still does not run", async () => {
    const claudeInstalls = () => log("npm.log").filter((line) => line.endsWith(` ${claudePackage}`));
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
    expect(runs.at(-1)!.stderr).toContain(`${claudePackage} installed but does not run, twice.`);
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
    // A whole checkout, and one whose other branches were still being fetched.
    for (const name of ["web", "app"]) mkdirSync(join(dir, name, ".git"), { recursive: true });
    writeFileSync(join(dir, "app", partialClone), "");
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
      partialClones: ["/workspace/app"],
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
    // Explicit gh-resolved overrides the upstream fallback.
    run("git config remote.origin.gh-resolved base");
    expect(run("gh pr list")).toBe("personal");
    run("git config --unset remote.origin.gh-resolved");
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
  }, 15_000);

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

  test("with a GitHub App, git and gh use the current token of the repository's owner, read on each run", async () => {
    const github = { login: "octo", name: "Octo", email: "octo@example.test" };
    env.GH_DOWNLOADS = "1";
    await prepareVm(box, "1.0.0", { github, githubTokens: [{ owner: "octo", token: "own-1" }, { owner: "acme", token: "work-1" }] }, "first");
    writeFileSync(vmFile("gh/bin/gh"), '#!/bin/sh\necho "$GH_TOKEN"\n');
    const atStart = readFileSync(vmFile("env"), "utf8");
    // As an agent that started with that environment, whatever VM Bridge writes later.
    const run = (command: string) => Bun.spawnSync(["bash", "-c", `${atStart}\n${command}`], { env, cwd: dir }).stdout.toString().trim();
    const password = (url: string) => /^password=(.*)$/m.exec(run(`printf 'url=%s\\n\\n' '${url}' | git credential fill 2>/dev/null`))?.[1];
    expect(run('echo "[$GH_TOKEN$GITHUB_TOKEN]"')).toBe("[]");
    expect(password("https://github.com/AcMe/app.git")).toBe("work-1");
    expect(password("https://github.com/octo/app")).toBe("own-1");
    // Without a token for it, git goes on without one, and only github.com ever gets one.
    expect(password("https://github.com/acme-tools/app")).toBeUndefined();
    expect(password("https://github.com.example/acme/app")).toBeUndefined();

    run("git init -q . && git remote add origin git@github.com:ACME/app.git");
    const used = {
      "gh pr list": "work-1",
      "gh pr create --title octo/app --body x": "work-1",
      "gh pr list -R octo/app": "own-1",
      "gh pr view 3 --repo=octo/app": "own-1",
      "GH_REPO=octo/app gh pr list": "own-1",
      "gh api repos/octo/app/pulls": "own-1",
      "gh api -X GET /orgs/ACME/members": "work-1",
      "gh pr view https://github.com/octo/app/pull/1": "own-1",
      "gh repo view --branch fix/login octo/app": "own-1",
      "gh pr view fix/login": "work-1",
      // Another account's public repository: any token reads it.
      "cd / && gh repo view cli/cli": "own-1",
      "GH_TOKEN=mine gh pr list": "mine",
    };
    for (const [command, token] of Object.entries(used)) expect([command, run(command)]).toEqual([command, token]);
    run("git remote add upstream https://github.com/octo/app.git && git config remote.upstream.gh-resolved base");
    expect(run("gh pr list")).toBe("own-1");

    // An hour later: nothing restarts, and the next command has the new token.
    await writeGitHubTokens(box, [{ owner: "octo", token: "own-2" }, { owner: "acme", token: "work-2" }]);
    expect([password("https://github.com/acme/app"), run("gh pr list -R acme/app")]).toEqual(["work-2", "work-2"]);
    for (const file of ["env", "gitconfig", "github-owners", "github-bin/gh"]) expect(readFileSync(vmFile(file), "utf8")).not.toMatch(/own-|work-/);
    expect([statSync(vmFile("git-credentials")).mode & 0o777, statSync(vmFile("github-bin/gh")).mode & 0o777]).toEqual([0o600, 0o700]);
  });

  test("a saved token stands in for owners the app does not reach, and is all that is left once the app is gone", async () => {
    const github = { login: "octo", name: "Octo", email: "octo@example.test" };
    env.GH_DOWNLOADS = "1";
    await prepareVm(box, "1.0.0", { github: { ...github, token: "saved" } }, "first");
    writeFileSync(vmFile("gh/bin/gh"), '#!/bin/sh\necho "$GH_TOKEN"\n');
    const run = (command: string) => Bun.spawnSync(["bash", "-c", `. "${vmFile("env")}"; ${command}`], { env, cwd: dir }).stdout.toString().trim();
    const password = (url: string) => /^password=(.*)$/m.exec(run(`printf 'url=%s\\n\\n' '${url}' | git credential fill 2>/dev/null`))?.[1];
    expect([password("https://github.com/acme/app"), run("gh pr list")]).toEqual(["saved", "saved"]);

    await writeCredentials(box, { github, githubTokens: [{ owner: "octo", token: "hour" }, { owner: "*", token: "saved" }] }, "second");
    expect([password("https://github.com/octo/app"), password("https://github.com/acme/app")]).toEqual(["hour", "saved"]);
    expect([run("gh pr list -R octo/app"), run("gh pr list -R acme/app")]).toEqual(["hour", "saved"]);

    await writeCredentials(box, { github: { ...github, token: "saved" } }, "third");
    expect([password("https://github.com/octo/app"), run("gh pr list -R octo/app")]).toEqual(["saved", "saved"]);
    expect(readFileSync(vmFile("git-credentials"), "utf8")).not.toContain("hour");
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

    // A VM that still has the refresh token of the sign-in VM Bridge holds, from before it stopped sending it, loses it.
    writeFileSync(vmFile("codex/auth.json"), auth("2026-01-02T00:00:00Z"));
    const stripped = JSON.stringify({ last_refresh: "2026-01-02T00:00:00Z", tokens: { refresh_token: "" } });
    expect((await prepareVm(box, "1.0.0", { codexAuthJson: stripped }, "fingerprint")).codexAuth).toBeNull();
    expect(readFileSync(vmFile("codex/auth.json"), "utf8")).toBe(stripped);

    // VM Bridge refreshed since: the VM gets its file.
    const replaced = await prepareVm(box, "1.0.0", { codexAuthJson: auth("2026-01-03T00:00:00Z") }, "fingerprint");
    expect(replaced.codexAuth).toBeNull();
    expect(readFileSync(vmFile("codex/auth.json"), "utf8")).toBe(auth("2026-01-03T00:00:00Z"));
    expect(readdirSync(vmFile("codex"))).toEqual(["auth.json"]);
  });

  test("npm's cache for VM Bridge's installs is its own, and goes once they are done", async () => {
    // An npm that fills the cache it is told to use, as the real one does.
    const npm = readFileSync(join(dir, "bin", "npm"), "utf8");
    writeFileSync(join(dir, "bin", "npm"), npm.replace("  shift\n", '  [ "$1" != --cache ] || { mkdir -p "$2"; echo package > "$2/file"; }\n  shift\n'));
    await prepareVm(box, "1.0.0", { opencodeApiKey: "opencode-secret" }, "fingerprint");
    const installs = log("npm.log");
    expect(installs.length).toBeGreaterThan(2);
    for (const line of installs) expect(line).toContain(` --cache ${vmFile("")}`);
    expect(existsSync(vmFile("npm-cache"))).toBe(false);
  });

  test("clearing the caches leaves the user's own npm cache and everything else", async () => {
    await prepareVm(box, "1.0.0", {}, "fingerprint");
    for (const folder of [".npm/_cacache", ".vmbridge/npm-cache/_cacache", ".vmbridge/opencode/npm-cache/_cacache", ".vmbridge/opencode/v2/data"]) {
      mkdirSync(join(dir, folder), { recursive: true });
    }
    const before = readdirSync(vmFile("")).filter((name) => name !== "npm-cache").toSorted();
    await box.run(clearCaches);
    expect(readdirSync(vmFile("")).toSorted()).toEqual(before);
    expect(existsSync(vmFile("opencode/npm-cache"))).toBe(false);
    expect(existsSync(vmFile("opencode/v2/data"))).toBe(true);
    expect(existsSync(join(dir, ".npm/_cacache"))).toBe(true);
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

  test("a T3 server that takes over while VM Bridge asks is reported with its own sign-ins and version", async () => {
    t3Up = true;
    await prepareVm(box, "1.0.0", {}, "fingerprint");
    const record = (credentials: string, version: string) => {
      writeFileSync(vmFile("t3/credentials"), credentials);
      writeFileSync(vmFile("t3/version"), version);
    };
    mkdirSync(vmFile("t3"), { recursive: true });
    record("old", "0.9.0");
    // As the start script does: it records both, then its server answers.
    onProbe = () => record("new", "1.0.0");
    expect(await startT3(box, "token")).toMatchObject({ credentials: "new", version: "1.0.0" });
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

describe("old T3 versions", () => {
  const versions = () => vmFile("t3-home/runtime/versions");
  const kept = () => readdirSync(versions()).toSorted();
  /** A version as T3's launcher leaves it, with a program that can run from it. */
  const install = (version: string, { marker = version as string | null } = {}) => {
    const folder = join(versions(), version);
    mkdirSync(folder, { recursive: true });
    copyFileSync("/bin/sleep", join(folder, "t3"));
    chmodSync(join(folder, "t3"), 0o755);
    if (marker !== null) writeFileSync(join(folder, ".install-complete"), `${marker}\n`);
    return folder;
  };
  const npmHas = (version: string) => {
    mkdirSync(vmFile("npm/lib/node_modules/t3"), { recursive: true });
    writeFileSync(vmFile("npm/lib/node_modules/t3/package.json"), JSON.stringify({ version }));
  };
  const remove = () => Bun.spawnSync(["bash", "-c", local(removeOldT3)], { env }).exitCode;

  test("go, except the one npm installed and one a process still runs from", () => {
    for (const version of ["1.0.0", "1.1.0", "1.2.0", "1.3.0"]) install(version);
    npmHas("1.3.0");
    const running = Bun.spawn([join(versions(), "1.1.0", "t3"), "60"]);
    const inside = Bun.spawn(["/bin/sleep", "60"], { cwd: join(versions(), "1.2.0") });
    try {
      expect(remove()).toBe(0);
      expect(kept()).toEqual(["1.1.0", "1.2.0", "1.3.0"]);
    } finally {
      running.kill();
      inside.kill();
    }
  });

  test("a removal cut short is finished by the next one", () => {
    install("1.0.0");
    install(".pruned-1.0.0", { marker: "1.0.0" });
    install("1.1.0");
    npmHas("1.1.0");
    expect(remove()).toBe(0);
    expect(kept()).toEqual(["1.1.0"]);
  });

  test("leaves everything that is not a finished T3 version", () => {
    npmHas("1.1.0");
    install("1.1.0");
    // A download under way, a folder and a file of someone's, and a version whose marker names another.
    install("1.2.0.staging-abc", { marker: null });
    install("1.0.0", { marker: null });
    install("notes", { marker: "1.0.0" });
    writeFileSync(join(versions(), "file"), "");
    // A link to a version installed elsewhere.
    const elsewhere = join(dir, "elsewhere", "0.9.0");
    mkdirSync(elsewhere, { recursive: true });
    writeFileSync(join(elsewhere, ".install-complete"), "0.9.0\n");
    symlinkSync(elsewhere, join(versions(), "0.9.0"));
    const before = kept();
    expect(remove()).toBe(0);
    expect(kept()).toEqual(before);
    expect(existsSync(join(elsewhere, ".install-complete"))).toBe(true);
  });

  test("nothing goes when the installed version is unknown, T3's own installer runs there, or the folder is a link", () => {
    install("1.0.0");
    install("1.1.0");
    expect(remove()).not.toBe(0);
    npmHas("1.1.0");
    writeFileSync(vmFile("t3-home/runtime/launchers"), "/usr/local/bin/t3\n");
    expect(remove()).toBe(0);
    expect(kept()).toEqual(["1.0.0", "1.1.0"]);

    // The user's own T3 home in place of VM Bridge's.
    rmSync(vmFile("t3-home/runtime/launchers"));
    renameSync(vmFile("t3-home"), join(dir, "own"));
    symlinkSync(join(dir, "own"), vmFile("t3-home"));
    expect(remove()).not.toBe(0);
    expect(kept()).toEqual(["1.0.0", "1.1.0"]);
  });

  test("T3 starts right away, and the clean-up does not hold its output open", async () => {
    await prepareVm(box, "1.1.0", {}, "fingerprint");
    install("1.0.0");
    install("1.1.0");
    npmHas("1.1.0");
    writeFileSync(join(dir, "bin", "t3"), '#!/bin/sh\necho "started $*"\n');
    // Its wait before cleaning up, cut short.
    writeFileSync(join(dir, "bin", "sleep"), "#!/bin/sh\nexec /bin/sleep 1\n");
    chmodSync(join(dir, "bin", "sleep"), 0o755);
    const { stdout } = Bun.spawnSync(["bash", vmFile("start-t3.sh")], { env });
    expect(stdout.toString()).toStartWith("started --base-dir ");
    expect(kept()).toEqual(["1.0.0", "1.1.0"]);
    for (let i = 0; i < 200 && kept().length > 1; i++) await Bun.sleep(50);
    expect(kept()).toEqual(["1.1.0"]);
  }, 15_000);
});

describe("T3's browser in a base snapshot", () => {
  const archive = "the browser's archive";
  const tools = () => vmFile("t3/tools/chrome-headless-shell");
  const executable = (name: string, text: string) => {
    writeFileSync(join(dir, "bin", name), text);
    chmodSync(join(dir, "bin", name), 0o755);
  };
  const base = { ...box, start: async () => void (t3Up = true), process: () => ({ stop: async () => {} }) } as unknown as Box;

  /** Everything the step uses from outside, faked: T3's program, the download, the unpacker, the user and sudo. */
  function fakes({ user = 1000, sum = new Bun.CryptoHasher("sha256").update(archive).digest("hex"), download = `printf %s "${archive}" > "$out"`, sudo = 0 } = {}) {
    mkdirSync(vmFile("t3-home/runtime/versions/1.0.0"), { recursive: true });
    writeFileSync(vmFile("t3-home/runtime/versions/1.0.0/t3"), `\0const v="158.0.8127.88",sums={linux64:"${sum}"}\0`);
    mkdirSync(vmFile("npm/lib/node_modules/t3"), { recursive: true });
    writeFileSync(vmFile("npm/lib/node_modules/t3/package.json"), '{"version":"1.0.0"}');
    // Set up already, as the tests above cover that.
    writeFileSync(vmFile("setup-stamp"), setupStamp("1.0.0"));
    executable("id", `#!/bin/sh\necho ${user}\n`);
    executable("uname", "#!/bin/sh\necho x86_64\n");
    // The real one waits for everything this machine has to write.
    executable("sync", "#!/bin/sh\n");
    executable("sudo", `#!/bin/sh\necho "$*" >> "${dir}/sudo.log"\nexit ${sudo}\n`);
    executable("curl", `#!/bin/bash\nwhile [ $# -gt 1 ]; do [ "$1" != -o ] || out="$2"; shift; done\necho "$1" >> "$CURL_LOG"\ncase "$1" in *chrome-for-testing*) ${download} ;; *) exit 22 ;; esac\n`);
    // `npm exec ... -- extract-zip <archive> <folder>`; anything else as before.
    const npm = readFileSync(join(dir, "bin", "npm"), "utf8");
    executable("npm", npm.replace("#!/bin/bash\n", `#!/bin/bash\nif [ "$1" = exec ]; then out="\${@: -1}/chrome-headless-shell-linux64"; mkdir -p "$out"; echo browser > "$out/chrome-headless-shell"; exit 0; fi\n`));
  }
  const build = async () => {
    const errors = spyOn(console, "error").mockImplementation(() => {});
    try {
      await prepareBase(base, "1.0.0");
      return errors.mock.calls.map(([line]) => String(line));
    } finally {
      errors.mockRestore();
    }
  };
  /** T3 wrote its data while it ran, which no VM made from the base may get. */
  const t3Data = () => {
    mkdirSync(vmFile("t3/userdata"), { recursive: true });
    writeFileSync(vmFile("t3/userdata/state.sqlite"), "");
    writeFileSync(vmFile("t3/credentials"), "");
  };

  test("is there, set up, and all that stays of T3's data", async () => {
    fakes();
    t3Data();
    expect(await build()).toEqual([]);
    expect(readdirSync(vmFile("t3"))).toEqual(["tools"]);
    expect(readdirSync(join(tools(), "linux64"))).toEqual(["158.0.8127.88"]);
    expect(readFileSync(join(tools(), "linux64/158.0.8127.88/chrome-headless-shell"), "utf8")).toBe("browser\n");
    expect(log("sudo.log")).toEqual([`-n ${vmFile("t3-home/runtime/versions/1.0.0/t3")} browser setup --base-dir ${vmFile("t3")}`]);
    expect(existsSync(vmFile("env"))).toBe(false);
  });

  test.each([
    ["a download that fails", { download: "exit 28" }, []],
    ["another file than T3 expects", { sum: "0".repeat(64) }, []],
    ["a VM without sudo", { sudo: 1 }, ["158.0.8127.88"]],
  ])("%s leaves the base good, and is logged", async (_, options, kept) => {
    fakes(options);
    t3Data();
    const errors = await build();
    expect(errors).toEqual([expect.stringContaining("T3's browser is not ready in the base snapshot")]);
    expect(readdirSync(vmFile("t3"))).toEqual(["tools"]);
    // Nor a half download, which every VM made from the base would carry.
    expect(readdirSync(join(tools(), "linux64"))).toEqual(kept);
    expect(existsSync(vmFile("env"))).toBe(false);
    expect(readFileSync(vmFile("setup-stamp"), "utf8")).toBe(setupStamp("1.0.0"));
  });

  test("is left out where commands run as root, as T3 does not start it there", async () => {
    fakes({ user: 0 });
    expect(await build()).toEqual([]);
    expect(log("curl.log").filter((url) => url.includes("chrome"))).toEqual([]);
    expect(existsSync(vmFile("t3/tools"))).toBe(false);
  });
});
