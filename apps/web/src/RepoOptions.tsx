import { useId, type ReactNode } from "react";
import { agentKinds, type AgentKind, type Overview, type RepoRule } from "@vmbridge/contracts";
import { Dialog, DialogContent, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { Field, FieldContent, FieldDescription, FieldError, FieldLabel, FieldTitle } from "@/components/ui/field";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { Switch } from "@/components/ui/switch";
import { agentNames } from "./Accounts.tsx";
import { RepoVariables } from "./Environment.tsx";

/** What a repository's row says about its options, in a few words each. */
export const optionNotes = ({ separate, env, vmPerThread }: RepoRule) => [
  ...(vmPerThread ? ["New VM for each thread"] : []),
  ...(separate ? ["Kept separate"] : []),
  ...(env?.length ? [`${env.length} ${env.length === 1 ? "variable" : "variables"} of its own`] : []),
];

function Option({
  label,
  description,
  checked,
  disabled,
  onChange,
}: {
  label: string;
  description?: ReactNode;
  checked: boolean;
  disabled: boolean;
  onChange: (checked: boolean) => void;
}) {
  const id = useId();
  return (
    <Field orientation="horizontal">
      <FieldContent>
        <FieldLabel htmlFor={id}>{label}</FieldLabel>
        {description && <FieldDescription className="text-[13px]">{description}</FieldDescription>}
      </FieldContent>
      <Switch id={id} checked={checked} disabled={disabled} onCheckedChange={onChange} />
    </Field>
  );
}

const everyAgent = "all";

/** What sets a repository's VMs apart from the ones others share. Each change saves at once. */
export function RepoOptionsDialog({
  overview,
  rule,
  busy,
  error,
  onChange,
  onRules,
  onClose,
}: {
  overview: Overview;
  rule: RepoRule;
  busy: boolean;
  error: string | null;
  onChange: (change: Partial<RepoRule>) => void;
  /** Every rule, as the server saved them with a changed variable. */
  onRules: (rules: RepoRule[]) => void;
  onClose: () => void;
}) {
  const { separate } = rule;
  const provider = overview.providers.find((entry) => entry.id === (rule.provider ?? overview.defaultProvider));
  // Their disks can hold what other repositories left there.
  const reused = provider?.existingMachines === true;
  const signedIn = agentKinds.filter((agent) => overview.agents.some((profile) => profile.agent === agent && profile.inUse));
  return (
    <Dialog open onOpenChange={(open) => !open && onClose()}>
      <DialogContent className="max-h-[calc(100dvh-2rem)] overflow-y-auto sm:max-w-lg">
        <DialogHeader className="min-w-0 pr-8">
          <DialogTitle className="break-words">Options for {rule.repo}</DialogTitle>
        </DialogHeader>
        <div className="flex flex-col gap-4">
          <Option
            label="New VM for each thread"
            description={
              reused
                ? `Not available on ${provider.label}, which reuses your own machines.`
                : "Archive a thread and its VM is deleted, conversation included, once all its work is pushed."
            }
            checked={rule.vmPerThread === true}
            disabled={busy || (reused && !rule.vmPerThread)}
            onChange={(on) => onChange({ vmPerThread: on || undefined })}
          />
          <Option
            label="Keep separate"
            description={
              reused && !separate
                ? `Not available on ${provider.label}, which reuses your own machines.`
                : "New threads get a VM no other repository uses, without the environment variables every VM gets."
            }
            checked={separate !== undefined}
            disabled={busy || (reused && !separate)}
            onChange={(on) => onChange({ separate: on ? { github: false, agent: signedIn[0] ?? "claude" } : undefined })}
          />
          {separate && (
            <div className="flex flex-col gap-4 border-l pl-4">
              <Option label="Allow the GitHub token" checked={separate.github} disabled={busy} onChange={(github) => onChange({ separate: { ...separate, github } })} />
              <Field orientation="horizontal">
                <FieldLabel htmlFor="separate-agent">Agent sign-in</FieldLabel>
                <Select
                  value={separate.agent ?? everyAgent}
                  onValueChange={(value) => onChange({ separate: { ...separate, agent: value === everyAgent ? null : (value as AgentKind) } })}
                >
                  <SelectTrigger id="separate-agent" size="sm" className="w-36" disabled={busy}>
                    <SelectValue />
                  </SelectTrigger>
                  <SelectContent>
                    {agentKinds.map((agent) => (
                      <SelectItem key={agent} value={agent}>
                        {agentNames[agent]}
                      </SelectItem>
                    ))}
                    <SelectItem value={everyAgent}>All agents</SelectItem>
                  </SelectContent>
                </Select>
              </Field>
            </div>
          )}
          {error && <FieldError>{error}</FieldError>}
          <Field>
            <FieldTitle>Environment variables</FieldTitle>
            <FieldDescription className="text-[13px]">Only its VMs get these, and other repositories stay off those VMs.</FieldDescription>
            <RepoVariables rule={rule} onChange={onRules} />
          </Field>
        </div>
      </DialogContent>
    </Dialog>
  );
}
