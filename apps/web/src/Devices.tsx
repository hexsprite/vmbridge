import { useEffect, useState } from "react";
import { HugeiconsIcon } from "@hugeicons/react";
import { QRCodeSVG } from "qrcode.react";
import { toast } from "sonner";
import { LaptopIcon, Link01Icon } from "@hugeicons/core-free-icons";
import type { AddressKind, ClientInfo, CreatedPairing, DeviceAccess, Overview, PairingLink, ProjectInfo, TrafficEvent } from "@vmbridge/contracts";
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
import { Field, FieldContent, FieldDescription, FieldError, FieldLabel, FieldLegend, FieldSet } from "@/components/ui/field";
import { Input } from "@/components/ui/input";
import { RadioGroup, RadioGroupItem } from "@/components/ui/radio-group";
import { Switch } from "@/components/ui/switch";
import { Item, ItemActions, ItemContent, ItemDescription, ItemGroup, ItemMedia, ItemTitle } from "@/components/ui/item";
import { useAction } from "@/hooks/use-action";
import { accessLabel, failingReason, sinceText } from "@/lib/devices";
import { Access } from "./Access.tsx";
import { ago, api, useTick } from "./api.ts";
import { CopyButton } from "./CopyButton.tsx";
import { Row, useList } from "./motion.tsx";
import { Section } from "./Page.tsx";

export function Devices({ overview, traffic }: { overview: Overview; traffic: TrafficEvent[] }) {
  const now = useTick(15_000);
  const [links, setLinks] = useState<PairingLink[]>([]);
  const manage = useAction();

  const refresh = () => api<PairingLink[]>("/pairing").then(setLinks);
  useEffect(() => void refresh().catch(() => {}), [overview.clients.length]);

  const devices = useList(overview.clients, (client) => client.id);
  const pending = links.filter((link) => !link.redeemedAt && link.expiresAt > now);

  return (
    <>
      <Pair clients={overview.clients} projects={overview.projects} links={links} onCreated={refresh} />

      <Section title="Paired devices" actions={overview.clients.length > 0 && <Badge variant="secondary">{overview.clients.length}</Badge>}>
        {devices.length === 0 ? (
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
            {devices.map((row) => {
              const client = row.item;
              return (
                <Row key={row.id} row={row}>
                  <Device
                    client={client}
                    access={accessLabel(client.access, overview.projects)}
                    failing={failingReason(client.id, traffic, now)}
                    now={now}
                    busy={manage.busy}
                    onManageLinks={(manageLinks) => void manage.run(() => api(`/clients/${client.id}`, { method: "PUT", body: { manageLinks } }))}
                    onRemove={() => void manage.run(() => api(`/clients/${client.id}`, { method: "DELETE" }))}
                  />
                </Row>
              );
            })}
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
                  <ItemDescription>Expires in {Math.max(1, Math.round((link.expiresAt - now) / 60_000))} min{accessNote(link, overview.projects)}</ItemDescription>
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

      <Access clients={overview.clients} now={now} />
    </>
  );
}

/** What an unused link gives less than full access, after its expiry. */
function accessNote({ access, manageLinks }: PairingLink, projects: ProjectInfo[]) {
  const label = accessLabel(access, projects) ?? (manageLinks ? null : "Link management off");
  return label && ` · ${label}`;
}

const optionClass = "flex min-w-0 cursor-pointer items-center gap-3 rounded-lg border px-3 py-2 text-sm has-data-checked:border-primary has-data-checked:bg-primary/5";

function Pair({ clients, projects, links, onCreated }: { clients: ClientInfo[]; projects: ProjectInfo[]; links: PairingLink[]; onCreated: () => Promise<void> }) {
  const [name, setName] = useState("");
  const [level, setLevel] = useState<DeviceAccess["level"]>("full");
  const [some, setSome] = useState(false);
  const [picked, setPicked] = useState<string[]>([]);
  const [manageLinks, setManageLinks] = useState(true);
  const [created, setCreated] = useState<CreatedPairing | null>(null);
  const create = useAction();
  // The server creates a device in the same instant it marks its link used, so that time ties the device to this link.
  const redeemedAt = created && links.find((link) => link.id === created.link.id)?.redeemedAt;
  const joined = redeemedAt && clients.find((client) => client.connected && client.createdAt === redeemedAt);
  useEffect(() => {
    if (!joined) return;
    toast.success(`${joined.name} connected`);
    setCreated(null);
  }, [joined]);
  return (
    <Section title="Pair a device">
      <form
        className="flex flex-col gap-4"
        onSubmit={(event) => {
          event.preventDefault();
          void create.run(async () => {
            setCreated(await api<CreatedPairing>("/pairing", { body: { name, manageLinks, access: { level, projects: some ? picked : null } } }));
            setName("");
            setLevel("full");
            setSome(false);
            setPicked([]);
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
        <FieldSet className="min-w-0 gap-2">
          <FieldLegend variant="label">Access</FieldLegend>
          <RadioGroup value={level} onValueChange={(value) => setLevel(value === "view" ? "view" : "full")} aria-label="Access" className="grid gap-1.5 sm:grid-cols-2">
            <label className={optionClass}>
              <RadioGroupItem value="full" />
              Full access
            </label>
            <label className={optionClass}>
              <RadioGroupItem value="view" />
              View only
            </label>
          </RadioGroup>
          {level === "view" && <FieldDescription>Reads threads and files. It can't send messages, wake VMs or open terminals.</FieldDescription>}
        </FieldSet>
        {projects.length > 0 && (
          <FieldSet className="min-w-0 gap-2">
            <FieldLegend variant="label">Projects</FieldLegend>
            <RadioGroup value={some ? "some" : "all"} onValueChange={(value) => setSome(value === "some")} aria-label="Projects" className="grid gap-1.5 sm:grid-cols-2">
              <label className={optionClass}>
                <RadioGroupItem value="all" />
                All projects
              </label>
              <label className={optionClass}>
                <RadioGroupItem value="some" />
                Only some
              </label>
            </RadioGroup>
            {some && (
              <div className="flex max-h-56 flex-col overflow-y-auto rounded-lg border py-1">
                {projects.map((project) => (
                  <label key={project.id} className="flex min-w-0 cursor-pointer items-center gap-3 px-3 py-1.5 text-sm">
                    <input
                      type="checkbox"
                      className="size-4 shrink-0 accent-primary"
                      checked={picked.includes(project.id)}
                      onChange={(event) => setPicked(event.target.checked ? [...picked, project.id] : picked.filter((id) => id !== project.id))}
                    />
                    <span className="truncate">{project.title}</span>
                  </label>
                ))}
              </div>
            )}
            {some && level === "full" && <FieldDescription>It gets no terminals. Its agents can still reach other projects on the same VM.</FieldDescription>}
          </FieldSet>
        )}
        {level === "full" && !some && (
          <Field orientation="horizontal">
            <Switch id="pair-manage-links" checked={manageLinks} disabled={create.busy} onCheckedChange={setManageLinks} />
            <FieldContent>
              <FieldLabel htmlFor="pair-manage-links">Manage linked environments</FieldLabel>
              <FieldDescription>Allow this device to approve or remove links and confirm VM creation, which may incur charges.</FieldDescription>
            </FieldContent>
          </Field>
        )}
        <div>
          <Button type="submit" size="lg" className="px-4" disabled={create.busy || !name.trim() || (some && picked.length === 0)}>
            Create link
          </Button>
        </div>
      </form>
      {created && <PairingLinks key={created.link.id} created={created} />}
    </Section>
  );
}

// Addresses that reach this machine from anywhere come first, so the QR a phone scans works off the local network too.
const reach: AddressKind[] = ["public", "cloudflare", "worker", "tailscale-https", "tailscale-dns", "tailscale", "lan", "local"];

/** A new link's addresses, QR code and text to copy. Setup shows it too. */
export function PairingLinks({ created }: { created: CreatedPairing }) {
  const [selected, setSelected] = useState(() => created.urls.toSorted((a, b) => reach.indexOf(a.kind) - reach.indexOf(b.kind))[0]?.url ?? "");
  const url = created.urls.find((option) => option.url === selected);
  return (
    <div className="rise flex flex-col gap-4 rounded-xl border p-4">
      <FieldDescription>
        Link for <span className="text-foreground">{created.link.name}</span>. Works once, for 15 minutes. Scan it with T3 Code, or copy it into a remote environment.
      </FieldDescription>
      <div className="flex flex-col gap-5 sm:flex-row">
        <RadioGroup value={selected} onValueChange={setSelected} aria-label="Address" className="min-w-0 flex-1 content-start gap-1.5">
          {created.urls.map((option) => (
            <label
              key={option.url}
              className="flex min-w-0 cursor-pointer items-center gap-3 rounded-lg border px-3 py-2 has-data-checked:border-primary has-data-checked:bg-primary/5"
            >
              <RadioGroupItem value={option.url} />
              <span className="shrink-0 text-sm">{option.label}</span>
              <span className="ml-auto min-w-0 truncate font-mono text-xs text-muted-foreground">{new URL(option.url).host}</span>
            </label>
          ))}
        </RadioGroup>
        {url && (
          <div className="flex shrink-0 flex-col items-center gap-2 sm:w-48">
            {url.kind === "local" ? (
              <div className="flex size-48 items-center justify-center rounded-lg border border-dashed p-4 text-center text-sm text-muted-foreground">
                Only this machine can open this address
              </div>
            ) : (
              <div className="rounded-lg bg-white p-3">
                <QRCodeSVG value={url.url} size={168} level="M" title={`Pairing link for ${created.link.name}`} />
              </div>
            )}
          </div>
        )}
      </div>
      {url && (
        <div className="flex items-center gap-2 rounded-lg border bg-muted/30 py-1 pr-1 pl-3">
          <code className="min-w-0 flex-1 truncate font-mono text-xs text-muted-foreground">{url.url}</code>
          <CopyButton value={url.url} label="Copy link" />
        </div>
      )}
    </div>
  );
}

function Device({ client, access, failing, now, busy, onManageLinks, onRemove }: {
  client: ClientInfo;
  /** What it is limited to, if anything. */
  access: string | null;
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
        {access && <ItemDescription className="break-words">{access}</ItemDescription>}
        {failing && <ItemDescription className="text-destructive">Its requests are failing: {failing}</ItemDescription>}
      </ItemContent>
      <ItemActions className="w-full justify-between sm:w-auto sm:gap-5">
        {!access && (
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
        )}
        <AlertDialog>
          <AlertDialogTrigger asChild>
            <Button variant="ghost" className="ml-auto text-destructive" disabled={busy}>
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
