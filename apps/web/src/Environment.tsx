import { useRef, useState, type ClipboardEvent } from "react";
import { toast } from "sonner";
import { HugeiconsIcon } from "@hugeicons/react";
import { Add01Icon, Cancel01Icon, Delete02Icon, PencilEdit02Icon } from "@hugeicons/core-free-icons";
import { envUndoMs, type Overview, type RepoRule } from "@vmbridge/contracts";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { FieldError } from "@/components/ui/field";
import { Input } from "@/components/ui/input";
import { Textarea } from "@/components/ui/textarea";
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip";
import { useAction } from "@/hooks/use-action";
import { parseEnvPaste } from "@/lib/env-paste";
import { api } from "./api.ts";
import { Row, useList } from "./motion.tsx";
import { Section } from "./Page.tsx";

/** A pasted variable waiting to be saved. */
interface Draft {
  name: string;
  value: string;
}

const plural = (count: number, word: string) => `${count} ${count === 1 ? word : `${word}s`}`;

/** Environment variables every VM gets. */
export function Environment({ overview }: { overview: Overview }) {
  const pending = overview.vms.filter((vm) => vm.updatePending).length;
  return (
    <Section title="Environment variables" actions={overview.env.length > 0 && <Badge variant="secondary">{overview.env.length}</Badge>}>
      <div className="flex flex-col gap-3">
        <VariableList
          names={overview.env}
          onSave={(vars) => api("/env", { method: "PUT", body: { vars } })}
          onRemove={(name) => api(`/env/${encodeURIComponent(name)}`, { method: "DELETE" })}
          onUndo={(name) => api(`/env/${encodeURIComponent(name)}/undo`, { body: {} })}
        />
        <p className="text-[13px] text-muted-foreground">
          Agents and shells on every VM get these. A VM applies changes once nothing runs on it, or when it wakes.
          {pending > 0 && ` Not applied yet on ${pending} ${pending === 1 ? "VM" : "VMs"}.`}
        </p>
      </div>
    </Section>
  );
}

/** Variables only one repository's VMs get. `onChange` gets every rule as saved. */
export function RepoVariables({ rule, onChange }: { rule: RepoRule; onChange: (rules: RepoRule[]) => void }) {
  return (
    <VariableList
      names={rule.env ?? []}
      onSave={async (vars) => onChange(await api<RepoRule[]>("/repo-env", { method: "PUT", body: { repo: rule.repo, vars } }))}
      onRemove={async (name) => onChange(await api<RepoRule[]>(`/repo-env/${encodeURIComponent(name)}?${new URLSearchParams({ repo: rule.repo })}`, { method: "DELETE" }))}
    />
  );
}

/** Variables by name, to add, change and remove. Values are write-only: the server never sends them back. */
function VariableList({ names, onSave, onRemove, onUndo }: {
  names: string[];
  onSave: (vars: Record<string, string>) => Promise<unknown>;
  onRemove: (name: string) => Promise<unknown>;
  /** Brings a removed one back, for a short while after. */
  onUndo?: (name: string) => Promise<unknown>;
}) {
  const [name, setName] = useState("");
  const [value, setValue] = useState("");
  const [drafts, setDrafts] = useState<Draft[]>([]);
  const valueInput = useRef<HTMLTextAreaElement>(null);
  const action = useAction();
  const key = name.trim();
  const exists = names.includes(key);
  const rows = useList(names, (entry) => entry);

  // The server still has the value for a moment, so undoing never brings it here.
  const undo = (target: string, onUndo: (name: string) => Promise<unknown>) =>
    void onUndo(target).then(
      () => toast.success(`${target} is back.`),
      (error: Error) => toast.error(error.message),
    );

  const remove = (target: string) =>
    void action.run(() => onRemove(target)).then((ok) => {
      if (!ok) return;
      const removed = `${target} removed. If it was a secret, revoke it at its source too.`;
      if (!onUndo) return void toast.success(removed);
      const shown = toast.success(removed, {
        duration: Infinity,
        action: { label: "Undo", onClick: () => undo(target, onUndo) },
      });
      // A toast's own duration stops counting under the pointer, and the server's does not.
      setTimeout(() => toast.dismiss(shown), envUndoMs);
    });

  // Pasting `.env` text turns each `NAME=value` line into a draft to review before saving.
  const pasteMany = (event: ClipboardEvent, field: "name" | "value") => {
    const paste = parseEnvPaste(event.clipboardData.getData("text/plain"));
    if (!paste) return;
    // A single `X=y` pasted as a value is more likely the value itself, so the value field only takes clear lists.
    if (field === "value" && (value !== "" || paste.badLines.length > 0 || paste.assignments < 2)) return;
    event.preventDefault();
    if (paste.invalidNames.length > 0) toast.warning(`Skipped ${paste.invalidNames.join(", ")}. Names use letters, digits and underscores, not starting with a digit.`);
    if (paste.badLines.length > 0) toast.warning(`Skipped ${paste.badLines.length === 1 ? "line" : "lines"} ${paste.badLines.join(", ")}: not NAME=value.`);
    if (paste.vars.size === 0) return;
    setDrafts([...paste.vars].map(([name, value]) => ({ name, value })));
    setName("");
    setValue("");
  };

  // One request, so VMs update once. If the server refuses one, nothing is saved and the drafts stay for review.
  const saveDrafts = () =>
    void action
      .run(() => onSave(Object.fromEntries(drafts.map((draft) => [draft.name, draft.value]))))
      .then((ok) => {
        if (!ok) return;
        toast.success(`${plural(drafts.length, "variable")} saved. VMs get them as soon as nothing is running on them.`);
        setDrafts([]);
      });

  return (
    <div className="flex flex-col gap-3">
      <div className="divide-y overflow-hidden rounded-xl border bg-card">
        {rows.map((row) => {
          const entry = row.item;
          return (
            <Row key={row.id} row={row}>
              <div className="flex items-center gap-3 py-2 pr-2 pl-3.5">
                <code className="min-w-0 flex-1 truncate font-mono text-sm">{entry}</code>
                <span className="text-sm tracking-widest text-faint select-none">••••••</span>
                <div className="flex">
                  <Tooltip>
                    <TooltipTrigger asChild>
                      <Button
                        variant="ghost"
                        size="icon-sm"
                        aria-label={`Change ${entry}`}
                        className="text-muted-foreground"
                        disabled={action.busy || drafts.length > 0}
                        onClick={() => {
                          setName(entry);
                          setValue("");
                          valueInput.current?.focus();
                        }}
                      >
                        <HugeiconsIcon icon={PencilEdit02Icon} strokeWidth={1.75} />
                      </Button>
                    </TooltipTrigger>
                    <TooltipContent>Change</TooltipContent>
                  </Tooltip>
                  <Tooltip>
                    <TooltipTrigger asChild>
                      <Button
                        variant="ghost"
                        size="icon-sm"
                        aria-label={`Remove ${entry}`}
                        className="text-muted-foreground hover:text-destructive"
                        disabled={action.busy}
                        onClick={() => remove(entry)}
                      >
                        <HugeiconsIcon icon={Delete02Icon} strokeWidth={1.75} />
                      </Button>
                    </TooltipTrigger>
                    <TooltipContent>Remove</TooltipContent>
                  </Tooltip>
                </div>
              </div>
            </Row>
          );
        })}
        {drafts.length > 0 ? (
          <div className="divide-y bg-muted/30">
            {drafts.map((draft) => (
              <div key={draft.name} className="flex items-center gap-3 py-2 pr-2 pl-3.5">
                <div className="min-w-0 flex-1">
                  {/* Wrapped, not cut off: pasted names often share a long prefix, and the end is what tells them apart. */}
                  <code className="block font-mono text-sm break-all">{draft.name}</code>
                </div>
                {names.includes(draft.name) && <Badge variant="outline">Replaces</Badge>}
                <span className="text-sm tracking-widest text-faint select-none">••••••</span>
                <Tooltip>
                  <TooltipTrigger asChild>
                    <Button
                      variant="ghost"
                      size="icon-sm"
                      aria-label={`Leave out ${draft.name}`}
                      className="text-muted-foreground"
                      disabled={action.busy}
                      onClick={() => setDrafts((current) => current.filter((entry) => entry.name !== draft.name))}
                    >
                      <HugeiconsIcon icon={Cancel01Icon} strokeWidth={1.75} />
                    </Button>
                  </TooltipTrigger>
                  <TooltipContent>Leave out</TooltipContent>
                </Tooltip>
              </div>
            ))}
            <div className="flex justify-end gap-2 p-3">
              <Button variant="ghost" size="sm" className="h-8" disabled={action.busy} onClick={() => setDrafts([])}>
                Cancel
              </Button>
              <Button size="sm" className="h-8 px-3" disabled={action.busy} onClick={saveDrafts}>
                Save {plural(drafts.length, "variable")}
              </Button>
            </div>
          </div>
        ) : (
          <form
            className="flex flex-col gap-2 bg-muted/30 p-3 sm:flex-row sm:items-start"
            // The fields stay read-only while a save is pending, so clearing them after it cannot drop a newer draft.
            onSubmit={(event) => {
              event.preventDefault();
              void action.run(() => onSave({ [key]: value })).then((ok) => {
                if (!ok) return;
                toast.success(`${key} saved. VMs get it as soon as nothing is running on them.`);
                setName("");
                setValue("");
              });
            }}
          >
            <Input
              aria-label="Name"
              placeholder="NAME"
              className="h-8 font-mono sm:w-52"
              autoComplete="off"
              spellCheck={false}
              value={name}
              readOnly={action.busy}
              onChange={(event) => setName(event.target.value)}
              onPaste={(event) => pasteMany(event, "name")}
            />
            <Textarea
              ref={valueInput}
              aria-label="Value"
              placeholder={exists ? "New value" : "Value"}
              rows={1}
              className="min-h-8 flex-1 resize-none py-1.5 font-mono"
              autoComplete="off"
              spellCheck={false}
              value={value}
              readOnly={action.busy}
              onChange={(event) => setValue(event.target.value)}
              onPaste={(event) => pasteMany(event, "value")}
            />
            <Button type="submit" size="sm" className="h-8 px-3" disabled={action.busy || !key}>
              {!exists && <HugeiconsIcon icon={Add01Icon} data-icon="inline-start" strokeWidth={2} />}
              {exists ? "Save" : "Add"}
            </Button>
          </form>
        )}
      </div>
      {action.error && <FieldError>{action.error}</FieldError>}
    </div>
  );
}
