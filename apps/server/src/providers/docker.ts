import { existsSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { SandboxError, type ErrorCode } from "@opencoredev/sandbox-sdk";
import { local, type LocalProvider } from "@opencoredev/sandbox-sdk/local";
import type { SandboxInfo } from "@opencoredev/sandbox-sdk/provider";
import { sdkDriver } from "./sdk.ts";
import { shape, type Driver, type ProviderDefinition } from "./types.ts";

/**
 * Docker on the computer VM Bridge runs on, through the SDK's `local` adapter. A VM is a container with no host mounts,
 * no Docker socket and no host network, whose ports are published on 127.0.0.1 only. VM Bridge leaves every container
 * and image it did not mark as its own alone. Sleep pauses the container, so its memory stays in use on the computer.
 */

const image = "node:22-bookworm";
/** The label on every container made here, which its snapshots get too. The SDK takes any container it made, for any program. */
const mark = "vmbridge.made";
const unmarked = ({ labels: { [mark]: _, ...labels }, ...info }: SandboxInfo): SandboxInfo => ({ ...info, labels });

const fail = (message: string, code: ErrorCode, sandboxId?: string) => new SandboxError(message, { code, provider: "docker", sandboxId });

/** Where Docker Engine, Docker Desktop, rootless Docker, OrbStack and Colima put Docker's socket. */
const sockets = () => [
  "/var/run/docker.sock",
  join(homedir(), ".docker/run/docker.sock"),
  join(homedir(), ".docker/desktop/docker.sock"),
  ...(process.env.XDG_RUNTIME_DIR ? [join(process.env.XDG_RUNTIME_DIR, "docker.sock")] : []),
  join(homedir(), ".orbstack/run/docker.sock"),
  join(homedir(), ".colima/default/docker.sock"),
];

function dockerHost() {
  if (typeof Bun === "undefined") throw fail("Docker needs VM Bridge running on your own computer, not on Cloudflare.", "unsupported");
  const host = process.env.DOCKER_HOST;
  if (host && !host.startsWith("unix:///")) throw fail(`VM Bridge uses Docker only on the computer it runs on, and DOCKER_HOST names another: ${host}`, "unsupported");
  return host || `unix://${sockets().find(existsSync) ?? "/var/run/docker.sock"}`;
}

/** Why nothing answered on Docker's socket. A service's PATH can lack the folders Docker's command is in on a Mac. */
function unreachable(reason: string) {
  if (reason.includes("EACCES")) return "VM Bridge is not allowed to use Docker. Add the user it runs as to the docker group, log in again, then restart VM Bridge.";
  const PATH = [process.env.PATH, "/usr/local/bin", "/opt/homebrew/bin", join(homedir(), ".orbstack/bin")].filter(Boolean).join(":");
  if (process.env.DOCKER_HOST || sockets().some(existsSync) || Bun.which("docker", { PATH })) return "Docker is not running. Start it, then try again.";
  return "Docker is not installed on the computer VM Bridge runs on. Install and start it, then try again.";
}

/** The SDK's error in plain words: Docker's own message without the JSON around it, or what is wrong with Docker itself. */
function clearer(error: unknown) {
  if (!(error instanceof SandboxError)) return error;
  if (error.code === "unavailable") return fail(unreachable(error.message), "unavailable");
  const said = /^\{"message":("(?:[^"\\]|\\.)*")/.exec(error.message)?.[1];
  if (!said) return error;
  const message = String(JSON.parse(said));
  if (message.includes("Maximum supported API version")) return fail("This Docker is too old. Update it to version 25 or later.", "unsupported");
  return fail(`Docker refused: ${message}`, error.code);
}

export function docker() {
  let open: { host: string; engine: LocalProvider } | undefined;
  /** Looked up on every call, as Docker Desktop, OrbStack and Colima have a socket only while they run. */
  function engine() {
    const host = dockerHost();
    // A runaway agent can use its size's CPU and memory, and this many processes, but not all of the computer's.
    if (open?.host !== host) open = { host, engine: local({ dockerHost: host, image, pidsLimit: 4096 }) };
    return open.engine;
  }
  async function ask<T>(request: (engine: LocalProvider) => Promise<T>) {
    try {
      return await request(engine());
    } catch (error) {
      throw clearer(error);
    }
  }

  async function ours(id: string) {
    const info = await ask((engine) => engine.connect(id));
    if (!info.labels[mark]) throw fail("VM Bridge did not make this container.", "not_found", id);
    return unmarked(info);
  }

  const provider: LocalProvider = {
    name: "docker",
    keyMode: "exact",
    capabilities: new Set(["pause", "snapshot", "size"] as const),
    create: async (input) => unmarked(await ask((engine) => engine.create({ ...input, labels: { ...input.labels, [mark]: "1" } }))),
    find: async (key) => {
      const info = await ask((engine) => engine.find(key));
      return info?.labels[mark] ? unmarked(info) : undefined;
    },
    connect: ours,
    list: async (labels) => (await ask((engine) => engine.list({ ...labels, [mark]: "1" }))).map(unmarked),
    destroy: async (id) => {
      await ours(id);
      await ask((engine) => engine.destroy(id));
    },
    exec: (id, input) => ask((engine) => engine.exec(id, input)),
    get files() {
      return engine().files;
    },
    previewUrl: (id, port) => ask((engine) => engine.previewUrl(id, port)),
    native: (id) => engine().native(id),

    async pause(id) {
      const { state } = await ours(id);
      if (state === "running") await ask(async (engine) => engine.pause?.(id));
    },

    async resume(id) {
      const { state } = await ours(id);
      if (state === "running") return;
      if (state === "paused") return ask(async (engine) => engine.resume?.(id));
      // Docker or the computer restarted, which ends a paused container and keeps its disk. The records of what ran in
      // it go: their process numbers can belong to something else now.
      await ask(async (engine) => {
        const { client } = engine.native(id);
        await client.call("POST", `/containers/${encodeURIComponent(id)}/start`);
        await client.exec(id, ["rm", "-rf", "/tmp/.sandbox-sdk", "/tmp/vmbridge-dev-relay"], { onChunk() {} });
      });
    },

    async snapshot(id) {
      await ours(id);
      return ask(async (engine) => {
        if (!engine.snapshot) throw fail("Docker cannot snapshot this VM.", "unsupported", id);
        return engine.snapshot(id);
      });
    },
  };

  /** Deletes a snapshot's image. Docker refuses while a container made from it exists, and the fleet tries again later. */
  async function deleteImage(id: string) {
    const path = `/images/${encodeURIComponent(id)}`;
    try {
      await ask(async (engine) => {
        const { client } = engine.native(id);
        const found = (await client.call("GET", `${path}/json`)) as { Config?: { Labels?: Record<string, string> | null } };
        if (!found.Config?.Labels?.[mark]) throw fail("VM Bridge did not make this image.", "invalid_argument");
        await client.call("DELETE", `${path}?noprune=1`);
      });
    } catch (error) {
      if (!(error instanceof SandboxError && error.code === "not_found")) throw error;
    }
  }

  return { provider, deleteImage };
}

export const dockerProvider: ProviderDefinition = {
  id: "docker",
  label: "Docker",
  website: "https://docs.docker.com/get-started/get-docker/",
  // Until it has passed a full `scripts/live.ts` run.
  experimental: true,
  fields: [],
  features: {
    // Memory is lost only when Docker or the computer restarts.
    sleep: "pause",
    keepsDisk: true,
    keepsMemory: true,
  },
  sizes: [shape(2, 4), shape(4, 8), shape(8, 16)],
  defaultSize: "2x4",
  open(): Driver {
    const { provider, deleteImage } = docker();
    return sdkDriver({
      id: "docker",
      provider,
      // The shared driver leaves the size out when a VM starts from a snapshot. Docker's snapshots do not hold one, so
      // without this the container would have no limits.
      sized: ({ vcpus, memoryGb }) => ({
        ...provider,
        create: (input) => provider.create({ ...input, size: { cpu: vcpus, memoryMb: memoryGb * 1024 } }),
      }),
      sleep: "pause",
      deleteCheckpoint: deleteImage,
    });
  },
};
