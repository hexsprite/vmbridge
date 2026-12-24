import { useEffect, useState } from "react";
import { toast } from "sonner";
import { HugeiconsIcon } from "@hugeicons/react";
import { LinkSquare02Icon } from "@hugeicons/core-free-icons";
import type { GitHubAppForm, GitHubAppInfo, GitHubRepositoryAccess, Overview } from "@vmbridge/contracts";
import { Button } from "@/components/ui/button";
import { Field, FieldDescription, FieldError, FieldLabel } from "@/components/ui/field";
import { Input } from "@/components/ui/input";
import { Item, ItemActions, ItemContent, ItemDescription, ItemMedia, ItemTitle } from "@/components/ui/item";
import { useAction } from "@/hooks/use-action";
import { ConfirmButton } from "./Accounts.tsx";
import { api } from "./api.ts";
import { Section } from "./Page.tsx";

/** GitHub takes the filled in app only as a form posted by the browser. */
function post({ action, manifest }: GitHubAppForm) {
  const form = document.createElement("form");
  form.method = "post";
  form.action = action;
  const input = document.createElement("input");
  input.type = "hidden";
  input.name = "manifest";
  input.value = manifest;
  form.append(input);
  document.body.append(form);
  form.submit();
}

/** Apps the user makes on GitHub, whose tokens last an hour and cover only the repositories on each VM. */
export function GitHubApps({ overview }: { overview: Overview }) {
  const { githubApps: apps, githubAccess: access } = overview;
  const [adding, setAdding] = useState(false);
  const action = useAction();
  const check = () => action.run(() => api("/github/apps/check", { body: {} }));

  // Back from GitHub, which says in the address what happened there: an app was made, or its repositories were chosen.
  useEffect(() => {
    const url = new URL(location.href);
    const [code, state] = [url.searchParams.get("code"), url.searchParams.get("state")];
    const chosen = url.searchParams.has("installation_id");
    if (!(code && state) && !chosen) return;
    for (const name of ["code", "state", "installation_id", "setup_action"]) url.searchParams.delete(name);
    history.replaceState(history.state, "", url);
    if (!code || !state) return void check();
    void action.run(async () => {
      const app = await api<GitHubAppInfo>("/github/apps", { body: { code, state } });
      // The app reaches nothing until its repositories are chosen, which is GitHub's next page.
      location.assign(app.installUrl);
    });
  }, []);

  return (
    <Section
      title="GitHub App"
      actions={
        apps.length > 0 &&
        !adding && (
          <Button variant="outline" size="lg" className="h-9" onClick={() => setAdding(true)}>
            Add another account
          </Button>
        )
      }
    >
      <p className="text-sm text-muted-foreground">
        VMs get tokens that last an hour and cover only the repositories on each VM. Pull requests come from the app, and commits stay yours. If VM Bridge is off for an hour, running VMs cannot
        push until it is back.
      </p>
      {apps.map((app) => (
        <AppItem key={app.id} app={app} saved={overview.github !== null || overview.githubOwners.some(({ owner }) => owner === app.owner.toLowerCase())} busy={action.busy} onCheck={() => void check()} />
      ))}
      {access.length > 0 && <Access access={access} />}
      {action.error && <FieldError>{action.error}</FieldError>}
      {(apps.length === 0 || adding) && <NewApp onCancel={adding ? () => setAdding(false) : undefined} />}
    </Section>
  );
}

function AppItem({ app, saved, busy, onCheck }: { app: GitHubAppInfo; saved: boolean; busy: boolean; onCheck: () => void }) {
  const action = useAction();
  const remove = () =>
    void action
      .run(() => api(`/github/apps/${app.id}`, { method: "DELETE" }))
      .then((ok) => {
        if (ok) toast.success("Removed here. Delete the app on GitHub too.", { action: { label: "Open GitHub", onClick: () => window.open(app.settingsUrl, "_blank", "noreferrer") } });
      });
  return (
    <Item variant="outline">
      <ItemMedia>
        <img src={app.avatarUrl} alt="" referrerPolicy="no-referrer" className="size-10 rounded-full" />
      </ItemMedia>
      <ItemContent>
        <ItemTitle>{app.name}</ItemTitle>
        <ItemDescription className={app.error ? "text-destructive" : undefined}>{app.error ?? action.error ?? (app.installed ? `On @${app.owner}` : `Not installed on @${app.owner} yet`)}</ItemDescription>
      </ItemContent>
      <ItemActions className="flex-wrap">
        <Button asChild variant={app.installed ? "outline" : "default"} size="sm">
          <a href={app.installUrl}>{app.installed ? "Choose repositories" : "Install on GitHub"}</a>
        </Button>
        <Button variant="outline" size="sm" disabled={busy} onClick={onCheck}>
          Check again
        </Button>
        <ConfirmButton label="Remove" title={`Remove ${app.name}?`} disabled={action.busy} onConfirm={remove}>
          {saved ? `VMs with repositories of @${app.owner} get your saved token again.` : `VMs can no longer read private repositories of @${app.owner}, or push to any.`}
        </ConfirmButton>
      </ItemActions>
    </Item>
  );
}

const accessLabels = {
  none: { label: "No access", className: "text-destructive" },
  token: { label: "Saved token", className: "text-warning" },
  app: { label: "One-hour token", className: "text-success" },
} satisfies Record<GitHubRepositoryAccess["access"], { label: string; className: string }>;
const accessOrder = Object.keys(accessLabels);

function Access({ access }: { access: GitHubRepositoryAccess[] }) {
  const sorted = access.toSorted((a, b) => accessOrder.indexOf(a.access) - accessOrder.indexOf(b.access) || a.repo.localeCompare(b.repo));
  return (
    <div className="flex flex-col gap-2">
      <ul className="max-h-80 divide-y overflow-y-auto rounded-xl border bg-card text-sm">
        {sorted.map(({ repo, access }) => (
          <li key={repo} className="flex items-center gap-3 px-3.5 py-2.5">
            <span className="min-w-0 flex-1 break-words">{repo}</span>
            <span className={`shrink-0 text-[13px] ${accessLabels[access].className}`}>{accessLabels[access].label}</span>
          </li>
        ))}
      </ul>
      {sorted[0]?.access !== "app" && <p className="text-[13px] text-muted-foreground">For the others, choose them in the app, or add an app for their account.</p>}
    </div>
  );
}

function NewApp({ onCancel }: { onCancel?: () => void }) {
  const [organization, setOrganization] = useState("");
  const action = useAction();
  return (
    <form
      className="flex flex-col gap-6"
      onSubmit={(event) => {
        event.preventDefault();
        void action.run(async () => post(await api<GitHubAppForm>("/github/apps/start", { body: { organization: organization.trim() || null } })));
      }}
    >
      <Field>
        <FieldLabel htmlFor="github-app-organization">Organization</FieldLabel>
        <Input id="github-app-organization" className="h-9" autoComplete="off" spellCheck={false} value={organization} onChange={(event) => setOrganization(event.target.value)} />
        <FieldDescription>Leave it empty for your own account. GitHub then asks you to create the app and to choose its repositories.</FieldDescription>
      </Field>
      {action.error && <FieldError>{action.error}</FieldError>}
      <div className="flex gap-2">
        <Button type="submit" size="lg" className="h-9 px-4" disabled={action.busy}>
          Create on GitHub
          <HugeiconsIcon icon={LinkSquare02Icon} data-icon="inline-end" strokeWidth={1.75} />
        </Button>
        {onCancel && (
          <Button type="button" variant="ghost" size="lg" className="h-9" onClick={onCancel}>
            Cancel
          </Button>
        )}
      </div>
    </form>
  );
}
