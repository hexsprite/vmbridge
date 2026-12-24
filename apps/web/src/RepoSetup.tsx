import { useEffect, useState } from "react";
import type { RepoSetup } from "@vmbridge/contracts";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { FieldError } from "@/components/ui/field";
import { useAction } from "@/hooks/use-action";
import { copyText } from "@/lib/clipboard";
import { setupPrompt } from "@/lib/setup-prompt";
import { cn } from "@/lib/utils";
import { api } from "./api.ts";
import { ScriptEditor } from "./ScriptEditor.tsx";

/** Which setup script a repository uses, and how installing its tools for new VMs goes. */
export function SetupStatus({ setup }: { setup: RepoSetup }) {
  const retry = useAction();
  const { snapshot, source, repo } = setup;
  const name = source === "file" ? "vb-init.sh" : "Setup script";
  const working = snapshot.state === "building" || (snapshot.state === "ready" && snapshot.updatingSince !== null);
  const failed = snapshot.state === "failed";
  return (
    <div className="flex items-start gap-2 text-[13px] text-muted-foreground">
      <span className={cn("mt-[7px] size-1.5 shrink-0 rounded-full", failed ? "bg-destructive" : working ? "bg-primary" : snapshot.state === "ready" ? "bg-success" : "bg-muted-foreground/50")} />
      <div className={cn("min-w-0 flex-1 break-words", failed && "text-destructive")}>
        {failed ? `Could not get the tools ready. ${snapshot.reason}` : name}
        {working && ": installing tools"}
        {snapshot.state === "ready" && !working && ": tools ready"}
        {snapshot.state === "unsupported" && ": runs on each new VM"}
        {retry.error && <FieldError>{retry.error}</FieldError>}
      </div>
      {failed && (
        <Button
          type="button"
          variant="outline"
          size="xs"
          disabled={retry.busy}
          onClick={() => void retry.run(() => api("/repo-setup/retry", { body: { repo } }))}
        >
          Retry
        </Button>
      )}
    </div>
  );
}

/** Copies the prompt that has an agent write the repository's vb-init.sh. */
function CopyPrompt({ repo }: { repo: string }) {
  const [result, setResult] = useState<"Copied" | "Copy failed" | null>(null);
  return (
    <Button
      type="button"
      variant="outline"
      size="xs"
      className="shrink-0"
      onClick={async (event) => {
        setResult((await copyText(setupPrompt(repo), event.currentTarget)) ? "Copied" : "Copy failed");
        setTimeout(() => setResult(null), 1500);
      }}
    >
      {result ?? "Copy prompt"}
    </Button>
  );
}

/**
 * Edits a repository's setup script. It starts from the repository's own vb-init.sh, and only a script that differs from
 * that file is saved, so the file's later changes keep reaching new VMs. `onSave` gets undefined to use the file.
 */
export function SetupScriptDialog({ repo, saved, onSave, onClose }: { repo: string; saved: string | undefined; onSave: (script: string | undefined) => Promise<boolean>; onClose: () => void }) {
  const [file, setFile] = useState<string | null>();
  const [draft, setDraft] = useState<string>();
  const reading = useAction();
  const saving = useAction();
  useEffect(() => {
    void reading.run(async () => {
      const read = await api<{ file: string | null }>(`/repo-setup?${new URLSearchParams({ repo })}`);
      // As the text field has it, so an unchanged file compares equal.
      setFile(read.file?.replaceAll("\r\n", "\n") ?? null);
    });
  }, [repo]);
  const text = draft ?? saved ?? file ?? "";
  // Until the file is read, there is no telling whether a script only repeats it. Without an answer, saving is up to the user.
  const unread = file === undefined && !reading.error;
  const save = (script: string | undefined) =>
    void saving
      .run(async () => {
        if (!(await onSave(script))) throw new Error("The setup script could not be saved.");
      })
      .then((ok) => ok && onClose());
  return (
    <Dialog open onOpenChange={(open) => !open && onClose()}>
      <DialogContent className="max-h-[calc(100dvh-2rem)] grid-rows-[auto_minmax(0,1fr)_auto] sm:max-w-2xl">
        <DialogHeader className="min-w-0 pr-8">
          <DialogTitle className="break-words">Setup script for {repo}</DialogTitle>
          <DialogDescription>Installs tools on the repository's VMs, before it is cloned. Do not put passwords or keys in it.</DialogDescription>
        </DialogHeader>
        <div className="-mx-1 flex min-h-0 flex-col gap-2 overflow-y-auto p-1">
          <ScriptEditor
            aria-label="Setup script"
            placeholder={unread ? "Loading" : "sudo apt-get update\nsudo apt-get install -y ffmpeg"}
            value={text}
            readOnly={saving.busy}
            onChange={(event) => setDraft(event.target.value)}
          />
          <div className="flex items-start justify-between gap-3 text-[13px] text-muted-foreground">
            <p>
              {file
                ? saved
                  ? "Used instead of vb-init.sh in the repository."
                  : "From vb-init.sh in the repository. A script saved here is used instead."
                : "Or have an agent add it to the repository as vb-init.sh."}
            </p>
            <CopyPrompt repo={repo} />
          </div>
          {reading.error && <FieldError>{reading.error}</FieldError>}
          {saving.error && <FieldError>{saving.error}</FieldError>}
        </div>
        <DialogFooter>
          {file && saved && (
            <Button type="button" variant="outline" className="sm:mr-auto" disabled={saving.busy} onClick={() => save(undefined)}>
              Use vb-init.sh
            </Button>
          )}
          <Button type="button" disabled={saving.busy || unread || draft === undefined} onClick={() => save(text.trim() && text !== file ? text : undefined)}>
            Save
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
