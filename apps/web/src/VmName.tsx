import { useRef, useState } from "react";
import { HugeiconsIcon } from "@hugeicons/react";
import { PencilEdit02Icon } from "@hugeicons/core-free-icons";
import { vmNameMaxLength, type VmInfo } from "@vmbridge/contracts";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { useAction } from "@/hooks/use-action";
import { api } from "./api.ts";

/** The VM's name in its details, which turns into a field to rename it. Left empty, it gets its automatic name back. */
export function VmName({ vm, title, subtitle }: { vm: VmInfo; title: string; subtitle: string | null }) {
  const [draft, setDraft] = useState<string | null>(null);
  const save = useAction();
  const edit = useRef<HTMLButtonElement>(null);
  const close = () => {
    setDraft(null);
    save.setError(null);
    // Once the button is back, the keyboard goes on from it.
    setTimeout(() => edit.current?.focus());
  };
  if (draft === null) {
    return (
      <div className="min-w-0 flex-1">
        <div className="flex items-center gap-1">
          <div className="truncate font-semibold">{title}</div>
          <Button ref={edit} variant="ghost" size="icon-sm" className="text-muted-foreground" aria-label="Rename" onClick={() => setDraft(title)}>
            <HugeiconsIcon icon={PencilEdit02Icon} strokeWidth={1.75} />
          </Button>
        </div>
        {subtitle && <div className="truncate text-xs text-muted-foreground">{subtitle}</div>}
      </div>
    );
  }
  const name = draft.trim();
  return (
    <form
      className="flex min-w-0 flex-1 flex-col gap-1.5"
      onSubmit={(event) => {
        event.preventDefault();
        // The automatic name, unchanged, is not one the user gave.
        if (name === title) close();
        else void save.run(() => api(`/vms/${vm.id}`, { method: "PUT", body: { name } })).then((ok) => ok && close());
      }}
      onKeyDown={(event) => {
        if (event.key !== "Escape") return;
        // Closes the field, not the details.
        event.preventDefault();
        close();
      }}
    >
      <div className="flex gap-2">
        <Input
          autoFocus
          aria-label="Name"
          placeholder="Automatic"
          maxLength={vmNameMaxLength}
          value={draft}
          onChange={(event) => setDraft(event.target.value)}
          onFocus={(event) => event.target.select()}
        />
        <Button type="submit" disabled={save.busy}>
          Save
        </Button>
      </div>
      {save.error && <p className="text-xs text-destructive">{save.error}</p>}
    </form>
  );
}
