#!/usr/bin/env bun
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { parseArgs } from "node:util";
import { compiled, dataDir, defaultPort, version } from "@vmbridge/server/local";
import { pidFile, restartSignal, runningPid, saveAddress, stopProcess } from "./process.ts";
import { protectLog, service, serviceAddresses } from "./service.ts";
import { claudeCode } from "./claude.ts";
import { codex } from "./codex.ts";
import { copyFile } from "./cp.ts";
import { droid } from "./droid.ts";
import { exec, failedExit } from "./exec.ts";
import { grok } from "./grok.ts";
import { launch, resume, type TerminalAgent } from "./launch.ts";
import { openCode } from "./opencode.ts";
import { pi } from "./pi.ts";
import { forwardPort } from "./port.ts";
import { openShell } from "./shell.ts";
import { login, makeToken } from "./sign-in.ts";
import { listVms, newVm, removeVm, sleepVm, wakeVm } from "./vms.ts";

// Loaded by the commands that need it, so the ones that open an agent start at once.
const loadServer = () => import("@vmbridge/server");

const help = `VM Bridge ${version}

Usage:
  vmbridge [run] [--host <address>] [--port ${defaultPort}]   Start VM Bridge in this terminal
  vmbridge start                                       Start the background service again after a stop
  vmbridge stop                                        Stop VM Bridge, including the background service
  vmbridge update [--check]                            Install the latest release and restart VM Bridge
  vmbridge backup [<file>]                             Save the database and its encryption key in one private file
  vmbridge service install [--host] [--port]           Run VM Bridge in the background at login
  vmbridge service uninstall                           Remove the background service
  vmbridge menubar                                     Add VM Bridge to the menu bar (macOS)
  vmbridge mcp                                         Serve the VM preparation tool over stdio
  vmbridge links [allow|remove <device>]                List or change who can approve T3 environment links
  vmbridge links prepare [provider] <thread-id> [--create]  Reserve a VM for an active run. Creation may incur charges.
    For an outside T3 thread add --from <environment-id> --project <project-id> --run <run-id>.
  vmbridge password                                    Set a new dashboard password
  vmbridge opencode [--branch <name>]                  Open OpenCode on a VM, in a new worktree of this repository
  vmbridge opencode resume [<id>]                      Open a worktree again, picked from a list
  vmbridge codex [--branch <name>]                     Open Codex on a VM, in a new worktree of this repository
  vmbridge codex resume [<id>]                         Open a worktree again, picked from a list
  vmbridge claude [--branch <name>]                    Open Claude Code on a VM, in a new worktree of this repository
  vmbridge claude resume [<id>]                        Open a worktree again, picked from a list
  vmbridge pi [--branch <name>]                        Open Pi on a VM, in a new worktree of this repository
  vmbridge pi resume [<id>]                            Open a worktree again, picked from a list
  vmbridge grok [--branch <name>]                      Open Grok Build on a VM, in a new worktree of this repository
  vmbridge grok resume [<id>]                          Open a worktree again, picked from a list
  vmbridge droid [--branch <name>]                     Open Droid on a VM, in a new worktree of this repository
  vmbridge droid resume [<id>]                         Open a worktree again, picked from a list
  vmbridge resume [<id>]                               Open any agent's session again, picked from a list
  vmbridge ls                                          List the VMs
  vmbridge new [--provider <id>] [--size <id>]         Make a VM, such as --provider boat --size 4x8
  vmbridge wake <vm>                                   Wake a VM, by its name or ID
  vmbridge sleep <vm> [--force]                        Put a VM to sleep. --force does so while something runs on it.
  vmbridge rm <vm> [--yes] [--force]                   Delete a VM. --yes does not ask first, and --force neither asks nor
                                                       spares what runs on it.
  vmbridge exec [--vm <vm> | --rm] -- <command...>     Run a command on a VM, and exit with its exit code
  vmbridge port [<local port>:]<port> [<vm>]           Reach a web server on a VM at localhost on this computer
  vmbridge cp <file> <vm>:<path> [--force]             Copy a file to a VM, or from one with <vm>:<file> <path>. Paths on a
                                                       VM start at /workspace. --force replaces a file.
  vmbridge shell <vm>                                  Open a shell on a VM, and exit with its exit code
  vmbridge login <pairing link>                        Sign this terminal in to VM Bridge on another machine
  vmbridge token <name>                                Print a token for a CI job, for the VM commands only

exec runs in a new checkout of this repository, on its VM. The checkout is of the current branch as origin has it, so
push first. With --vm it runs on that VM instead, in /workspace, and with --rm on a new VM that is deleted afterwards.
The command gets no input, and its output has to be text. Ctrl+C stops it. Exit code ${failedExit} means VM Bridge could not
run it. For pipes and other shell syntax, run a shell: vb exec -- sh -c 'bun test | tail'

ls, new, wake, sleep and rm take --json to print JSON. They exit with 1 when they fail, and say why on stderr.

A CI job signs in with VMBRIDGE_URL, the address of VM Bridge, and VMBRIDGE_TOKEN, from vb token ci.

\`vb\` is a short name for \`vmbridge\`.

VM Bridge listens on this machine and on Tailscale. Turn on the local network in Settings > Addresses,
or pass --host (or set VMBRIDGE_HOST) to listen on one address only: --host 0.0.0.0 is every network.
Behind a proxy that serves VM Bridge on its own address, such as Railway, set VMBRIDGE_PUBLIC_URL to that address.
Three providers are experimental. To use one, add its flag to run or service install, or set its variable to 1:
  --enable-aws-provider      VMBRIDGE_ENABLE_AWS_PROVIDER      EC2 instances you already have
  --enable-docker-provider   VMBRIDGE_ENABLE_DOCKER_PROVIDER   Docker on this machine
  --enable-ssh-provider      VMBRIDGE_ENABLE_SSH_PROVIDER      Your own Linux machines, over SSH
The password can also come from VMBRIDGE_PASSWORD. Data lives in ${dataDir()}.
Saved secrets are encrypted with the key in ${join(dataDir(), "encryption.key")}, or VMBRIDGE_ENCRYPTION_KEY (base64) when set.`;

/** How long a stop may take before VM Bridge exits anyway: a full stop puts idle VMs to sleep first, for up to 15 seconds. */
const stopDeadlineMs = 30_000;
const restartDeadlineMs = 10_000;

/** Reads a line without echoing it. */
async function readSecret(question: string): Promise<string> {
  process.stdout.write(question);
  const stdin = process.stdin;
  stdin.setRawMode(true);
  stdin.resume();
  let value = "";
  try {
    return await new Promise<string>((resolve, reject) => {
      const onData = (chunk: Buffer) => {
        for (const char of chunk.toString("utf8")) {
          if (char === "\r" || char === "\n") {
            stdin.off("data", onData);
            return resolve(value);
          }
          if (char === "\u0003") {
            stdin.off("data", onData);
            return reject(new Error("Cancelled."));
          }
          if (char === "\u007f") value = value.slice(0, -1);
          else value += char;
        }
      };
      stdin.on("data", onData);
    });
  } finally {
    stdin.setRawMode(false);
    stdin.pause();
    process.stdout.write("\n");
  }
}

async function chooseKey(minLength: number): Promise<string> {
  for (;;) {
    const key = await readSecret(`Choose a dashboard password (at least ${minLength} characters): `);
    if (key.length < minLength) {
      console.log("Too short.");
      continue;
    }
    if ((await readSecret("Type it again: ")) === key) return key;
    console.log("The passwords did not match.");
  }
}

/**
 * Makes sure a dashboard password exists, from VMBRIDGE_PASSWORD or typed here. With `ask` false it only takes the
 * variable, leaving the password to the dashboard's onboarding.
 */
async function ensureKey({ force = false, ask = true } = {}) {
  const keys = (await loadServer()).dashboardKey();
  // Opening the password store makes the encryption key on a new install, so the server will not report it.
  if (keys.encryptionKey.created) keyNotice(keys.encryptionKey.location);
  try {
    if (keys.isSet() && !force) return;
    const fromEnv = process.env.VMBRIDGE_PASSWORD;
    if (fromEnv && !force) return await keys.set(fromEnv);
    if (!ask) return;
    if (!process.stdin.isTTY) {
      throw new Error("Set a dashboard password first: run `vmbridge password` in a terminal, or set VMBRIDGE_PASSWORD.");
    }
    await keys.set(await chooseKey(keys.minLength));
    console.log("Password saved.");
  } finally {
    keys.close();
  }
}

function keyNotice(location: string) {
  console.log(`\nSaved provider keys, sign-ins and environment variables are encrypted with a new key in ${location}.`);
  console.log("Back it up. Without it, they have to be entered again.");
}

const experimentalProviders = ["aws", "docker", "ssh"] as const;
type ExperimentalFlag = `enable-${(typeof experimentalProviders)[number]}-provider`;
const experimentalVariable = (id: string) => `VMBRIDGE_ENABLE_${id.toUpperCase()}_PROVIDER`;

function serverOptions(values: { host?: string; port?: string } & { [flag in ExperimentalFlag]?: boolean }) {
  const port = values.port === undefined ? defaultPort : Number(values.port);
  if (!Number.isInteger(port) || port < 1 || port > 65_535) throw new Error("--port must be a port number.");
  const host = values.host || process.env.VMBRIDGE_HOST || undefined;
  const enabled = experimentalProviders.filter((id) => values[`enable-${id}-provider`] || process.env[experimentalVariable(id)] === "1");
  return { host, port, enabled };
}

async function run({ enabled, ...options }: ReturnType<typeof serverOptions>) {
  // The server reads only the variables, so a flag and its variable do the same.
  for (const id of enabled) process.env[experimentalVariable(id)] = "1";
  const existing = runningPid();
  // The background service is left running: taken over, it would exit for good, and VM Bridge would stop with this
  // terminal. launchd and systemd only start it again after a crash.
  if (existing && existing === (await service.pid())) return backgroundNotice(existing);
  // Otherwise the newest start wins, so an old VM Bridge that is slow to exit, or stuck, never keeps serving old code.
  if (existing) {
    console.log(`Stopping the VM Bridge already running (process ${existing}).`);
    await stopProcess(existing, restartSignal, restartDeadlineMs + 5_000);
  }
  // The dashboard installs updates only for the background service, which the update starts again. A terminal's VM
  // Bridge would end with nothing to start it, so its dashboard shows `vmbridge update` instead.
  const inBackground = (await service.pid()) === process.pid;
  const asService = compiled && inBackground;
  const [{ start }, { updateFromDashboard }, { previousVersion, saveStartError, startLimitMs, undoHere }] = await Promise.all([
    loadServer(),
    import("./update.ts"),
    import("./undo.ts"),
  ]);
  // An update's first start. The service's is watched by the update itself, and a terminal's undoes the update here.
  const previous = asService ? null : previousVersion();
  let server: Awaited<ReturnType<typeof start>>;
  try {
    await ensureKey({ ask: false });
    server = await start({ ...options, ...(asService ? { installUpdate: updateFromDashboard } : {}), ...(previous ? { startWithinMs: startLimitMs() } : {}) });
  } catch (error) {
    if (inBackground) saveStartError(error);
    throw previous ? undoHere(previous, error) : error;
  }
  mkdirSync(dataDir(), { recursive: true, mode: 0o700 });
  writeFileSync(pidFile(), String(process.pid));
  saveAddress(options.host, server.port);
  // A service installed by an older version left its log readable by everyone.
  protectLog();

  await server.tunnelReady();
  const network = await server.network();
  const { cloudflare } = network;
  // Whoever has the setup code can choose the password, so it only goes to a terminal, never to a service's log file.
  const setupCode = process.stdout.isTTY ? server.setupCode : null;
  const page = setupCode ? `/dashboard/onboarding#code=${setupCode}` : "/dashboard";
  console.log(`VM Bridge ${version} is running.\n`);
  for (const address of network.addresses) console.log(`  ${address.label.padEnd(20)} ${address.url}${page}`);
  if (!network.localNetwork.enabled && !network.localNetwork.fixed) {
    console.log("\n  Devices on your local network can't connect. Turn it on in Settings > Addresses, or start with --host 0.0.0.0.");
  } else if (network.localNetwork.enabled && network.localNetwork.fixed) {
    console.log("\n  Devices on your local network can connect, over plain HTTP (set by --host).");
  }
  if (network.tailscale.running && !network.tailscale.httpsUrl) console.log("\n  Turn on Tailscale HTTPS in the dashboard settings for an https:// address.");
  if (cloudflare.installed && !cloudflare.enabled) console.log("\n  Cloudflare Tunnel is available: turn it on in Settings > Addresses.");
  else if (cloudflare.state === "failed") console.log(`\n  Cloudflare Tunnel did not start: ${cloudflare.error}`);
  else if (cloudflare.enabled && !cloudflare.url) console.log("\n  Cloudflare Tunnel is getting its address ready. It shows in Settings > Addresses once it works.");
  else if (cloudflare.mode === "quick" && cloudflare.url) console.log("\n  The Cloudflare Tunnel address changes every time VM Bridge restarts.");
  if (server.shortPassword) console.log("\n  VM Bridge is on the internet, and its password has fewer than 12 characters. Choose a longer one in Settings > Password.");
  if (setupCode) console.log("\nOpen a link to choose your password and finish setup. Press Ctrl+C to stop.");
  else if (server.setupCode) console.log("\nNo dashboard password yet. Set one with `vmbridge password`, or start `vmbridge run` in a terminal for a setup link.");
  else console.log("\nOpen the dashboard to set up providers and pair devices. Press Ctrl+C to stop.");
  if (server.encryptionKey.created) keyNotice(server.encryptionKey.location);

  let stopping = false;
  const stop = async (restarting: boolean) => {
    // A second Ctrl+C, or a stop that runs past its deadline, ends the process without finishing.
    if (stopping) process.exit(1);
    stopping = true;
    setTimeout(() => {
      console.error("VM Bridge took too long to stop, so it exited without finishing.");
      process.exit(1);
    }, restarting ? restartDeadlineMs : stopDeadlineMs).unref();
    await server.stop({ restarting }).catch(() => {});
    if (!runningPid()) rmSync(pidFile(), { force: true });
    process.exit(0);
  };
  process.on("SIGINT", () => stop(false));
  process.on("SIGTERM", () => stop(false));
  // Closing the terminal window. Without this, VM Bridge would end without stopping cloudflared.
  process.on("SIGHUP", () => stop(false));
  process.on(restartSignal, () => stop(true));
}

async function backgroundNotice(pid: number) {
  console.log(`VM Bridge is already running in the background (process ${pid}), and keeps running after this terminal closes.\n`);
  const addresses = serviceAddresses(await service.output());
  for (const address of addresses) console.log(address);
  if (addresses.length) console.log("");
  console.log("To run it in this terminal instead, stop the background service first with `vmbridge stop`.");
}

/** Starts the installed background service, with the options it was installed with, and waits until it runs or fails. */
async function startService() {
  if (!service.installed()) {
    throw new Error("The background service is not installed. Install it with `vmbridge service install`, or run `vmbridge` to start VM Bridge in this terminal.");
  }
  const existing = runningPid();
  if (existing && existing === (await service.pid())) return backgroundNotice(existing);
  if (existing) throw new Error(`VM Bridge is already running in a terminal (process ${existing}). Stop it first.`);

  const { clearStartError, startError, startLimitMs } = await import("./undo.ts");
  clearStartError();
  await service.start();
  const deadline = Date.now() + startLimitMs();
  while (Date.now() < deadline) {
    const pid = runningPid();
    if (pid && pid === (await service.pid())) return console.log(`VM Bridge now runs in the background (process ${pid}). Logs: ${service.logLocation()}`);
    const reason = startError();
    if (reason) throw new Error(`VM Bridge did not start: ${reason} It keeps trying until \`vmbridge stop\`. Logs: ${service.logLocation()}`);
    await Bun.sleep(200);
  }
  throw new Error(`VM Bridge has not started yet. Logs: ${service.logLocation()}`);
}

async function stop() {
  const stoppedService = await service.stop();
  const pid = runningPid();
  if (pid && !(await stopProcess(pid, "SIGTERM", stopDeadlineMs + 5_000))) console.log(`VM Bridge (process ${pid}) did not stop in time and was killed.`);
  if (!pid && !stoppedService) return console.log("VM Bridge is not running.");
  console.log("VM Bridge stopped.");
  if (stoppedService) console.log("The background service starts again at next login, or now with `vmbridge start`.");
}

/** The agents that open on a VM, each its own command. */
const terminalAgents: TerminalAgent[] = [openCode, codex, claudeCode, pi, grok, droid];

async function main() {
  const { values, positionals, tokens } = parseArgs({
    allowPositionals: true,
    tokens: true,
    options: {
      host: { type: "string" },
      port: { type: "string" },
      check: { type: "boolean" },
      create: { type: "boolean" },
      from: { type: "string" },
      project: { type: "string" },
      run: { type: "string" },
      branch: { type: "string" },
      json: { type: "boolean" },
      force: { type: "boolean" },
      yes: { type: "boolean", short: "y" },
      provider: { type: "string" },
      size: { type: "string" },
      vm: { type: "string" },
      rm: { type: "boolean" },
      "enable-aws-provider": { type: "boolean" },
      "enable-docker-provider": { type: "boolean" },
      "enable-ssh-provider": { type: "boolean" },
      help: { type: "boolean", short: "h" },
      version: { type: "boolean", short: "v" },
    },
  });
  const [command = "run", subcommand] = positionals;
  if (values.help) return console.log(help);
  if (values.version) return console.log(version);

  const agent = terminalAgents.find((entry) => entry.kind === command);
  if (agent) {
    if (subcommand === "resume") return resume([agent], positionals[2]);
    if (subcommand) throw new Error(`Unknown command: vmbridge ${command} ${subcommand}. Run vmbridge --help.`);
    return launch(agent, { branch: values.branch });
  }

  switch (command) {
    case "run":
      return run(serverOptions(values));
    case "resume":
      return resume(terminalAgents, subcommand);
    case "start":
      return startService();
    case "stop":
      return stop();
    case "update":
      return (await import("./update.ts")).update({ check: values.check === true });
    case "menubar":
      return (await import("./menubar.ts")).menubar();
    case "backup":
      return (await import("./backup.ts")).backup(subcommand);
    case "mcp":
      return (await import("./placement-mcp.ts")).placementMcp();
    case "links":
      if (subcommand === "prepare") return (await import("./peer-runs.ts")).prepareLink(positionals.slice(2), values.create === true, {
        senderEnvironmentId: values.from, projectId: values.project, runId: values.run,
      });
      return console.log((await loadServer()).linkManager(subcommand, positionals[2]));
    case "password":
      return ensureKey({ force: true });
    case "ls":
      if (subcommand) throw new Error("Usage: vb ls [--json]");
      return listVms(values);
    case "new":
      if (subcommand) throw new Error("Usage: vb new [--provider <id>] [--size <id>] [--json]");
      return newVm({ provider: values.provider, size: values.size }, values);
    case "wake":
      return wakeVm(positionals.slice(1), values);
    case "sleep":
      return sleepVm(positionals.slice(1), values);
    case "rm":
      return removeVm(positionals.slice(1), values);
    case "exec": {
      // Everything after `--` is the command's, its own options too.
      const end = tokens.find(({ kind }) => kind === "option-terminator")?.index ?? Infinity;
      return exec(process.argv.slice(2).slice(end + 1), values);
    }
    case "port":
      return forwardPort(positionals.slice(1));
    case "cp":
      return copyFile(positionals.slice(1), values);
    case "shell":
      return openShell(positionals.slice(1));
    case "login":
      return login(subcommand);
    case "token":
      return makeToken(subcommand);
    case "service":
      if (subcommand === "install") {
        await ensureKey();
        const options = serverOptions(values);
        const existing = runningPid();
        const servicePid = await service.pid();
        if (existing && existing !== servicePid) {
          throw new Error(`VM Bridge is already running in a terminal (process ${existing}). Stop it first.`);
        }
        // Ask the running service to exit for a restart so devices stay connected with 1012 and idle VMs stay awake.
        if (servicePid) await stopProcess(servicePid, restartSignal, restartDeadlineMs + 5_000);
        await service.install(options);
        return console.log(`VM Bridge now runs in the background on port ${options.port}. Logs: ${service.logLocation()}`);
      }
      if (subcommand === "uninstall") {
        await service.uninstall();
        return console.log("Background service removed.");
      }
      throw new Error("Use `vmbridge service install` or `vmbridge service uninstall`.");
    default:
      throw new Error(`Unknown command: vmbridge ${command}. Run vmbridge --help.`);
  }
}

main().catch((error: unknown) => {
  // It may quote a VM, whose control characters would act on this terminal.
  console.error((error instanceof Error ? error.message : String(error)).replace(/[^\P{Cc}\n]/gu, ""));
  // Set apart from what a command on a VM can answer.
  process.exit(process.argv[2] === "exec" ? failedExit : 1);
});

