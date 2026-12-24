import { useEffect, useRef, useState } from "react";
import { parseAsStringLiteral, useQueryState } from "nuqs";
import { HugeiconsIcon } from "@hugeicons/react";
import { toast } from "sonner";
import { Add01Icon, Cancel01Icon, CommandLineIcon, ComputerIcon, Delete02Icon, GitBranchIcon, GithubIcon, GlobalIcon, Key01Icon, LaptopIcon, SlidersHorizontalIcon, Tick02Icon, UnfoldMoreIcon } from "@hugeicons/core-free-icons";
import { agentFeedbackModes, machineNameMaxLength, type AddressTest, type AgentFeedbackMode, type BridgeNetworkInfo, type BridgeSettings, type CloudflareInfo, type Overview, type ProviderId, type RepoRule, type TrafficEvent } from "@vmbridge/contracts";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Command, CommandEmpty, CommandGroup, CommandInput, CommandItem, CommandList } from "@/components/ui/command";
import { Field, FieldDescription, FieldError, FieldGroup, FieldLabel } from "@/components/ui/field";
import { Input } from "@/components/ui/input";
import { Item, ItemActions, ItemContent, ItemDescription, ItemGroup, ItemTitle } from "@/components/ui/item";
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip";
import { Switch } from "@/components/ui/switch";
import { useAction } from "@/hooks/use-action";
import { cn } from "@/lib/utils";
import { api } from "./api.ts";
import { ProviderLogo } from "./brand.tsx";
import { CopyButton } from "./CopyButton.tsx";
import { Devices } from "./Devices.tsx";
import { Environment } from "./Environment.tsx";
import { Page, Section, type Tab } from "./Page.tsx";
import { optionNotes, RepoOptionsDialog } from "./RepoOptions.tsx";
import { SetupScriptDialog, SetupStatus } from "./RepoSetup.tsx";

export type SettingsTab = "vms" | "repos" | "env" | "devices" | "addresses" | "password";

const tabs: Tab<SettingsTab>[] = [
  { id: "vms", label: "VMs", icon: ComputerIcon },
  { id: "repos", label: "Repositories", icon: GitBranchIcon },
  { id: "env", label: "Environment", icon: CommandLineIcon },
  { id: "devices", label: "Devices", icon: LaptopIcon },
  { id: "addresses", label: "Addresses", icon: GlobalIcon },
  { id: "password", label: "Password", icon: Key01Icon },
];

export function Settings({ overview, traffic, onLoggedOut }: { overview: Overview; traffic: TrafficEvent[]; onLoggedOut: () => void }) {
  const [tab, setTab] = useQueryState("tab", parseAsStringLiteral(tabs.map((entry) => entry.id)).withDefault("vms"));
  return (
    <Page title="Settings" tabs={tabs} tab={tab} onTab={setTab}>
      {tab === "vms" && <VmSettings overview={overview} />}
      {tab === "repos" && <RepoRules overview={overview} />}
      {tab === "env" && <Environment overview={overview} />}
      {tab === "devices" && <Devices overview={overview} traffic={traffic} />}
      {tab === "addresses" && <Addresses />}
      {tab === "password" && <Password source={overview.passwordSource} onLoggedOut={onLoggedOut} />}
    </Page>
  );
}

/** Asks this browser to show notifications, such as when a VM that could not start is up. Hidden where it cannot. */
function Notifications() {
  const [permission, setPermission] = useState(() => (typeof Notification === "undefined" ? null : Notification.permission));
  if (!permission) return null;
  return (
    <Field>
      <FieldLabel>Notifications</FieldLabel>
      {permission === "default" ? (
        <div>
          <Button type="button" variant="outline" className="h-9" onClick={() => void Notification.requestPermission().then(setPermission)}>
            Turn on
          </Button>
        </div>
      ) : (
        <p className="text-sm">{permission === "granted" ? "On" : "Blocked. Allow them in this site's browser settings."}</p>
      )}
      <FieldDescription>Tells you when a VM that could not start is up, while this page is open.</FieldDescription>
    </Field>
  );
}

function VmSettings({ overview }: { overview: Overview }) {
  const [form, setForm] = useState<BridgeSettings>(overview.settings);
  const action = useAction();
  const sized = sizedProviders(overview);
  return (
    <Section title="VMs">
      <form
        className="flex flex-col gap-6"
        onSubmit={(event) => {
          event.preventDefault();
          void action.run(async () => setForm(await api<BridgeSettings>("/settings", { method: "PUT", body: form }))).then((ok) => ok && toast.success("Settings saved."));
        }}
      >
        <FieldGroup>
          <Field>
            <FieldLabel htmlFor="machine-name">Machine name</FieldLabel>
            <Input
              id="machine-name"
              className="h-9"
              maxLength={machineNameMaxLength}
              placeholder="VM Bridge"
              value={form.machineName}
              onChange={(event) => setForm({ ...form, machineName: event.target.value })}
            />
          </Field>
          {sized.length > 0 && (
            <Field>
              <FieldLabel>Size for new VMs</FieldLabel>
              {sized.map((provider) => (
                <div key={provider.id} className="grid grid-cols-[8rem_minmax(0,1fr)] items-center gap-3">
                  <span className="flex min-w-0 items-center gap-2 text-sm">
                    <ProviderLogo id={provider.id} className="size-4 shrink-0 rounded" />
                    <span className="truncate">{provider.label}</span>
                  </span>
                  <Select
                    value={form.vmSizes[provider.id] ?? provider.defaultSize}
                    onValueChange={(value) => setForm({ ...form, vmSizes: { ...form.vmSizes, [provider.id]: value } })}
                  >
                    <SelectTrigger aria-label={`${provider.label} size`} className="w-full data-[size=default]:h-9">
                      <SelectValue />
                    </SelectTrigger>
                    <SelectContent>
                      {provider.sizes.map((size) => (
                        <SelectItem key={size.id} value={size.id}>
                          {size.label}
                        </SelectItem>
                      ))}
                    </SelectContent>
                  </Select>
                </div>
              ))}
            </Field>
          )}
          <Field>
            <FieldLabel htmlFor="idle-minutes">Sleep after idle (minutes)</FieldLabel>
            <Input
              id="idle-minutes"
              className="h-9"
              type="number"
              min={1}
              max={240}
              value={form.idleMinutes}
              onChange={(event) => setForm({ ...form, idleMinutes: Number(event.target.value) })}
            />
          </Field>
          <Field>
            <FieldLabel htmlFor="t3-version">T3 version</FieldLabel>
            <Input id="t3-version" className="h-9" value={form.t3Version ?? ""} placeholder="Latest" onChange={(event) => setForm({ ...form, t3Version: event.target.value || null })} />
            <FieldDescription>Latest is checked every hour. Running VMs update once their threads stop.</FieldDescription>
          </Field>
          <Field>
            <FieldLabel htmlFor="agent-feedback">Feedback cards</FieldLabel>
            <Select value={form.agentFeedback} onValueChange={(value) => setForm({ ...form, agentFeedback: value as AgentFeedbackMode })}>
              <SelectTrigger id="agent-feedback" className="w-full data-[size=default]:h-9">
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                {agentFeedbackModes.map((mode) => (
                  <SelectItem key={mode} value={mode}>
                    {feedbackLabels[mode]}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
            <FieldDescription>{feedbackDescriptions[form.agentFeedback]}</FieldDescription>
          </Field>
          <Notifications />
        </FieldGroup>
        {action.error && <FieldError>{action.error}</FieldError>}
        <div>
          <Button type="submit" size="lg" className="px-4" disabled={action.busy}>
            Save
          </Button>
        </div>
      </form>
    </Section>
  );
}

const fallback = "default";

/** Added providers with sizes to pick from. AWS VMs are the user's own machines, and some providers have one size. */
const sizedProviders = (overview: Overview) => overview.providers.filter((entry) => entry.added && !entry.existingMachines && entry.sizes.length > 1);

/** T3's own names for its agent feedback modes. */
const feedbackLabels: Record<AgentFeedbackMode, string> = { off: "Off", "on-request": "When I ask", auto: "Automatic" };

const feedbackDescriptions: Record<AgentFeedbackMode, string> = {
  off: "Agents never offer to send a report to the T3 team.",
  "on-request": "When you ask, an agent shows a report card. It goes to the T3 team only if you press Send.",
  auto: "Agents also offer a report on their own when T3 Code fails them.",
};

/**
 * Provider and size pickers for one repository rule. "Default" leaves the choice to the VM settings. A provider of the
 * user's own machines (AWS), or with one size, gets no size picker. A size the provider does not have, as after the
 * default provider changed, shows as the default, which is what new VMs get.
 */
function RuleChoices({ overview, rule, onChange }: { overview: Overview; rule: RepoRule; onChange: (change: Partial<RepoRule>) => void }) {
  const provider = overview.providers.find((entry) => entry.id === (rule.provider ?? overview.defaultProvider));
  const sized = provider && !provider.existingMachines && provider.sizes.length > 1;
  const size = provider?.sizes.some((entry) => entry.id === rule.size) ? rule.size : null;
  return (
    <>
      <Select
        value={rule.provider ?? fallback}
        // Sizes are each provider's own, so a new provider starts at its default.
        onValueChange={(value) => onChange({ provider: value === fallback ? null : (value as ProviderId), size: null })}
      >
        <SelectTrigger aria-label="Provider" size="sm" className={cn("w-full sm:w-40", !sized && "col-span-2")}>
          <SelectValue />
        </SelectTrigger>
        <SelectContent>
          <SelectItem value={fallback}>Default provider</SelectItem>
          {overview.providers.map((entry) => (
            <SelectItem key={entry.id} value={entry.id}>
              <ProviderLogo id={entry.id} className="size-4 rounded" />
              {entry.label}
            </SelectItem>
          ))}
        </SelectContent>
      </Select>
      {sized && (
        <Select value={size ?? fallback} onValueChange={(value) => onChange({ size: value === fallback ? null : value })}>
          <SelectTrigger aria-label="Size" size="sm" className="w-full sm:w-40">
            <SelectValue />
          </SelectTrigger>
          <SelectContent>
            <SelectItem value={fallback}>Default size</SelectItem>
            {provider.sizes.map((entry) => (
              <SelectItem key={entry.id} value={entry.id}>
                {entry.label}
              </SelectItem>
            ))}
          </SelectContent>
        </Select>
      )}
    </>
  );
}

const repoName = /^[\w.-]+\/[\w.-]+$/;

/** Searchable list of the repositories VM Bridge's GitHub token reaches. A typed `owner/name` works too. */
function RepoPicker({ id, value, repos, onChange }: { id: string; value: string; repos: string[]; onChange: (repo: string) => void }) {
  const [open, setOpen] = useState(false);
  const [search, setSearch] = useState("");
  const typed = search.trim();
  const custom = repoName.test(typed) && !repos.some((repo) => repo.toLowerCase() === typed.toLowerCase()) ? typed : null;
  const pick = (repo: string) => {
    onChange(repo);
    setSearch("");
    setOpen(false);
  };
  return (
    <Popover open={open} onOpenChange={setOpen}>
      <PopoverTrigger asChild>
        <button
          id={id}
          type="button"
          role="combobox"
          aria-expanded={open}
          className="flex h-8 w-full min-w-0 items-center justify-between gap-1.5 rounded-lg border border-input bg-transparent py-2 pr-2 pl-2.5 text-sm transition-colors outline-none focus-visible:border-ring focus-visible:ring-3 focus-visible:ring-ring/50 sm:flex-1 dark:bg-input/30 dark:hover:bg-input/50"
        >
          <span className={cn("truncate", !value && "text-muted-foreground")}>{value || "Choose a repository"}</span>
          <HugeiconsIcon icon={UnfoldMoreIcon} strokeWidth={2} className="size-4 shrink-0 text-muted-foreground" />
        </button>
      </PopoverTrigger>
      <PopoverContent align="start" className="w-(--radix-popover-trigger-width) min-w-72 p-0">
        <Command>
          <CommandInput placeholder="Search repositories" value={search} onValueChange={setSearch} />
          <CommandList>
            <CommandEmpty>{repos.length ? "No match. Type owner/name to add any repository." : "Type owner/name."}</CommandEmpty>
            {custom && (
              <CommandGroup>
                <CommandItem value={custom} onSelect={() => pick(custom)}>
                  Use {custom}
                </CommandItem>
              </CommandGroup>
            )}
            <CommandGroup>
              {repos.map((repo) => (
                <CommandItem key={repo} value={repo} data-checked={repo === value} onSelect={() => pick(repo)}>
                  <span className="truncate">{repo}</span>
                </CommandItem>
              ))}
            </CommandGroup>
          </CommandList>
        </Command>
      </PopoverContent>
    </Popover>
  );
}

function RepoRules({ overview }: { overview: Overview }) {
  const [rules, setRules] = useState(overview.repoRules);
  const [repos, setRepos] = useState<string[]>([]);
  const [draft, setDraft] = useState<RepoRule>({ repo: "", provider: null, size: null });
  const [editing, setEditing] = useState<string | null>(null);
  const [choosing, setChoosing] = useState<string | null>(null);
  const action = useAction();
  useEffect(() => void api<string[]>("/github/repos").then(setRepos, () => {}), []);
  // Each save sends the whole list, so saves run one at a time, each applied to what the last one saved.
  // Otherwise quick edits (provider, then size) would each start from the same list and the last would win.
  const saved = useRef(rules);
  const queue = useRef(Promise.resolve(true));
  const save = (change: (rules: RepoRule[]) => RepoRule[]) => {
    queue.current = queue.current.then(() =>
      action.run(async () => {
        saved.current = await api<RepoRule[]>("/repo-rules", { method: "PUT", body: { rules: change(saved.current) } });
        setRules(saved.current);
      }),
    );
    return queue.current;
  };
  const show = (next: RepoRule[]) => {
    saved.current = next;
    setRules(next);
  };
  // Rules changed elsewhere, such as in another tab, or a save from here would undo them.
  const live = JSON.stringify(overview.repoRules);
  useEffect(() => {
    if (!action.busy) show(overview.repoRules);
  }, [live]);
  const same = (one: string, other: string) => one.toLowerCase() === other.toLowerCase();
  const listed = new Set(rules.map((rule) => rule.repo.toLowerCase()));
  // A repository with a vb-init.sh is listed too. Its first change here makes it a rule.
  const rows = [...rules, ...overview.repoSetups.filter((setup) => !listed.has(setup.repo.toLowerCase())).map(({ repo }): RepoRule => ({ repo, provider: null, size: null }))];
  const change = (repo: string, update: Partial<RepoRule>) =>
    save((list) =>
      list.some((entry) => same(entry.repo, repo))
        ? list.map((entry) => (same(entry.repo, repo) ? { ...entry, ...update } : entry))
        : [...list, { repo, provider: null, size: null, ...update }],
    );
  const chosen = rows.find((rule) => choosing !== null && same(rule.repo, choosing));
  return (
    <Section title="Repositories">
      <div className="flex flex-col gap-3">
        <div className="divide-y overflow-hidden rounded-xl border bg-card">
          {rows.map((rule) => {
            const [owner, name] = rule.repo.split("/");
            const setup = overview.repoSetups.find((entry) => same(entry.repo, rule.repo));
            const notes = optionNotes(rule);
            return (
              <div key={rule.repo} className="flex flex-col gap-2 p-3">
                <div className="flex flex-wrap items-center gap-3 sm:flex-nowrap">
                  <span className="grid size-9 shrink-0 place-items-center rounded-lg bg-muted text-muted-foreground">
                    <HugeiconsIcon icon={GithubIcon} className="size-[18px]" strokeWidth={1.75} />
                  </span>
                  <div className="min-w-0 flex-1 truncate" title={rule.repo}>
                    <span className="text-muted-foreground">{owner}/</span>
                    <span className="font-medium">{name}</span>
                  </div>
                  <div className="order-last grid w-full grid-cols-2 gap-2 sm:order-none sm:flex sm:w-auto">
                    <RuleChoices overview={overview} rule={rule} onChange={(update) => void change(rule.repo, update)} />
                  </div>
                  <div className="flex shrink-0">
                    <Tooltip>
                      <TooltipTrigger asChild>
                        <Button variant="ghost" size="icon-sm" aria-label={`Options for ${rule.repo}`} className="text-muted-foreground" onClick={() => setChoosing(rule.repo)}>
                          <HugeiconsIcon icon={SlidersHorizontalIcon} strokeWidth={1.75} />
                        </Button>
                      </TooltipTrigger>
                      <TooltipContent>Options</TooltipContent>
                    </Tooltip>
                    <Tooltip>
                      <TooltipTrigger asChild>
                        <Button variant="ghost" size="icon-sm" aria-label={`Setup script for ${rule.repo}`} className="text-muted-foreground" onClick={() => setEditing(rule.repo)}>
                          <HugeiconsIcon icon={CommandLineIcon} strokeWidth={1.75} />
                        </Button>
                      </TooltipTrigger>
                      <TooltipContent>Setup script</TooltipContent>
                    </Tooltip>
                    <Tooltip>
                      <TooltipTrigger asChild>
                        <Button
                          variant="ghost"
                          size="icon-sm"
                          aria-label={`Remove ${rule.repo}`}
                          // One listed only for its vb-init.sh has nothing here to remove. Hidden, so the rows stay aligned.
                          className={cn("text-muted-foreground hover:text-destructive", !listed.has(rule.repo.toLowerCase()) && "invisible")}
                          disabled={action.busy}
                          onClick={() => void save((list) => list.filter((entry) => entry.repo !== rule.repo))}
                        >
                          <HugeiconsIcon icon={Delete02Icon} strokeWidth={1.75} />
                        </Button>
                      </TooltipTrigger>
                      <TooltipContent>Remove</TooltipContent>
                    </Tooltip>
                  </div>
                </div>
                {(setup || notes.length > 0) && (
                  <div className="flex flex-col gap-1 sm:pl-12">
                    {notes.length > 0 && <p className="text-[13px] text-muted-foreground first-letter:uppercase">{notes.join(", ")}</p>}
                    {setup && <SetupStatus setup={setup} />}
                  </div>
                )}
              </div>
            );
          })}
          <form
            className="flex flex-col gap-2 bg-muted/30 p-3 sm:flex-row sm:items-center"
            onSubmit={(event) => {
              event.preventDefault();
              void save((list) => [...list, { ...draft, repo: draft.repo.trim() }]).then((ok) => ok && setDraft({ repo: "", provider: null, size: null }));
            }}
          >
            <RepoPicker id="rule-repo" value={draft.repo} repos={repos.filter((repo) => !listed.has(repo.toLowerCase()))} onChange={(repo) => setDraft({ ...draft, repo })} />
            <div className="grid grid-cols-2 gap-2 sm:flex">
              <RuleChoices overview={overview} rule={draft} onChange={(update) => setDraft((current) => ({ ...current, ...update }))} />
            </div>
            <Button type="submit" size="sm" className="h-8 px-3" disabled={action.busy || !draft.repo.trim()}>
              <HugeiconsIcon icon={Add01Icon} data-icon="inline-start" strokeWidth={2} />
              Add
            </Button>
          </form>
        </div>
        {action.error && <FieldError>{action.error}</FieldError>}
        <p className="text-[13px] text-muted-foreground">New threads use this provider{sizedProviders(overview).length ? " and size" : ""}. Older threads and automations stay on their VM. A repository with a setup script gets VMs of its own.</p>
      </div>
      {chosen && (
        <RepoOptionsDialog
          overview={overview}
          rule={chosen}
          busy={action.busy}
          error={action.error}
          onChange={(update) => void change(chosen.repo, update)}
          onRules={show}
          onClose={() => setChoosing(null)}
        />
      )}
      {editing && (
        <SetupScriptDialog
          repo={editing}
          saved={rules.find((rule) => same(rule.repo, editing))?.setupScript}
          onSave={(setupScript) => change(editing, { setupScript })}
          // A save can finish after the dialog closed and another repository's opened, which stays open.
          onClose={() => setEditing((open) => (open === editing ? null : open))}
        />
      )}
    </Section>
  );
}

function Addresses() {
  const [network, setNetwork] = useState<BridgeNetworkInfo | null>(null);
  const action = useAction();
  useEffect(() => void action.run(async () => setNetwork(await api<BridgeNetworkInfo>("/network"))), []);
  // On Cloudflare Workers the dashboard has only its own address: no local network, Tailscale or tunnel.
  const local = network?.platform === "bun" ? network : null;
  const cloudflare = local?.cloudflare;
  const tailscale = local?.tailscale;
  /** The HTTPS switch as the user just set it, until VM Bridge answers. */
  const [askedHttps, setAskedHttps] = useState<"on" | "off" | null>(null);
  const turning = askedHttps ?? tailscale?.httpsChange.turning ?? null;
  // Until the tunnel works or gives up, or Tailscale finishes turning HTTPS on or off, check again every few seconds.
  useEffect(() => {
    const tunnelWaiting = cloudflare?.enabled && cloudflare.state !== "running";
    if (!tunnelWaiting && !tailscale?.httpsChange.turning) return;
    const timer = setTimeout(() => void api<BridgeNetworkInfo>("/network").then(setNetwork, () => {}), 3_000);
    return () => clearTimeout(timer);
  }, [network]);
  const changeHttps = (enabled: boolean) => {
    setAskedHttps(enabled ? "on" : "off");
    void action.run(async () => setNetwork(await api<BridgeNetworkInfo>("/network/https", { body: { enabled } }))).finally(() => setAskedHttps(null));
  };
  const [tests, setTests] = useState<AddressTest[] | null>(null);
  const testing = useAction();
  const testAll = () => void testing.run(async () => setTests(await api<AddressTest[]>("/network/test", { body: {} })));
  return (
    <>
      <Section
        title="Addresses"
        actions={
          network?.addresses.length ? (
            <Button variant="outline" size="sm" disabled={testing.busy} onClick={testAll}>
              {testing.busy ? "Testing..." : "Test connection"}
            </Button>
          ) : null
        }
      >
        <ItemGroup className="gap-2">
          {network?.addresses.map((address) => (
            <Item key={address.url} variant="outline" size="sm">
              <ItemContent className="min-w-0">
                <ItemTitle>
                  {address.label}
                  {address.kind === "cloudflare" && <TunnelBadge state="running" />}
                </ItemTitle>
                <ItemDescription className="truncate font-mono text-xs">
                  {address.url}
                </ItemDescription>
              </ItemContent>
              <ItemActions>
                <CopyButton value={address.url} />
              </ItemActions>
              {tests && <ConnectionSteps test={tests.find((test) => test.url === address.url)} />}
            </Item>
          ))}
          {cloudflare?.enabled && !cloudflare.url && cloudflare.state !== "off" && (
            <Item variant="outline" size="sm">
              <ItemContent className="min-w-0">
                <ItemTitle>
                  Cloudflare Tunnel
                  <TunnelBadge state={cloudflare.state} />
                </ItemTitle>
                <ItemDescription>{cloudflare.state === "failed" ? cloudflare.error : gettingReady}</ItemDescription>
              </ItemContent>
            </Item>
          )}
        </ItemGroup>
        {testing.error && <FieldError>{testing.error}</FieldError>}
      </Section>
      {local && (
        <Section title="Local network" actions={<Badge variant="secondary">{local.localNetwork.enabled ? "On" : "Off"}</Badge>}>
          <Item variant="outline">
            <ItemContent>
              <ItemTitle>
                <label htmlFor="local-network">Devices on this network</label>
              </ItemTitle>
              <ItemDescription>
                {local.localNetwork.fixed
                  ? "Set by --host when VM Bridge started."
                  : local.localNetwork.enabled
                    ? "They can connect over plain HTTP, which others on this Wi-Fi can read."
                    : "Off, so they can't connect. Tailscale and Cloudflare Tunnel still work."}
              </ItemDescription>
            </ItemContent>
            <ItemActions>
              <Switch
                id="local-network"
                checked={local.localNetwork.enabled}
                disabled={action.busy || local.localNetwork.fixed}
                onCheckedChange={(enabled) => void action.run(async () => setNetwork(await api<BridgeNetworkInfo>("/network/local", { body: { enabled } })))}
              />
            </ItemActions>
          </Item>
        </Section>
      )}
      {local && (
        <Section title="Tailscale" actions={<Badge variant="secondary">{tailscale?.running ? "Connected" : tailscale?.installed ? "Not connected" : "Not installed"}</Badge>}>
          {tailscale?.running ? (
            <Item variant="outline">
              <ItemContent>
                <ItemTitle>
                  <label htmlFor="tailscale-https">HTTPS address</label>
                </ItemTitle>
                {/* Unclamped: what is happening matters more here than a tidy two lines. */}
                <ItemDescription className="line-clamp-none">
                  {turning === "on" && tailscale.httpsChange.approveUrl ? (
                    <>
                      <a href={tailscale.httpsChange.approveUrl} target="_blank" rel="noreferrer" className="text-foreground">
                        Allow HTTPS in Tailscale
                      </a>
                      , and it turns on by itself.
                    </>
                  ) : turning === "on" ? (
                    "Turning on, up to a minute. You can leave this page."
                  ) : turning === "off" ? (
                    "Turning off."
                  ) : (
                    (tailscale.httpsUrl ?? "Serve VM Bridge over HTTPS on your tailnet.")
                  )}
                </ItemDescription>
                {!turning && tailscale.httpsChange.error && <FieldError>{tailscale.httpsChange.error}</FieldError>}
              </ItemContent>
              <ItemActions>
                <Switch id="tailscale-https" checked={turning ? turning === "on" : Boolean(tailscale.httpsUrl)} disabled={action.busy || turning !== null} onCheckedChange={changeHttps} />
              </ItemActions>
            </Item>
          ) : (
            <FieldDescription>
              {tailscale?.installed ? "Tailscale is installed but not connected." : "Install Tailscale to reach VM Bridge from your other devices."}
            </FieldDescription>
          )}
        </Section>
      )}
      {action.error && <FieldError>{action.error}</FieldError>}
      {local && <CloudflareTunnel info={local.cloudflare} onChange={setNetwork} />}
    </>
  );
}

const stepLabels: Record<AddressTest["steps"][number]["step"], string> = { preflight: "CORS preflight", environment: "Environment", socket: "WebSocket" };

/** How T3 Code would fare connecting to one address. Missing when the address appeared after the test ran. */
function ConnectionSteps({ test }: { test: AddressTest | undefined }) {
  if (!test) return null;
  return (
    <ul className="flex basis-full flex-col gap-1.5 border-t pt-2.5">
      {test.steps.map(({ step, problems }) => (
        <li key={step} className="flex items-start gap-2">
          <HugeiconsIcon
            icon={problems.length ? Cancel01Icon : Tick02Icon}
            strokeWidth={2}
            className={cn("mt-0.5 size-3.5 shrink-0", problems.length ? "text-destructive" : "text-success")}
          />
          <div className="min-w-0">
            <p className="text-[13px]">{stepLabels[step]}</p>
            {problems.map((problem) => (
              <p key={problem} className="text-[13px] break-words text-muted-foreground">
                {problem}
              </p>
            ))}
          </div>
        </li>
      ))}
    </ul>
  );
}

const gettingReady = "Getting the address ready, this can take up to a minute.";
const tunnelStatus: Record<CloudflareInfo["state"], string> = { off: "Off", starting: "Getting ready", running: "Working", failed: "Not working" };

function TunnelBadge({ state }: { state: CloudflareInfo["state"] }) {
  return (
    <Badge variant={state === "failed" ? "destructive" : "secondary"} className="gap-1.5">
      {state === "running" && <span className="size-1.5 rounded-full bg-success" />}
      {tunnelStatus[state]}
    </Badge>
  );
}

function CloudflareTunnel({ info, onChange }: { info: CloudflareInfo; onChange: (network: BridgeNetworkInfo) => void }) {
  const [hostname, setHostname] = useState(info.hostname ?? "");
  const [token, setToken] = useState("");
  const action = useAction();
  const save = (body: { enabled?: boolean; hostname?: string; token?: string | null }) =>
    void action.run(async () => {
      onChange(await api<BridgeNetworkInfo>("/network/cloudflare", { body }));
      setToken("");
    });

  if (!info.installed) {
    return (
      <Section title="Cloudflare Tunnel" actions={<Badge variant="secondary">Not installed</Badge>}>
        <FieldDescription>
          Install cloudflared for a public HTTPS address: <code className="font-mono text-foreground">brew install cloudflared</code>
        </FieldDescription>
      </Section>
    );
  }

  const status = info.url ?? (info.enabled && info.state === "starting" ? gettingReady : "Opens VM Bridge to the internet, behind your password.");
  return (
    <Section title="Cloudflare Tunnel" actions={<TunnelBadge state={info.enabled ? info.state : "off"} />}>
      <Item variant="outline">
        <ItemContent className="min-w-0">
          <ItemTitle>
            <label htmlFor="cloudflare-tunnel">Public HTTPS address</label>
          </ItemTitle>
          <ItemDescription className={cn(info.url && "truncate font-mono text-xs")}>{status}</ItemDescription>
          {info.url && info.mode === "quick" && <ItemDescription>Changes every time VM Bridge restarts. Use your own domain to keep it.</ItemDescription>}
        </ItemContent>
        <ItemActions>
          <Switch id="cloudflare-tunnel" checked={info.enabled} disabled={action.busy} onCheckedChange={(enabled) => save({ enabled })} />
        </ItemActions>
      </Item>
      {info.enabled && info.error && <FieldError>{info.error}</FieldError>}
      <form
        className="flex flex-col gap-4"
        onSubmit={(event) => {
          event.preventDefault();
          save({ hostname, ...(token.trim() ? { token } : {}) });
        }}
      >
        <Field>
          <FieldLabel htmlFor="cloudflare-hostname">Your own domain</FieldLabel>
          <Input id="cloudflare-hostname" className="h-9" value={hostname} placeholder="bridge.example.com" onChange={(event) => setHostname(event.target.value)} />
          <FieldDescription>
            {info.loggedIn || info.hasToken
              ? "Leave empty for a random trycloudflare.com address."
              : "Leave empty for a random trycloudflare.com address. For your own domain, run cloudflared tunnel login on this machine, or paste a tunnel token."}
          </FieldDescription>
        </Field>
        <Field>
          <FieldLabel htmlFor="cloudflare-token">Tunnel token</FieldLabel>
          <Input
            id="cloudflare-token"
            className="h-9"
            type="password"
            autoComplete="off"
            value={token}
            placeholder={info.hasToken ? "Saved, paste a new one to replace it" : "Optional"}
            onChange={(event) => setToken(event.target.value)}
          />
          {info.hasToken && info.port && <FieldDescription>In Cloudflare, point the hostname at http://localhost:{info.port}</FieldDescription>}
        </Field>
        <div className="flex gap-2">
          <Button type="submit" size="lg" className="px-4" disabled={action.busy || (hostname.trim() === (info.hostname ?? "") && !token.trim())}>
            Save
          </Button>
          {info.hasToken && (
            <Button type="button" variant="outline" size="lg" className="px-4" disabled={action.busy} onClick={() => save({ token: null })}>
              Remove token
            </Button>
          )}
        </div>
        {action.error && <FieldError>{action.error}</FieldError>}
      </form>
    </Section>
  );
}

function Password({ source, onLoggedOut }: { source: string | null; onLoggedOut: () => void }) {
  const [current, setCurrent] = useState("");
  const [password, setPassword] = useState("");
  const action = useAction();
  const logOut = () => void api("/logout", { body: {} }).finally(onLoggedOut);
  if (source) {
    return (
      <Section title="Password">
        <div className="flex flex-col gap-4">
          <p className="text-[13px] text-muted-foreground">Change it in {source}. That logs out every browser.</p>
          <div>
            <Button type="button" variant="outline" size="lg" className="px-4" onClick={logOut}>
              Log out
            </Button>
          </div>
        </div>
      </Section>
    );
  }
  return (
    <Section title="Password">
      <form
        className="flex flex-col gap-4"
        onSubmit={(event) => {
          event.preventDefault();
          void action.run(() => api("/key", { body: { current, key: password } })).then((ok) => ok && onLoggedOut());
        }}
      >
        <Field>
          <FieldLabel htmlFor="current-password">Current password</FieldLabel>
          <Input id="current-password" className="h-9" type="password" autoComplete="current-password" value={current} onChange={(event) => setCurrent(event.target.value)} />
        </Field>
        <Field data-invalid={Boolean(action.error)}>
          <FieldLabel htmlFor="new-password">New password</FieldLabel>
          <Input id="new-password" className="h-9" type="password" autoComplete="new-password" minLength={8} value={password} onChange={(event) => setPassword(event.target.value)} />
          <FieldDescription>At least 8 characters. Changing it logs out every browser.</FieldDescription>
          {action.error && <FieldError>{action.error}</FieldError>}
        </Field>
        <div className="flex gap-2">
          <Button type="submit" size="lg" className="px-4" disabled={action.busy || !current || password.length < 8}>
            Change password
          </Button>
          <Button type="button" variant="outline" size="lg" className="px-4" onClick={logOut}>
            Log out
          </Button>
        </div>
      </form>
    </Section>
  );
}
