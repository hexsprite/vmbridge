import { afterAll, afterEach, beforeAll, beforeEach, expect, test } from "bun:test";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { connect, createServer, type AddressInfo, type Server } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Box } from "../src/providers/index.ts";
import { cloneProgram } from "../src/vm/runtime.ts";
import { outdatedNote, saveCheckout, takeCheckout, warmCheckout } from "../src/vm/saved-checkout.ts";

/** Installing packages uses the setup script's runner, which needs Linux's own tools. */
const onLinux = test.skipIf(!["setsid", "flock", "pkill"].every((tool) => Bun.which(tool, { PATH: "/usr/bin:/bin" })));

const token = "ghp_TheTokenThatMustNotStay";
const init = { repo: "acme/app", name: "Acme/app", script: "" };
const url = "https://github.com/Acme/app.git";

/** GitHub: serves the repositories in `<dir>/github` as github.com over HTTPS, to whoever has the token. */
let github: ReturnType<typeof Bun.serve>;
/** Takes git's connections to github.com there. */
let proxy: Server;
let certificate: string;
let dir: string;
let env: Record<string, string>;

beforeAll(() => {
  certificate = mkdtempSync(join(tmpdir(), "vmbridge-cert-"));
  const made = Bun.spawnSync(["openssl", "req", "-x509", "-newkey", "rsa:2048", "-nodes", "-days", "1", "-subj", "/CN=github.com", "-addext", "subjectAltName=DNS:github.com", "-keyout", `${certificate}/key`, "-out", `${certificate}/cert`]);
  if (!made.success) throw new Error(made.stderr.toString());
  github = Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    tls: { cert: Bun.file(`${certificate}/cert`), key: Bun.file(`${certificate}/key`) },
    async fetch(request) {
      const password = atob(request.headers.get("authorization")?.replace("Basic ", "") ?? "").split(":")[1];
      if (password !== token) return new Response("Sign in.", { status: 401, headers: { "www-authenticate": 'Basic realm="GitHub"' } });
      const { pathname, search } = new URL(request.url);
      const backend = Bun.spawn(["git", "http-backend"], {
        stdin: await request.bytes(),
        env: {
          PATH: "/usr/bin:/bin",
          GIT_PROJECT_ROOT: `${dir}/github`,
          GIT_HTTP_EXPORT_ALL: "1",
          PATH_INFO: pathname.toLowerCase(),
          QUERY_STRING: search.slice(1),
          REQUEST_METHOD: request.method,
          CONTENT_TYPE: request.headers.get("content-type") ?? "",
          HTTP_CONTENT_ENCODING: request.headers.get("content-encoding") ?? "",
          GIT_PROTOCOL: request.headers.get("git-protocol") ?? "",
        },
      });
      const answer = Buffer.from(await new Response(backend.stdout).arrayBuffer());
      const end = answer.indexOf("\r\n\r\n");
      const headers = new Headers(answer.subarray(0, end).toString().split("\r\n").map((line) => line.split(": ") as [string, string]));
      return new Response(answer.subarray(end + 4), { status: Number(headers.get("status")?.split(" ")[0] ?? 200), headers });
    },
  });
  proxy = createServer((socket) => {
    socket.on("error", () => {});
    socket.once("data", () => {
      const upstream = connect(github.port!, "127.0.0.1", () => {
        socket.write("HTTP/1.1 200 OK\r\n\r\n");
        socket.pipe(upstream).pipe(socket);
      });
      upstream.on("error", () => socket.destroy());
    });
  }).listen(0, "127.0.0.1");
});
afterAll(() => {
  void github.stop(true);
  proxy.close();
  rmSync(certificate, { recursive: true, force: true });
});

/** The VM's /workspace, moved into the temporary folder. */
const local = (text: string) => text.replaceAll("/workspace", `${dir}/vm`);

/** The VM the snapshot is made from. Its commands run here in bash, with their files moved into `dir` too. */
const box = {
  run: async (command: string, options: { stdin?: string } = {}) => {
    const stdin = local(options.stdin ?? "").replace(
      /(<<'VMBRIDGE_FILE'\n)([A-Za-z0-9+/=\n]*)(VMBRIDGE_FILE)/g,
      (_, start: string, data: string, end: string) => `${start}${Buffer.from(local(Buffer.from(data, "base64").toString())).toString("base64")}\n${end}`,
    );
    const run = Bun.spawn(["bash", "-c", command], { stdin: Buffer.from(stdin), env, stdout: "pipe", stderr: "pipe" });
    const [stdout, stderr, exitCode] = await Promise.all([new Response(run.stdout).text(), new Response(run.stderr).text(), run.exited]);
    return { ok: exitCode === 0, exitCode, stdout, stderr, output: stdout + stderr };
  },
} as unknown as Box;

async function sh(command: string) {
  const run = Bun.spawn(["sh", "-c", command], { env, stdout: "pipe", stderr: "pipe" });
  const [stdout, stderr, exitCode] = await Promise.all([new Response(run.stdout).text(), new Response(run.stderr).text(), run.exited]);
  if (exitCode !== 0) throw new Error(stderr);
  return stdout.trim();
}

const app = (path = "") => join(dir, "vm/app", path);
const note = () => join(dir, "vm/.vmbridge/saved-checkout");
const git = (command: string) => sh(`git -C ${app()} ${command}`);

/** Commits files to a repository on GitHub, as someone else would. */
async function push(files: Record<string, string>, { repo = "acme/app", branch = "main" } = {}) {
  const work = join(dir, "work", repo);
  if (!existsSync(work)) {
    await sh(`git init -q --bare -b main ${dir}/github/${repo}.git && git init -q -b main ${work} && git -C ${work} remote add origin ${dir}/github/${repo}.git`);
  }
  for (const [path, text] of Object.entries(files)) writeFileSync(join(work, path), text);
  await sh(`cd ${work} && git checkout -q -B ${branch} && git add . && git -c user.name=t -c user.email=t@t commit -q -m "${Object.keys(files).join(" ")}" && git push -q origin ${branch}`);
  return sh(`git -C ${work} rev-parse HEAD`);
}

/** What `Fleet.clone` runs, on a VM signed in to GitHub. */
const place = async (repo = "acme/app", from = url, branch: string | null = null) => {
  writeFileSync(join(dir, "signed-in"), `https://me:${token}@github.com\n`);
  return sh(local(`set -eu\n${takeCheckout(repo, from, "/workspace/app", branch)}\n${cloneProgram(from, "/workspace/app", branch, "/workspace/.vmbridge/staging")}`));
};

beforeEach(async () => {
  dir = mkdtempSync(join(tmpdir(), "vmbridge-saved-"));
  env = { PATH: `/usr/bin:/bin:${dir}/bin`, HOME: join(dir, "vm/home"), TMPDIR: join(dir, "vm/tmp") };
  for (const folder of ["vm/home", "vm/tmp", "vm/.vmbridge/npm/bin", "github", "work", "bin"]) mkdirSync(join(dir, folder), { recursive: true });
  symlinkSync(Bun.which("node")!, join(dir, "bin/node"));
  writeFileSync(join(dir, "vm/.vmbridge/env"), "export GIT_TERMINAL_PROMPT=0\n");
  writeFileSync(
    join(dir, "vm/home/.gitconfig"),
    // Reaches the server above. An image, or a setup script, may have git store every sign-in it uses.
    `[http]\n\tproxy = http://127.0.0.1:${(proxy.address() as AddressInfo).port}\n\tsslCAInfo = ${certificate}/cert\n[credential]\n\thelper = store\n\thelper = store --file ${dir}/signed-in\n`,
  );
  // Installs one package, and does to the checkout what real packages do: hooks, a changed file and a new one.
  writeFileSync(
    join(dir, "vm/.vmbridge/npm/bin/bun"),
    `#!/bin/sh\nenv > ~/install-env\n[ ! -f broken ] || { echo "error: package gone" >&2; exit 1; }\nmkdir -p node_modules/pkg ~/.bun/cache hooks\ntouch node_modules/pkg/index.js ~/.bun/cache/pkg stray\necho changed >> README.md\nprintf '#!/bin/sh\\nexit 1\\n' > hooks/post-checkout\nchmod +x hooks/post-checkout\ngit config core.hooksPath hooks\n`,
  );
  chmodSync(join(dir, "vm/.vmbridge/npm/bin/bun"), 0o755);
  await push({ "README.md": "one\n", "bun.lock": "1\n", ".gitignore": "node_modules\n" });
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

onLinux("the disk a snapshot is made of holds the repository and its packages, and the GitHub token nowhere", async () => {
  expect(await saveCheckout(box, init, token)).toBeNull();
  expect(existsSync(app("node_modules/pkg/index.js"))).toBe(true);
  expect(await git("remote get-url origin")).toBe(url);
  expect(readFileSync(join(dir, "vm/home/install-env"), "utf8")).not.toContain("TOKEN");

  // Every file, in the forms git and HTTP give the token.
  const found = (text: string) => Bun.spawnSync(["grep", "-rlaF", text, join(dir, "vm")]).stdout.toString();
  expect(found("acme/app /")).toContain("saved-checkout");
  for (const form of [token, btoa(token), btoa(`x-access-token:${token}`), encodeURIComponent(token)]) expect(found(form)).toBe("");
  // Nor in a process still running, which a snapshot of memory would carry.
  for (const pid of readdirSync("/proc").filter((name) => /^\d+$/.test(name))) {
    let environment = "";
    try {
      environment = readFileSync(`/proc/${pid}/environ`, "latin1");
    } catch {
      // Another user's, or gone.
    }
    expect(environment.includes(token)).toBe(false);
  }
});

onLinux("a new VM gets the newest commit with a clean worktree, keeps the packages, and is never reset after that", async () => {
  await saveCheckout(box, init, token);
  const newest = await push({ "README.md": "two\n", "new.txt": "new" });
  await push({ "feature.txt": "f" }, { branch: "feature" });
  await place();
  expect(await git("rev-parse HEAD")).toBe(newest);
  expect(await git("status --porcelain --branch")).toBe("## main...origin/main");
  expect(await git("branch --all --format='%(refname:short)'")).toContain("origin/feature");
  expect(existsSync(app("stray"))).toBe(false);
  expect(existsSync(app("node_modules/pkg/index.js"))).toBe(true);
  expect(existsSync(note())).toBe(false);

  writeFileSync(app("README.md"), "my work");
  await push({ "README.md": "three\n" });
  await place();
  expect(readFileSync(app("README.md"), "utf8")).toBe("my work");
  expect(await git("rev-parse HEAD")).toBe(newest);
});

onLinux("packages go when the lockfile changed since, so none are outdated", async () => {
  await saveCheckout(box, init, token);
  await push({ "bun.lock": "2\n" });
  await place();
  expect(existsSync(app("node_modules"))).toBe(false);
  expect(existsSync(join(dir, "vm/home/.bun/cache/pkg"))).toBe(true);
  expect(await git("status --porcelain")).toBe("");
});

onLinux("vb-warm.sh runs in the checkout with its packages and without the token, and new VMs get what it made", async () => {
  await push({ ".gitignore": "node_modules\ncache\n", "vb-warm.sh": "test -f node_modules/pkg/index.js\nenv > ~/warm-env\ntouch made\necho warm > cache\nmkdir locked && touch locked/file && chmod 500 locked\n" });
  expect(await saveCheckout(box, init, token)).toBeNull();
  expect(await warmCheckout(box, init)).toBeNull();
  expect(readFileSync(join(dir, "vm/home/warm-env"), "utf8")).not.toContain("TOKEN");
  await push({ "README.md": "two\n" });
  expect(await place()).not.toContain(outdatedNote);
  expect(readFileSync(app("cache"), "utf8")).toBe("warm\n");
  expect(existsSync(app("made"))).toBe(false);
  expect(await git("status --porcelain")).toBe("");
});

onLinux("a vb-warm.sh that fails says why, and the code and packages are still saved", async () => {
  await push({ "vb-warm.sh": "echo 'no database' >&2\nfalse\ntouch ~/went-on\n" });
  expect(await saveCheckout(box, init, token)).toBeNull();
  expect(await warmCheckout(box, init)).toBe("The warm-up script failed (exit 1): no database");
  expect(existsSync(join(dir, "vm/home/went-on"))).toBe(false);
  await place();
  expect(existsSync(app("node_modules/pkg/index.js"))).toBe(true);
  expect(await git("status --porcelain --branch")).toBe("## main...origin/main");
});

// Its files blocked `git clean` and `rm`, so every new VM failed to clone.
onLinux("a vb-warm.sh that is killed leaves nothing a new VM cannot delete", async () => {
  await push({ ".gitignore": "node_modules\nlocked\n", "vb-warm.sh": "mkdir locked && touch locked/file && chmod 500 locked\nkill -KILL $PPID\n" });
  expect(await saveCheckout(box, init, token)).toBeNull();
  expect(await warmCheckout(box, init)).toContain("The warm-up script failed (exit 137)");
  await push({ "bun.lock": "2\n" });
  expect(await place()).toContain(outdatedNote);
  expect(existsSync(app("locked"))).toBe(false);
  expect(await git("status --porcelain --branch")).toBe("## main...origin/main");
});

// Each new VM found the snapshot outdated, so each one had another built.
onLinux("a vb-warm.sh that checks out another commit does not make its snapshot look outdated", async () => {
  await push({ "bun.lock": "0\n" });
  await push({ "bun.lock": "1\n", "vb-warm.sh": "git -c core.hooksPath=/dev/null checkout -q HEAD~1\n" });
  expect(await saveCheckout(box, init, token)).toBeNull();
  expect(await warmCheckout(box, init)).toBeNull();
  expect(await place()).not.toContain(outdatedNote);
  expect(existsSync(app("node_modules/pkg/index.js"))).toBe(true);
  expect(await git("status --porcelain --branch")).toBe("## main...origin/main");
});

onLinux("a new VM says its snapshot is outdated once the default branch has another lockfile or vb-warm.sh, not for its own branch", async () => {
  await push({ "bun.lock": "2\n" }, { branch: "feature" });
  await sh(`git -C ${dir}/work/acme/app checkout -q main`);
  await saveCheckout(box, init, token);
  const fresh = () => sh(`rm -rf ${dir}/vm && cp -a ${dir}/copy ${dir}/vm`);
  await sh(`cp -a ${dir}/vm ${dir}/copy`);
  expect(await place("acme/app", url, "feature")).not.toContain(outdatedNote);
  await fresh();
  await push({ "README.md": "two\n" });
  expect(await place()).not.toContain(outdatedNote);
  await fresh();
  await push({ "bun.lock": "3\n" });
  expect(await place("acme/app", url, "feature")).toContain(outdatedNote);
  await fresh();
  await push({ "bun.lock": "1\n", "vb-warm.sh": "true\n" });
  expect(await place()).toContain(outdatedNote);
  expect(existsSync(app("node_modules/pkg/index.js"))).toBe(true);
  await fresh();
  // The default branch is another one by now.
  await push({ "bun.lock": "1\n" , "other.txt": "o" }, { branch: "next" });
  await sh(`cd ${dir}/work/acme/app && git rm -q vb-warm.sh && git -c user.name=t -c user.email=t@t commit -q -m plain && git push -q origin next && git -C ${dir}/github/acme/app.git symbolic-ref HEAD refs/heads/next`);
  expect(await place("acme/app", url, "feature")).not.toContain(outdatedNote);
});

onLinux("a project on another branch gets that one, and a new default branch is followed", async () => {
  const feature = await push({ "feature.txt": "f" }, { branch: "feature" });
  await saveCheckout(box, init, token);
  await sh(`cp -a ${dir}/vm ${dir}/copy`);
  await place("acme/app", url, "feature");
  expect(await git("rev-parse HEAD")).toBe(feature);
  expect(await git("branch --format='%(refname:short)'")).toBe("feature");

  await sh(`rm -rf ${dir}/vm && mv ${dir}/copy ${dir}/vm && git -C ${dir}/github/acme/app.git symbolic-ref HEAD refs/heads/feature`);
  await place();
  expect(await git("status --porcelain --branch")).toBe("## feature...origin/feature");
});

onLinux("another repository on that VM gets nothing of it, even in a folder of the same name", async () => {
  await saveCheckout(box, init, token);
  const private_ = await git("rev-parse HEAD");
  const theirs = await push({ "theirs.txt": "t" }, { repo: "other/app" });
  await place("other/app", "https://github.com/other/app.git");
  expect(await git("rev-parse HEAD")).toBe(theirs);
  expect(readdirSync(app()).sort()).toEqual([".git", "theirs.txt"]);
  await expect(git(`cat-file -e ${private_}`)).rejects.toThrow();
  expect(existsSync(note())).toBe(false);
});

onLinux("one that cannot be brought up to date is deleted, and the clone says what is wrong", async () => {
  await saveCheckout(box, init, token);
  await expect(place("acme/app", url, "gone")).rejects.toThrow("Remote branch gone not found");
  expect(existsSync(app())).toBe(false);
  await place();
  expect(await git("status --porcelain --branch")).toBe("## main...origin/main");
});

onLinux("a clone or install that fails leaves nothing behind, and says why without the token", async () => {
  const refused = await saveCheckout(box, init, "ghp_expired");
  expect(refused).toContain("Cloning the repository failed");
  expect(refused).not.toContain("ghp_expired");
  await push({ broken: "" });
  expect(await saveCheckout(box, init, token)).toBe("The package install failed (exit 1): error: package gone");
  expect([existsSync(app()), existsSync(note())]).toEqual([false, false]);
});

onLinux("a folder the setup script made is left alone, and so is a repository whose package manager is missing", async () => {
  mkdirSync(app());
  writeFileSync(app("made"), "by the script");
  expect(await saveCheckout(box, init, token)).toContain("was there before the clone");
  expect(readdirSync(app())).toEqual(["made"]);
  rmSync(app(), { recursive: true });
  rmSync(join(dir, "vm/.vmbridge/npm/bin/bun"));
  expect(await saveCheckout(box, init, token)).toBeNull();
  await place();
  expect(await git("status --porcelain --branch")).toBe("## main...origin/main");
});
