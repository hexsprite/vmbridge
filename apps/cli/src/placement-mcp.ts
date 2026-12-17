import { createInterface } from "node:readline";
import { providerIds } from "@vmbridge/contracts";
import { savedSignIn } from "./opencode.ts";

type Id = string | number;
type ObjectValue = Record<string, unknown>;

const tool = {
  name: "vmbridge_prepare_run",
  description: "Prepare a registered repository on a requested VM Bridge provider before linking or launching a T3 thread. Reuse an idle VM or ask the user before billable creation. Use the returned environmentId and projectId with t3_thread_launch. Use a new runId for each job and the same one for retries.",
  inputSchema: {
    type: "object",
    properties: {
      provider: { type: "string", enum: providerIds },
      project: { type: "string", description: "VM Bridge project ID, HTTPS repository URL or GitHub owner/repo." },
      senderEnvironmentId: { type: "string", description: "The local environmentId from t3_environment_links." },
      threadId: { type: "string", description: "Current source thread ID. Defaults to T3CODE_THREAD_ID when available." },
      runId: { type: "string", description: "Stable unique identifier for this job, also used as clientRequestId." },
    },
    required: ["provider", "project", "senderEnvironmentId", "runId"],
    additionalProperties: false,
  },
};

const write = (data: ObjectValue) => process.stdout.write(JSON.stringify({ jsonrpc: "2.0", ...data }) + "\n");
const failure = (text: string) => ({ isError: true, content: [{ type: "text", text }] });
const object = (value: unknown): value is ObjectValue => !!value && typeof value === "object" && !Array.isArray(value);
const valid = (value: unknown): value is string => typeof value === "string" && !!value.trim() && value.length <= 512 && !/\p{Cc}/u.test(value);

async function prepare(input: unknown, signal: AbortSignal, approve: (message: string) => Promise<boolean>) {
  if (!object(input) || Object.keys(input).some((key) => !Object.hasOwn(tool.inputSchema.properties, key))) {
    return failure("Use only the declared preparation fields.");
  }
  const provider = providerIds.find((id) => id === input.provider);
  const { project, runId, senderEnvironmentId } = input;
  const threadId = process.env.T3CODE_THREAD_ID || input.threadId;
  if (!provider || !valid(project) || !valid(runId) || !valid(senderEnvironmentId) || !valid(threadId) ||
      (input.threadId !== undefined && threadId !== input.threadId)) {
    return failure("Supply a provider, repository, source environment, current thread and run ID.");
  }
  const device = savedSignIn();
  if (!device) return failure("Pair the VM Bridge CLI with a link manager before preparing a run.");
  const { url, token } = device;
  const send = (create: boolean) => fetch(new URL("/api/vmbridge/links/prepare", url), {
    method: "POST", signal, redirect: "error",
    headers: { authorization: "Bearer " + token, "content-type": "application/json" },
    body: JSON.stringify({ provider, projectId: project, senderEnvironmentId, threadId, runId, launch: true, create }),
  });
  let response = await send(false);
  if (response.status === 409 && (await response.json() as ObjectValue).reason === "creation_required") {
    const accepted = await approve("No idle " + provider + " machine is available. Create one VM for " + project + "? Usage charges may apply.");
    if (!accepted) return failure("Creation was not approved. No machine was created.");
    signal.throwIfAborted();
    response = await send(true);
  }
  if (response.status === 401 || response.status === 403) return failure("Use a paired VM Bridge device with permission to manage links.");
  if (!response.ok) return failure("Could not prepare this run. Check the registered repository, configured provider, budget and run ID.");
  const result = await response.json() as ObjectValue;
  if (!valid(result.projectId) || !valid(result.environmentId)) return failure("This VM Bridge does not support prepared launches.");
  if (result.extension !== undefined) {
    const link = result.extension;
    if (!object(link) || !valid(link.label) || !valid(link.id) || !valid(link.access) || !valid(result.vmId) || !valid(link.environmentId)) {
      return failure("Could not verify the link request.");
    }
    const accepted = await approve(`Allow link ${JSON.stringify(link.label)} (${link.id}) to access ${provider} VM ${result.vmId} at ${link.access} until the link ends? Access covers the VM, including other projects.`);
    if (!accepted) return failure("The link was not extended.");
    signal.throwIfAborted();
    const added = await fetch(new URL("/api/vmbridge/peer-links/pin", url), {
      method: "POST", signal, redirect: "error",
      headers: { authorization: "Bearer " + token, "content-type": "application/json" },
      body: JSON.stringify({ id: link.id, access: link.access, environmentId: link.environmentId,
        vmId: result.vmId, launchProjectId: result.projectId }),
    });
    if (!added.ok) return failure("The link or VM changed. Prepare this run again.");
  }
  const launch = { environmentId: result.environmentId, projectId: result.projectId, clientRequestId: runId };
  const next = "Use the existing link to this environmentId if authorized. Otherwise ask to link VM Bridge with t3_environment_link. Pass these exact fields to t3_thread_launch with your task. Never substitute another project or VM.";
  return { structuredContent: { ...launch, expiresAt: result.expiresAt, provider, next }, content: [{ type: "text", text: next + " " + JSON.stringify(launch) }] };
}

/** Stdio keeps the device bearer in this process. No tool argument can approve a charge. */
export async function placementMcp() {
  let canAsk = false;
  const calls = new Map<Id, AbortController>();
  const questions = new Map<Id, (accepted: boolean) => void>();
  function ask(message: string, signal: AbortSignal) {
    if (signal.aborted || !canAsk) return Promise.resolve(false);
    const id = crypto.randomUUID();
    return new Promise<boolean>((resolve) => {
      const cancel = () => finish(false);
      const timer = setTimeout(cancel, 120_000);
      function finish(accepted: boolean) {
        clearTimeout(timer);
        questions.delete(id);
        signal.removeEventListener("abort", cancel);
        resolve(accepted);
      }
      questions.set(id, finish);
      signal.addEventListener("abort", cancel, { once: true });
      write({ id, method: "elicitation/create", params: { message, requestedSchema: {
        type: "object", properties: { confirm: { type: "boolean", title: "Approve", default: false } }, required: ["confirm"],
      } } });
    });
  }
  for await (const line of createInterface({ input: process.stdin, crlfDelay: Infinity })) {
    let msg: unknown;
    try { msg = JSON.parse(line); } catch {
      write({ id: null, error: { code: -32700, message: "Invalid JSON" } });
      continue;
    }
    if (!object(msg) || msg.jsonrpc !== "2.0") continue;
    const { id, method, result } = msg;
    const params = object(msg.params) ? msg.params : {};
    if (method === "notifications/cancelled") {
      const key = params.requestId;
      if (typeof key === "string" || typeof key === "number") calls.get(key)?.abort();
      continue;
    }
    if (typeof id !== "string" && typeof id !== "number") continue;
    if (method === undefined) {
      questions.get(id)?.(!msg.error && object(result) && result.action === "accept" && object(result.content) && result.content.confirm === true);
    } else if (method === "initialize") {
      const elicitation = object(params.capabilities) && params.capabilities.elicitation;
      canAsk = object(elicitation) && (!("url" in elicitation) || "form" in elicitation);
      const protocolVersion = params.protocolVersion === "2025-11-25" ? "2025-11-25" : "2025-06-18";
      write({ id, result: { protocolVersion, capabilities: { tools: {} }, serverInfo: { name: "vmbridge", version: "1" } } });
    } else if (method === "ping") write({ id, result: {} });
    else if (method === "tools/list") write({ id, result: { tools: [tool] } });
    else if (method === "tools/call" && params.name === tool.name && !calls.has(id)) {
      const controller = new AbortController();
      calls.set(id, controller);
      void prepare(params.arguments, controller.signal, (message) => ask(message, controller.signal))
        .catch(() => failure("VM Bridge could not complete preparation. Check the connection and retry with the same run ID."))
        .then((result) => {
          calls.delete(id);
          if (!controller.signal.aborted) write({ id, result });
        });
    } else write({ id, error: { code: method === "tools/call" ? -32602 : -32601, message: "Unknown method or invalid request" } });
  }
  for (const controller of calls.values()) controller.abort();
}
