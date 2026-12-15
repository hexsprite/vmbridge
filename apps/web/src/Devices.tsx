import { useEffect, useState } from "react";
import { HugeiconsIcon } from "@hugeicons/react";
import { LaptopIcon, Link01Icon } from "@hugeicons/core-free-icons";
import type { ClientInfo, CreatedPairing, Overview, PairingLink, TrafficEvent } from "@vmbridge/contracts";
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
  AlertDialogTrigger,
} from "@/components/ui/alert-dialog";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Empty, EmptyDescription, EmptyHeader, EmptyMedia, EmptyTitle } from "@/components/ui/empty";
import { Field, FieldContent, FieldDescription, FieldError, FieldLabel } from "@/components/ui/field";
import { Input } from "@/components/ui/input";
import { Switch } from "@/components/ui/switch";
import { Item, ItemActions, ItemContent, ItemDescription, ItemGroup, ItemMedia, ItemTitle } from "@/components/ui/item";
import { useAction } from "@/hooks/use-action";
import { failingReason, sinceText } from "@/lib/devices";
import { ago, api, useTick } from "./api.ts";
import { CopyButton } from "./CopyButton.tsx";
import { Section } from "./Page.tsx";

export function Devices({ overview, traffic }: { overview: Overview; traffic: TrafficEvent[] }) {
  const now = useTick(15_000);
  const [links, setLinks] = useState<PairingLink[]>([]);
  const manage = useAction();

  const refresh = () => api<PairingLink[]>("/pairing").then(setLinks);
  useEffect(() => void refresh().catch(() => {}), [overview.clients.length]);

  const pending = links.filter((link) => !link.redeemedAt && link.expiresAt > now);

  return (
    <>
      <Pair onCreated={refresh} />

      <Section title="Paired devices" actions={overview.clients.length > 0 && <Badge variant="secondary">{overview.clients.length}</Badge>}>
        {overview.clients.length === 0 ? (
          <Empty className="border border-dashed">
            <EmptyHeader>
              <EmptyMedia variant="icon">
                <HugeiconsIcon icon={LaptopIcon} strokeWidth={1.75} />
              </EmptyMedia>
              <EmptyTitle>No devices yet</EmptyTitle>
              <EmptyDescription>Create a link above and open it in T3 Code.</EmptyDescription>
            </EmptyHeader>
          </Empty>
        ) : (
          <ItemGroup className="gap-2">
            {overview.clients.map((client) => (
              <Device
                key={client.id}
                client={client}
                failing={failingReason(client.id, traffic, now)}
                now={now}
                busy={manage.busy}
                onManageLinks={(manageLinks) => void manage.run(() => api(`/clients/${client.id}`, { method: "PUT", body: { manageLinks } }))}
                onRemove={() => void manage.run(() => api(`/clients/${client.id}`, { method: "DELETE" }))}
              />
            ))}
          </ItemGroup>
        )}
        {manage.error && <FieldError>{manage.error}</FieldError>}
      </Section>

      {pending.length > 0 && (
        <Section title="Unused links">
          <ItemGroup className="gap-2">
            {pending.map((link) => (
              <Item key={link.id} variant="outline" size="sm">
                <ItemMedia variant="icon">
                  <HugeiconsIcon icon={Link01Icon} strokeWidth={1.75} />
                </ItemMedia>
                <ItemContent>
                  <ItemTitle>{link.name}</ItemTitle>
                  <ItemDescription>Expires in {Math.max(1, Math.round((link.expiresAt - now) / 60_000))} min{!link.manageLinks && " · Link management off"}</ItemDescription>
                </ItemContent>
                <ItemActions>
                  <Button variant="ghost" disabled={manage.busy} onClick={() => void manage.run(() => api(`/pairing/${link.id}`, { method: "DELETE" }).then(refresh))}>
                    Cancel
                  </Button>
                </ItemActions>
              </Item>
            ))}
          </ItemGroup>
        </Section>
      )}
    </>
  );
}

function Pair({ onCreated }: { onCreated: () => Promise<void> }) {
  const [name, setName] = useState("");
  const [manageLinks, setManageLinks] = useState(true);
  const [created, setCreated] = useState<CreatedPairing | null>(null);
  const create = useAction();
  return (
    <Section title="Pair a device">
      <form
        className="flex flex-col gap-4"
        onSubmit={(event) => {
          event.preventDefault();
          void create.run(async () => {
            setCreated(await api<CreatedPairing>("/pairing", { body: { name, manageLinks } }));
            setName("");
            setManageLinks(true);
            await onCreated();
          });
        }}
      >
        <Field data-invalid={Boolean(create.error)}>
          <FieldLabel htmlFor="device-name">Device name</FieldLabel>
          <Input id="device-name" className="h-9" value={name} maxLength={60} onChange={(event) => setName(event.target.value)} placeholder="Work laptop" />
          {create.error && <FieldError>{create.error}</FieldError>}
        </Field>
        <Field orientation="horizontal">
          <Switch id="pair-manage-links" checked={manageLinks} disabled={create.busy} onCheckedChange={setManageLinks} />
          <FieldContent>
            <FieldLabel htmlFor="pair-manage-links">Manage linked environments</FieldLabel>
            <FieldDescription>Allow this device to approve or remove links and confirm VM creation, which may incur charges.</FieldDescription>
          </FieldContent>
        </Field>
        <div>
          <Button type="submit" size="lg" className="px-4" disabled={create.busy || !name.trim()}>
            Create link
          </Button>
        </div>
      </form>
      {created && (
        <div className="flex flex-col gap-3">
          <FieldDescription>
            Link for <span className="text-foreground">{created.link.name}</span>. Works once, for 15 minutes. In T3 Code, add a remote environment and paste the link from an address the
            device can reach.
          </FieldDescription>
          <ItemGroup className="gap-2">
            {created.urls.map((url) => (
              <Item key={url.url} variant="outline" size="sm">
                <ItemContent className="min-w-0">
                  <ItemTitle>{url.label}</ItemTitle>
                  <ItemDescription className="truncate font-mono text-xs">
                    {url.url}
                  </ItemDescription>
                </ItemContent>
                <ItemActions>
                  <CopyButton value={url.url} label="Copy link" />
                </ItemActions>
              </Item>
            ))}
          </ItemGroup>
        </div>
      )}
    </Section>
  );
}

function Device({ client, failing, now, busy, onManageLinks, onRemove }: {
  client: ClientInfo;
  failing: string | null;
  now: number;
  busy: boolean;
  onManageLinks: (enabled: boolean) => void;
  onRemove: () => void;
}) {
  return (
    <Item variant="outline">
      <ItemMedia variant="icon">
        <HugeiconsIcon icon={LaptopIcon} strokeWidth={1.75} />
      </ItemMedia>
      <ItemContent className="min-w-0">
        <ItemTitle>
          {client.name}
          {client.connected && (
            <Badge variant="secondary" className="gap-1.5">
              <span className="size-1.5 rounded-full bg-success" />
              Connected
            </Badge>
          )}
        </ItemTitle>
        <ItemDescription>
          {client.connected
            ? `Paired ${ago(client.createdAt, now)}`
            : `${client.lastConnectedAt ? `Not connected since ${sinceText(client.lastConnectedAt, now)}` : "Never connected"}, paired ${ago(client.createdAt, now)}`}
        </ItemDescription>
        {failing && <ItemDescription className="text-destructive">Its requests are failing: {failing}</ItemDescription>}
      </ItemContent>
      <ItemActions className="w-full justify-between sm:w-auto sm:gap-5">
        <label className="flex items-center gap-2 text-sm">
          <Switch
            aria-label={`Manage linked environments for ${client.name}`}
            checked={client.manageLinks}
            disabled={busy}
            onCheckedChange={onManageLinks}
          />
          <span className="sm:hidden">Manage links</span>
          <span className="hidden sm:inline">Manage linked environments</span>
        </label>
        <AlertDialog>
          <AlertDialogTrigger asChild>
            <Button variant="ghost" className="text-destructive" disabled={busy}>
              Remove
            </Button>
          </AlertDialogTrigger>
          <AlertDialogContent>
            <AlertDialogHeader>
              <AlertDialogTitle>Remove {client.name}?</AlertDialogTitle>
              <AlertDialogDescription>It will need a new link to connect again.</AlertDialogDescription>
            </AlertDialogHeader>
            <AlertDialogFooter>
              <AlertDialogCancel>Cancel</AlertDialogCancel>
              <AlertDialogAction variant="destructive" onClick={onRemove}>
                Remove
              </AlertDialogAction>
            </AlertDialogFooter>
          </AlertDialogContent>
        </AlertDialog>
      </ItemActions>
    </Item>
  );
}
