import type { NotificationAddress, NotificationKind } from "@vmbridge/contracts";
import { message } from "./fleet.ts";
import { str, type Row, type Wire } from "./gateway/types.ts";
import { sleep } from "./runtime.ts";
import type { Secrets, Settings } from "./settings.ts";
import type { Store } from "./store.ts";
import type { Traffic } from "./traffic.ts";

const secretName = "notifications";
const timeoutMs = 10_000;
const maxLength = 200;

/**
 * T3's own address for a thread, as its "copy link" makes it. It opens T3's phone, desktop or web app on the thread,
 * where an approval is answered, on any device paired with VM Bridge and whatever address that device reaches it at.
 */
const threadLinks = "https://app.t3.codes/threads/";

/** The same words as the Mac app's own alerts. */
const happened = { approval: "needs approval", input: "needs your input", done: "finished", failed: "failed" };

const names: Record<NotificationKind, string> = { ntfy: "ntfy", slack: "Slack", webhook: "The webhook" };

interface Alert {
  state: keyof typeof happened;
  /** The request or run it is about, so the same one is told once. */
  id: string;
}

interface Note {
  title: string;
  text: string;
  url?: string;
  /** The agent has stopped until the user answers. */
  urgent: boolean;
}

interface Saved {
  kind: NotificationKind;
  url: string;
}

class SendFailed extends Error {
  constructor(
    text: string,
    readonly retry: boolean,
  ) {
    super(text);
  }
}

/** Runs of agents another agent or a workflow started: they report to it, not to the user. */
function isChild(thread: Wire) {
  const lineage = (thread.lineage ?? {}) as Wire;
  return lineage.relationshipToParent === "subagent" || lineage.workflowStep === true;
}

/**
 * What a thread has to tell its user, decided as T3 decides its own phone alerts (its `agentAwareness.ts`). This is not
 * `threadActivity`: a dev server left running keeps a thread "waiting" there, though its agent has finished.
 */
export function threadAlert(thread: Wire): Alert | null {
  // Agents an agent runs inside its own session also ask through that session's thread.
  if (isChild(thread) && thread.creationSource === "provider") return null;
  const request = thread.pendingRuntimeRequest as { id?: unknown; kind?: unknown; userOnly?: unknown } | null | undefined;
  if (request && request.kind !== "auth_refresh") {
    const state = request.kind === "user_input" ? "input" : "approval";
    // The agent that started this one answers its questions, except those only a person can.
    if (state === "input" && isChild(thread) && request.userOnly !== true) return null;
    return { state, id: str(request.id) ?? "" };
  }
  const tasks = (Array.isArray(thread.pendingBackgroundTasks) ? thread.pendingBackgroundTasks : []) as (Wire | null)[];
  const waiting = tasks.find((task) => task?.needsUserAction === true);
  if (waiting) return { state: "input", id: `${String(waiting.taskId)} ${String(waiting.needsUserActionAt ?? "")}` };
  const run = thread.activityRunStatus ?? thread.status;
  if (run === "failed") return { state: "failed", id: str(thread.latestRunId) ?? "" };
  // A monitor wakes the agent for every line it prints, and each of those runs completes. A pull request watch wakes it only for news.
  const monitored = (task: Wire) => thread.latestRunBackgroundWake === true && task.kind === "monitor" && !String(task.taskId).startsWith("pull-request-watch:");
  const unfinished = tasks.some((task) => task && (task.awaited === true || task.kind === "subagent" || task.kind === "background_task" || monitored(task)));
  return run === "completed" && !unfinished ? { state: "done", id: str(thread.latestRunId) ?? "" } : null;
}

/** Finished or failed, but the user knows or need not: they stopped or put it away, or another agent gets the result. */
const needsNoResult = (thread: Wire) =>
  isChild(thread) ||
  thread.delegatedFrom != null ||
  thread.archivedAt != null ||
  thread.settledOverride === "settled" ||
  thread.latestRunStopRequested === true ||
  thread.latestRunQuiet === true;

const line = (value: string) => [...value.replace(/\s+/g, " ").trim()].slice(0, maxLength).join("");

/** T3 reads a link only when every character a sentence could claim is escaped too. */
const segment = (id: string) => encodeURIComponent(id).replace(/[.!~*'()]/g, (char) => `%${char.charCodeAt(0).toString(16).toUpperCase()}`);

const slackText = (value: string) => value.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");

/** The request that sends `note`, in the form each kind of address takes. */
function requestFor({ kind, url }: Saved, note: Note) {
  const target = new URL(url);
  const headers: Record<string, string> = { "content-type": "application/json" };
  // fetch refuses an address with a name and password in it.
  if (target.username || target.password) {
    const credentials = `${decodeURIComponent(target.username)}:${decodeURIComponent(target.password)}`;
    headers.authorization = `Basic ${Buffer.from(credentials).toString("base64")}`;
    target.username = target.password = "";
  }
  let payload: Wire = { title: note.title, text: note.text, url: note.url };
  if (kind === "slack") {
    const text = slackText(note.text);
    payload = { text: `*${slackText(note.title)}*\n${note.url ? `<${note.url}|${text}>` : text}` };
  } else if (kind === "ntfy") {
    // As JSON it goes to the server's root, which takes any title. Sent to the topic, the title would be a header.
    const topic = /^(.*\/)([-\w]{1,64})\/?$/.exec(target.pathname);
    if (!topic) throw new Error("Add the topic to the address, such as https://ntfy.sh/my-topic.");
    target.pathname = topic[1]!;
    payload = { topic: topic[2], title: note.title, message: note.text, priority: note.urgent ? 4 : 3, click: note.url };
  }
  return { target: target.href, headers, body: JSON.stringify(payload) };
}

/** The start of an error answer: the reason in ntfy's or another JSON one, or the first line of a plain one such as Slack's. */
async function reasonIn(response: Response) {
  if (response.headers.get("content-type")?.includes("html")) return "";
  const reader = response.body?.getReader();
  const chunk = await reader?.read().catch(() => undefined);
  await reader?.cancel().catch(() => {});
  const text = new TextDecoder().decode(chunk?.value?.subarray(0, 2_000)).trim();
  try {
    const answer = JSON.parse(text) as { error?: unknown; message?: unknown } | null;
    return line(str(answer?.error) ?? str(answer?.message) ?? "");
  } catch {
    return line(text.split("\n")[0]!);
  }
}

/** `text` without the parts of the address that may be its secret, for a server or runtime that repeats them. */
function withoutSecrets(text: string, url: string) {
  const { pathname, search, searchParams, username, password } = new URL(url);
  const parts = [url, ...pathname.split("/"), search.slice(1), ...searchParams.values(), username, password].filter((part) => part.length >= 6);
  return parts.sort((a, b) => b.length - a.length).reduce((result, part) => result.replaceAll(part, "..."), text);
}

async function post(saved: Saved, note: Note) {
  const { target, headers, body } = requestFor(saved, note);
  const name = names[saved.kind];
  let response: Response;
  try {
    // Redirects are not followed, so only the address the user saved is ever called.
    response = await fetch(target, { method: "POST", headers, body, redirect: "manual", signal: AbortSignal.timeout(timeoutMs) });
  } catch (error) {
    // It may have arrived, and sending it again would tell the user twice.
    if (error instanceof Error && error.name === "TimeoutError") throw new SendFailed(`${name} did not answer within ${timeoutMs / 1000} seconds.`, false);
    throw new SendFailed(withoutSecrets(`${name} could not be reached: ${message(error)}`, saved.url), true);
  }
  const redirected = response.status >= 300 && response.status < 400;
  if (response.ok || redirected) {
    await response.body?.cancel().catch(() => {});
    if (!redirected) return;
    throw new SendFailed(`${name} answered ${response.status}, a redirect. Use the address it leads to.`, false);
  }
  const reason = withoutSecrets(await reasonIn(response), saved.url);
  throw new SendFailed(`${name} answered ${response.status}${reason ? `: ${reason}` : ""}`, response.status === 429 || response.status >= 500);
}

/**
 * Sends one message to the user's address when a thread needs them, finishes or fails. It holds the project's name,
 * the thread's title and a link, never messages, code or errors.
 *
 * The address is a secret: Slack's holds a token, and an ntfy topic is its own password. Only the dashboard sets it. Its
 * user already controls VM Bridge, so it may be on a private network, where people run their own ntfy.
 */
export class Notifications {
  retryDelaysMs = [2_000, 15_000];
  private closed = false;
  /** The latest alert of each kind for each thread, for one that goes away and comes back, such as while T3 restarts. */
  private readonly told = new Map<string, string>();

  constructor(
    private readonly secrets: Secrets,
    private readonly settings: Settings,
    private readonly store: Store,
    private readonly traffic: Traffic,
  ) {}

  /** What the dashboard may show of the address. */
  address(): NotificationAddress | null {
    const saved = this.saved();
    return saved && { kind: saved.kind, host: new URL(saved.url).host };
  }

  save(kind: NotificationKind, input: string) {
    const url = URL.parse(input);
    if (!url || !["https:", "http:"].includes(url.protocol)) throw new Error("Use a full address that starts with https://.");
    const saved = { kind, url: url.href };
    requestFor(saved, { title: "", text: "", urgent: false });
    this.secrets.set(secretName, JSON.stringify(saved));
  }

  remove() {
    this.secrets.set(secretName, null);
  }

  /** Sends one message now, and fails with what went wrong. */
  async test() {
    const saved = this.saved();
    if (!saved) throw new Error("Save an address first.");
    await post(saved, { title: "VM Bridge test", text: "Notifications work.", urgent: false });
  }

  /** A VM reported `thread`. `before` is the row it last reported for it, also across restarts, so only a change is told. */
  threadChanged(vmId: string, thread: Row, before: Row | undefined) {
    const alert = threadAlert(thread);
    if (!alert) return;
    const previous = before && threadAlert(before);
    if (previous?.state === alert.state && previous.id === alert.id) return;
    // A thread first seen with a result, such as a copy of a finished one, did not just get it.
    if ((alert.state === "done" || alert.state === "failed") && (!before || needsNoResult(thread))) return;
    const key = `${alert.state} ${thread.id}`;
    if (this.told.get(key) === alert.id) return;
    this.told.set(key, alert.id);
    void this.send(vmId, thread, alert.state);
  }

  close() {
    this.closed = true;
  }

  private saved(): Saved | null {
    const value = this.secrets.get(secretName);
    return value ? (JSON.parse(value) as Saved) : null;
  }

  /** Never rejects: a failure ends in the log. */
  private async send(vmId: string, thread: Row, state: Alert["state"]) {
    for (let attempt = 0; !this.closed; attempt++) {
      try {
        const saved = this.saved();
        if (!saved) return;
        const project = this.store.project(str(thread.projectId) ?? "")?.title ?? "Thread";
        await post(saved, {
          title: line(`${project} ${happened[state]}`),
          text: line(str(thread.title) ?? "") || "Untitled",
          url: `${threadLinks}${segment(this.settings.get("bridgeId"))}/${segment(thread.id)}`,
          urgent: state === "approval" || state === "input",
        });
        return;
      } catch (error) {
        const delay = error instanceof SendFailed && error.retry ? this.retryDelaysMs[attempt] : undefined;
        if (delay === undefined) {
          if (!this.closed) this.traffic.record({ kind: "system", operation: "Send notification", vmId, status: "error", reason: message(error) });
          return;
        }
        await sleep(delay);
      }
    }
  }
}
