import { createInterface } from "node:readline/promises";
import type { ProviderId, VmState } from "@vmbridge/contracts";
import { signIn } from "./sign-in.ts";

interface Inventory {
  providers: ProviderId[];
  machines: { id: string; name: string; provider: ProviderId; state: VmState }[];
}

/** The picker is optional. Automation can ask for a provider without knowing any VM names. */
async function pick(inventory: Inventory) {
  const choices = [
    ...inventory.providers.map((provider) => ({ provider, label: `${provider} · automatic` })),
    ...inventory.machines.map(({ id, name, provider, state }) => ({
      provider, vmId: id, label: `${name.replace(/\p{Cc}/gu, "")} · ${provider} · ${state}`,
    })),
  ];
  if (!choices.length) throw new Error("Add a provider in VM Bridge first.");
  if (!process.stdin.isTTY) throw new Error("Pass the provider before the thread ID in a non-interactive terminal.");
  const prompt = createInterface({ input: process.stdin, output: process.stderr });
  try {
    choices.forEach(({ label }, i) => process.stderr.write(`${i + 1}. ${label}\n`));
    const answer = await prompt.question("Choose a destination by number, or press Enter to cancel. ");
    if (!answer.trim()) return;
    const choice = choices[Number(answer) - 1];
    if (!choice) throw new Error("No such destination.");
    return { provider: choice.provider, vmId: "vmId" in choice ? choice.vmId : undefined };
  } finally {
    prompt.close();
  }
}

export async function prepareLink(args: string[], create: boolean, outside?: {
  senderEnvironmentId?: string;
  projectId?: string;
  runId?: string;
}) {
  const threadId = args.at(-1);
  if (!threadId || args.length > 2) throw new Error("Use vmbridge links prepare [provider] <thread-id> [--create].");
  const { url, token } = await signIn();
  const send = async (body?: object) => {
    const response = await fetch(new URL("/api/vmbridge/links/prepare", url), {
      method: body ? "POST" : "GET", redirect: "error",
      headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
      body: JSON.stringify(body),
    });
    if (!response.ok) throw new Error((await response.json() as { error?: string }).error ?? "Could not prepare this run.");
    return response;
  };
  const selection = args.length === 2 ? { provider: args[0] } : await pick(await (await send()).json() as Inventory);
  if (!selection) return;
  const result = await send({ ...selection, threadId, create, ...outside });
  console.log(await result.text());
}
