import { useState, type ReactNode } from "react";
import { parseAsString, useQueryState } from "nuqs";
import { toast } from "sonner";
import { HugeiconsIcon } from "@hugeicons/react";
import { LinkSquare02Icon, SecurityWarningIcon, Tick02Icon } from "@hugeicons/core-free-icons";
import type { AgentProfile, HeldCredential, Overview, VmInfo } from "@vmbridge/contracts";
import { Button } from "@/components/ui/button";
import { ContextMenuItem } from "@/components/ui/context-menu";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { FieldError } from "@/components/ui/field";
import { Input } from "@/components/ui/input";
import { Textarea } from "@/components/ui/textarea";
import { useAction } from "@/hooks/use-action";
import { interrupts, moving } from "@/lib/vm-status";
import { agentNames, ClaudeForm, CodexForm } from "./Accounts.tsx";
import { api } from "./api.ts";

/** The VM the dialog is open for, in the URL, so the VM's menu can close before it opens. */
const useDistrustVm = () => useQueryState("distrust", parseAsString);
/** An old or unfinished copy from a move is marked with the VM that has its work. */
const shown = (vm: VmInfo) => Boolean(vm.distrusted) || (!vm.movedTo && !vm.movingFrom);
const label = (vm: VmInfo) => (vm.distrusted ? "What it held" : "I don't trust this VM");

export function DistrustItem({ vm }: { vm: VmInfo }) {
  const [, open] = useDistrustVm();
  if (!shown(vm)) return null;
  return (
    <ContextMenuItem onSelect={() => void open(vm.id)}>
      <HugeiconsIcon icon={SecurityWarningIcon} strokeWidth={1.75} />
      {label(vm)}
    </ContextMenuItem>
  );
}

export function DistrustButton({ vm }: { vm: VmInfo }) {
  const [, open] = useDistrustVm();
  if (!shown(vm)) return null;
  return (
    <Button variant="ghost" size="lg" className="w-full text-muted-foreground" onClick={() => void open(vm.id)}>
      <HugeiconsIcon icon={SecurityWarningIcon} data-icon="inline-start" strokeWidth={1.75} />
      {label(vm)}
    </Button>
  );
}

/** Asks before it cuts a VM off, then lists what the VM held, each with where to revoke it and a field for a new value. */
export function Distrust({ overview }: { overview: Overview }) {
  const [id, open] = useDistrustVm();
  const vm = overview.vms.find((entry) => entry.id === id);
  if (!vm) return null;
  const close = () => void open(null);
  return (
    <Dialog open onOpenChange={(next) => !next && close()}>
      <DialogContent className="flex max-h-[calc(100dvh-2rem)] flex-col sm:max-w-xl">
        {vm.distrusted ? <Held vm={vm} held={vm.distrusted.held} overview={overview} onClose={close} /> : <Confirm vm={vm} onClose={close} />}
      </DialogContent>
    </Dialog>
  );
}

function Confirm({ vm, onClose }: { vm: VmInfo; onClose: () => void }) {
  const action = useAction();
  const running = [...(vm.move && moving(vm) ? [`The move to ${vm.move.providerLabel}.`] : []), ...interrupts(vm, vm.name)];
  return (
    <>
      <DialogHeader>
        <DialogTitle>Stop trusting {vm.name}?</DialogTitle>
        <DialogDescription>
          {vm.provider === "ssh"
            ? "VM Bridge stops T3 and OpenCode on this machine, never starts them again and sends them nothing more. The machine stays on, and other programs an agent started there can go on."
            : "VM Bridge stops this VM, never wakes it and sends it nothing more."}{" "}
          Its files stay, and its repositories get another VM for new work. Next, you see what it held and can replace it.
        </DialogDescription>
      </DialogHeader>
      {running.length > 0 && (
        <div className="flex min-h-0 flex-col gap-2 rounded-lg border border-warning/40 bg-warning/10 p-3">
          <p className="font-medium">This ends now</p>
          <ul className="flex list-disc flex-col gap-1 overflow-y-auto pl-4.5">
            {running.map((line, index) => (
              <li key={index} className="break-words">
                {line}
              </li>
            ))}
          </ul>
        </div>
      )}
      {action.error && <FieldError>{action.error}</FieldError>}
      <DialogFooter>
        <Button variant="outline" onClick={onClose}>
          Cancel
        </Button>
        <Button variant="destructive" disabled={action.busy} onClick={() => void action.run(() => api(`/vms/${vm.id}/distrust`, { body: {} }))}>
          {action.busy ? "Stopping" : "Stop this VM"}
        </Button>
      </DialogFooter>
    </>
  );
}

function Held({ vm, held, overview, onClose }: { vm: VmInfo; held: HeldCredential[]; overview: Overview; onClose: () => void }) {
  const own = `VM Bridge already replaced the passwords it made for this VM${overview.githubApps.some((app) => app.installed) ? " and ended its GitHub App tokens, which last an hour at most" : ""}.`;
  const action = useAction();
  const ssh = vm.provider === "ssh";
  const trust = () =>
    void action
      .run(() => api(`/vms/${vm.id}/trust`, { body: {} }))
      .then((ok) => {
        if (!ok) return;
        toast.success(`${vm.name} is trusted again. It gets the current sign-ins when it wakes.`);
        onClose();
      });
  return (
    <>
      <DialogHeader>
        <DialogTitle>What {vm.name} held</DialogTitle>
        {vm.state === "error" ? (
          <p className="break-words text-destructive">
            It may still be running: {vm.error} VM Bridge keeps trying to stop it. You can also stop it {ssh ? "on the machine itself" : `at ${vm.providerLabel}`}.
          </p>
        ) : (
          <DialogDescription>
            {!["sleeping", "gone"].includes(vm.state) ? "VM Bridge is stopping it." : ssh ? "T3 and OpenCode are stopped there. The machine stays on, and other programs an agent started can still run." : "The VM is stopped."}{" "}
            {held.length > 0
              ? "Copies of these still work until you revoke them."
              : "It held no sign-ins or variables you need to replace."}{" "}
            {own}
            {vm.existingMachine && " Keys of your own on that machine are not listed here."}
          </DialogDescription>
        )}
      </DialogHeader>
      {held.length > 0 && (
        <ul className="-mx-4 flex min-h-0 flex-col divide-y overflow-y-auto border-y">
          {held.map((entry) => (
            <HeldRow key={`${entry.kind} ${entry.method} ${entry.profileId ?? entry.name}`} entry={entry} profile={overview.agents.find((profile) => profile.id === entry.profileId)} />
          ))}
        </ul>
      )}
      {action.error && <FieldError>{action.error}</FieldError>}
      <DialogFooter className={held.length > 0 ? "-mt-4 border-t-0" : undefined}>
        <Button variant="ghost" className="sm:mr-auto" disabled={action.busy} onClick={trust}>
          Trust it again
        </Button>
        <Button onClick={onClose}>Done</Button>
      </DialogFooter>
    </>
  );
}

/** Looked up as it is shown: Accounts imports the VMs page, which imports this, so its names are not there yet as this loads. */
const kindName = (kind: HeldCredential["kind"]) => (kind === "github" || kind === "github-owner" ? "GitHub token" : kind === "env" ? "Variable" : agentNames[kind]);

/** The page that revokes it. Null when only the person knows where it came from. */
function revokeLink({ method }: HeldCredential, profile?: AgentProfile): { url: string; label: string } | null {
  if (method === "classic") return { url: "https://github.com/settings/tokens", label: "Revoke on GitHub" };
  if (method === "fine-grained") return { url: "https://github.com/settings/personal-access-tokens", label: "Revoke on GitHub" };
  // OpenAI has no page for one sign-in: "Log out all" under Active sessions ends them together.
  if (method === "chatgpt") return { url: "https://chatgpt.com/#settings/Security", label: "Log out all in ChatGPT" };
  if (method === "setup-token") return { url: "https://claude.ai/settings/claude-code", label: "Revoke on claude.ai" };
  if (method === "api-key") return { url: "https://opencode.ai/auth", label: "Revoke at OpenCode" };
  // Its detail is the address it goes to, when that is not Anthropic's own.
  if (method === "auth-token" && profile && !profile.detail) return { url: "https://platform.claude.com/settings/keys", label: "Revoke at Anthropic" };
  return null;
}

function HeldRow({ entry, profile }: { entry: HeldCredential; profile?: AgentProfile }) {
  const revoke = revokeLink(entry, profile);
  const name = entry.kind === "github" ? `@${entry.name}, ${entry.method}` : entry.kind === "github-owner" ? `For ${entry.name}, ${entry.method}` : entry.name;
  const replaced = () => void toast.success("Saved. Your other VMs get it as soon as nothing is running on them.");
  return (
    <li className="flex flex-col gap-3 p-4">
      <div className="flex flex-wrap items-center gap-x-3 gap-y-1.5">
        <span className="flex min-w-0 flex-1 flex-col gap-0.5">
          <span className="font-medium">{kindName(entry.kind)}</span>
          {name && <span className={entry.kind === "env" ? "break-all font-mono text-[13px] text-muted-foreground" : "break-words text-muted-foreground"}>{name}</span>}
        </span>
        {revoke ? (
          <Button asChild variant="outline" size="sm">
            <a href={revoke.url} target="_blank" rel="noreferrer">
              {revoke.label}
              <HugeiconsIcon icon={LinkSquare02Icon} data-icon="inline-end" strokeWidth={1.75} />
            </a>
          </Button>
        ) : (
          <span className="text-[13px] text-muted-foreground">Revoke it where you made it</span>
        )}
      </div>
      {entry.earlier > 0 && (
        <p className="text-[13px] text-warning">
          The VM also had {entry.earlier === 1 ? "an earlier value" : `${entry.earlier} earlier values`}. Revoke {entry.earlier === 1 ? "it" : "them"} too.
        </p>
      )}
      {entry.inUse ? (
        <Replace entry={entry} profile={profile} onDone={replaced} />
      ) : (
        <p className="flex items-center gap-1.5 text-[13px] text-success">
          <HugeiconsIcon icon={Tick02Icon} className="size-4" strokeWidth={2} />
          VM Bridge no longer uses it
        </p>
      )}
    </li>
  );
}

function Replace({ entry, profile, onDone }: { entry: HeldCredential; profile?: AgentProfile; onDone: () => void }): ReactNode {
  if (entry.kind === "github") return <NewValue label="New GitHub token" placeholder="github_pat_..." onSave={(token) => api("/github", { method: "PUT", body: { token } })} onDone={onDone} />;
  if (entry.kind === "github-owner")
    return <NewValue label={`New GitHub token for ${entry.name}`} placeholder="github_pat_..." onSave={(token) => api(`/github/owner?owner=${encodeURIComponent(entry.name)}`, { method: "PUT", body: { token } })} onDone={onDone} />;
  if (entry.kind === "env") return <NewValue label={`New value of ${entry.name}`} multiline onSave={(value) => api(`/env/${encodeURIComponent(entry.name)}`, { method: "PUT", body: { value } })} onDone={onDone} />;
  if (!profile) return null;
  if (profile.method === "chatgpt") return <CodexForm replaces={profile.id} onDone={onDone} />;
  if (profile.method === "setup-token") return <ClaudeForm replaces={profile.id} onDone={onDone} />;
  const { agent, method, detail, id } = profile;
  return <NewValue label={`New ${agentNames[agent]} key`} onSave={(token) => api("/agents", { body: { agent, method, token, baseUrl: detail, replaces: id } })} onDone={onDone} />;
}

function NewValue({ label, placeholder = "New value", multiline, onSave, onDone }: { label: string; placeholder?: string; multiline?: boolean; onSave: (value: string) => Promise<unknown>; onDone: () => void }) {
  const [value, setValue] = useState("");
  const action = useAction();
  const field = { "aria-label": label, placeholder, autoComplete: "off", value, readOnly: action.busy };
  return (
    <form
      className="flex flex-col gap-2"
      onSubmit={(event) => {
        event.preventDefault();
        void action.run(() => onSave(value)).then((ok) => ok && onDone());
      }}
    >
      <div className="flex items-start gap-2">
        {multiline ? (
          <Textarea {...field} rows={1} spellCheck={false} className="min-h-8 flex-1 resize-none py-1.5 font-mono" onChange={(event) => setValue(event.target.value)} />
        ) : (
          <Input {...field} type="password" className="h-8 flex-1" onChange={(event) => setValue(event.target.value)} />
        )}
        <Button type="submit" size="sm" className="h-8 px-3" disabled={action.busy || !value.trim()}>
          Replace
        </Button>
      </div>
      {action.error && <FieldError>{action.error}</FieldError>}
    </form>
  );
}
