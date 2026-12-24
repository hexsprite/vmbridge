import { useEffect, useRef, useState, type CSSProperties, type ReactNode } from "react";
import { flushSync } from "react-dom";
import { parseAsString, parseAsStringLiteral, useQueryStates } from "nuqs";
import { HugeiconsIcon, type IconSvgElement } from "@hugeicons/react";
import { Analytics01Icon, File01Icon, FlowConnectionIcon, Logout01Icon, MagicWand01Icon, Settings01Icon, UserAccountIcon } from "@hugeicons/core-free-icons";
import { Button } from "@/components/ui/button";
import { Field, FieldError, FieldGroup, FieldLabel } from "@/components/ui/field";
import { Input } from "@/components/ui/input";
import { Toaster } from "@/components/ui/sonner";
import { TooltipProvider } from "@/components/ui/tooltip";
import { useAction } from "@/hooks/use-action";
import { failingDevices, sinceText } from "@/lib/devices";
import { cn } from "@/lib/utils";
import { api, loopback, onLoggedOut, useLive, useTick } from "./api.ts";
import { Logo } from "./brand.tsx";
import { Accounts } from "./Accounts.tsx";
import { BudgetBanner } from "./Budget.tsx";
import { Distrust } from "./Distrust.tsx";
import { Logs } from "./Logs.tsx";
import { MoveDialog } from "./MoveVm.tsx";
import { Reveal, shake, Swap, transition } from "./motion.tsx";
import { boxStyle, NavIndicator, useSlidingNav } from "./nav.tsx";
import { Onboarding } from "./Onboarding.tsx";
import { Settings, type SettingsTab } from "./Settings.tsx";
import { Skills } from "./Skills.tsx";
import { Usage, type UsageTab } from "./Usage.tsx";
import { VmMenu } from "./VmMenu.tsx";
import { Vms } from "./Vms.tsx";

const views = [
  { id: "canvas", label: "VMs", icon: FlowConnectionIcon },
  { id: "logs", label: "Logs", icon: File01Icon },
  { id: "usage", label: "Usage", icon: Analytics01Icon },
  { id: "accounts", label: "Accounts", icon: UserAccountIcon },
  { id: "skills", label: "Skills", icon: MagicWand01Icon },
  { id: "settings", label: "Settings", icon: Settings01Icon },
] as const satisfies readonly { id: string; label: string; icon: IconSvgElement }[];

type View = (typeof views)[number]["id"];

/** Tabs that other pages link straight to. */
interface ViewTabs {
  usage: UsageTab;
  settings: SettingsTab;
}

type Place = { [V in View]: { view: V; tab?: V extends keyof ViewTabs ? ViewTabs[V] : never; vm?: V extends "canvas" ? string : never } }[View];

/**
 * The view, its page's tab and the open VM (see Vms.tsx) live in the URL so a reload keeps your place. A new view starts on its first tab unless the link names one.
 * Links from before pages were merged are rewritten in main.tsx.
 */
function useView() {
  // `q` is the search in Logs, which a link can fill in (see VmLogsLink). It does not outlast the visit.
  const [{ view, tab }, setUrl] = useQueryStates({ view: parseAsStringLiteral(views.map((entry) => entry.id)), tab: parseAsString, q: parseAsString, vm: parseAsString });
  return [view, tab, (next: Place) => void setUrl({ view: next.view, tab: next.tab ?? null, q: null, vm: next.vm ?? null })] as const;
}

interface AuthState {
  authenticated: boolean;
  hasPassword: boolean;
  onboarded: boolean;
}

const onboardingPath = "/dashboard/onboarding";

export function App() {
  const [auth, setAuth] = useState<AuthState | null>(null);
  // Committed synchronously, so a view transition around it (finishing onboarding) captures the new screen.
  const refresh = () => api<AuthState>("/auth").then((next) => flushSync(() => setAuth(next)));
  useEffect(() => {
    void refresh();
    return onLoggedOut(() => void refresh());
  }, []);

  // A fresh bridge, or a logged in one that never finished onboarding, goes there. Once finished, onboarding goes to the dashboard.
  const screen = !auth ? null : !auth.hasPassword || (auth.authenticated && !auth.onboarded) ? "onboarding" : auth.authenticated ? "dashboard" : "login";
  useEffect(() => {
    if (screen === "onboarding" && location.pathname !== onboardingPath) history.replaceState(null, "", onboardingPath);
    if (screen === "dashboard" && location.pathname === onboardingPath) history.replaceState(null, "", "/dashboard");
  }, [screen]);

  return (
    <TooltipProvider delayDuration={300}>
      {auth && screen === "onboarding" && <Onboarding hasPassword={auth.hasPassword} onChanged={refresh} />}
      {screen === "dashboard" && <Dashboard onLoggedOut={() => transition(refresh)} />}
      {screen === "login" && <Login onLoggedIn={() => transition(refresh)} />}
      <Toaster position="bottom-right" />
    </TooltipProvider>
  );
}

// Loopback traffic never leaves the machine, so plain HTTP is only a concern from other addresses.
const unencrypted = location.protocol === "http:" && !loopback;

function Login({ onLoggedIn }: { onLoggedIn: () => void }) {
  const [key, setKey] = useState("");
  const action = useAction();
  const fields = useRef<HTMLDivElement>(null);
  return (
    <main className="grid min-h-full place-items-center px-4">
      <form
        className="flex w-full max-w-sm flex-col gap-8"
        onSubmit={(event) => {
          event.preventDefault();
          void action.run(() => api("/login", { body: { key } })).then((ok) => (ok ? onLoggedIn() : shake(fields.current)));
        }}
      >
        <div className="flex flex-col items-center gap-4">
          <Logo className="size-12 [view-transition-name:logo]" />
          <h1 className="text-xl font-semibold tracking-tight">VM Bridge</h1>
        </div>
        <FieldGroup ref={fields}>
          <Field data-invalid={Boolean(action.error)}>
            <FieldLabel htmlFor="key">Password</FieldLabel>
            <Input id="key" type="password" className="h-10" autoFocus autoComplete="current-password" value={key} onChange={(event) => setKey(event.target.value)} />
            {action.error && <FieldError>{action.error}</FieldError>}
          </Field>
          <Button type="submit" size="lg" className="h-10" disabled={action.busy || !key}>
            Log in
          </Button>
          {unencrypted && <p className="text-center text-sm text-muted-foreground">This connection is not encrypted. For HTTPS, turn on Tailscale HTTPS or Cloudflare Tunnel in Settings.</p>}
        </FieldGroup>
      </form>
    </main>
  );
}

function Dashboard({ onLoggedOut }: { onLoggedOut: () => void }) {
  const { overview, traffic, online } = useLive();
  const [chosen, tab, go] = useView();
  const view: View = chosen ?? (overview && !overview.setup.provider ? "accounts" : "canvas");
  const setupDone = overview && overview.setup.provider && overview.setup.github && overview.setup.agents;
  const current = views.find((entry) => entry.id === view)!;
  const now = useTick(30_000);
  // Only failures: a device that is just away, such as a closed laptop, shows on the Devices tab.
  const failing = overview ? failingDevices(overview.clients, traffic, now) : [];
  const trouble = overview?.connectTrouble ?? null;

  return (
    <div className="flex h-full flex-col">
      <header className="flex h-12 shrink-0 items-center gap-3 px-3 sm:px-4">
        <Logo className="size-7 [view-transition-name:logo]" />
        <span className="text-lg text-faint">/</span>
        <nav className="flex min-w-0 items-center gap-2 text-sm">
          <Swap on={view} className="truncate font-medium">
            {current.label}
          </Swap>
        </nav>
        <div className={cn("ml-auto flex items-center gap-2 text-xs transition-colors", online ? "text-muted-foreground" : "text-warning")}>
          <span className={cn("size-2 rounded-full transition-colors", online ? "bg-success" : "bg-warning")} />
          <Swap on={online}>{online ? "Live" : "Reconnecting"}</Swap>
        </div>
      </header>
      {overview && <VmMenu overview={overview} onOpen={(vm) => go({ view: "canvas", vm })} />}
      {overview && <MoveDialog overview={overview} />}
      <Reveal>{overview && overview.budget.level !== "ok" && <BudgetBanner budget={overview.budget} onView={() => go({ view: "usage", tab: "costs" })} />}</Reveal>

      <div className="flex min-h-0 flex-1 flex-col sm:flex-row">
        <Sidebar
          view={overview ? view : undefined}
          setupPending={Boolean(overview && !setupDone)}
          onView={(next) => go({ view: next })}
          onLogOut={() => void api("/logout", { body: {} }).finally(onLoggedOut)}
        />

        <div className="mx-2 flex min-h-0 min-w-0 flex-1 flex-col sm:mr-3 sm:mb-3 sm:ml-0">
          <Reveal>
            {trouble && (
              <div role="status" className="mb-2 flex items-center gap-3 rounded-xl border border-warning/40 bg-warning/10 px-3 py-2 text-sm">
                <span className="min-w-0 flex-1">
                  T3 Code reached VM Bridge {trouble.reads} times since {sinceText(trouble.since, now)} but could not connect.
                </span>
                <Button variant="outline" size="sm" onClick={() => go({ view: "settings", tab: "addresses" })}>
                  Test connection
                </Button>
              </div>
            )}
          </Reveal>
          <Reveal>
            {overview?.password.short && !(view === "settings" && tab === "password") && (
              <div role="status" className="mb-2 flex items-center gap-3 rounded-xl border border-warning/40 bg-warning/10 px-3 py-2 text-sm">
                <span className="min-w-0 flex-1">VM Bridge is on the internet with a password of fewer than {overview.password.minLength} characters.</span>
                <Button variant="outline" size="sm" onClick={() => go({ view: "settings", tab: "password" })}>
                  Change it
                </Button>
              </div>
            )}
          </Reveal>
          <Reveal>
            {failing.length > 0 && !(view === "settings" && tab === "devices") && (
              <div role="status" className="mb-2 flex items-center gap-3 rounded-xl border border-warning/40 bg-warning/10 px-3 py-2 text-sm">
                <span className="min-w-0 flex-1">
                  {failing.map((client) => (
                    <span key={client.id} className="block break-words">
                      {client.name}'s requests are failing: {client.reason}.
                    </span>
                  ))}
                </span>
                <Button variant="outline" size="sm" onClick={() => go({ view: "settings", tab: "devices" })}>
                  Devices
                </Button>
              </div>
            )}
          </Reveal>
          <main className="relative min-h-0 flex-1 overflow-hidden rounded-xl border bg-background [view-transition-name:panel]">
            {overview && (
              <Arrive key={view} view={view}>
                {view === "canvas" && <Vms overview={overview} traffic={traffic} onPair={() => go({ view: "settings", tab: "devices" })} />}
                {view === "logs" && <Logs overview={overview} traffic={traffic} />}
                {view === "usage" && <Usage overview={overview} />}
                {view === "accounts" && <Accounts overview={overview} />}
                {view === "skills" && <Skills overview={overview} />}
                {view === "settings" && <Settings overview={overview} traffic={traffic} onLoggedOut={onLoggedOut} />}
              </Arrive>
            )}
          </main>
        </div>
      </div>
      {overview && <Distrust overview={overview} />}
    </div>
  );
}

let lastView: View | undefined;

/** A view, coming in from the side of the rail it was picked on. The canvas has an entrance of its own. */
function Arrive({ view, children }: { view: View; children: ReactNode }) {
  const [shift] = useState(() => {
    const at = (id: View) => views.findIndex((entry) => entry.id === id);
    return !lastView || view === "canvas" ? 0 : Math.sign(at(view) - at(lastView)) * 14;
  });
  useEffect(() => void (lastView = view), [view]);
  return (
    <div className="arrive h-full" style={{ "--shift-y": `${shift}px` } as CSSProperties}>
      {children}
    </div>
  );
}

/**
 * The icon rail on the left, a bottom bar on phones. One tooltip follows the pointer from icon to icon.
 * `view` waits for the overview, since that can change the default view; the highlight then starts in place instead of sliding there.
 */
function Sidebar({ view, setupPending, onView, onLogOut }: { view?: View; setupPending: boolean; onView: (view: View) => void; onLogOut: () => void }) {
  const { hover, current, navProps, itemProps } = useSlidingNav(view);
  // Like the tooltip provider's delay: the first tooltip waits, then it follows the pointer at once. Keyboard focus shows it right away.
  const [tipReady, setTipReady] = useState(false);
  const shown = hover?.shown ?? false;
  const focused = hover?.focused ?? false;
  useEffect(() => {
    setTipReady(shown && focused);
    if (!shown || focused) return;
    const timer = setTimeout(() => setTipReady(true), 300);
    return () => clearTimeout(timer);
  }, [shown, focused]);
  const item = "relative size-10 rounded-lg text-muted-foreground hover:bg-transparent dark:hover:bg-transparent";

  return (
    <nav
      {...navProps}
      className="relative order-last flex shrink-0 items-center justify-around gap-1 px-2 py-1.5 sm:order-none sm:w-14 sm:flex-col sm:justify-start sm:px-0 sm:py-2"
    >
      {hover && <NavIndicator box={hover.box} shown={hover.shown} slide={hover.slide} className="rounded-lg bg-muted/50" />}
      {current && <NavIndicator box={current.box} slide={current.slide} className="rounded-lg bg-accent" />}
      {views.map((entry) => (
        <Button
          key={entry.id}
          {...itemProps(entry.id, entry.label)}
          variant="ghost"
          size="icon-lg"
          aria-label={entry.label}
          aria-current={view === entry.id ? "page" : undefined}
          onClick={() => onView(entry.id)}
          className={cn(item, view === entry.id && "text-foreground")}
        >
          <HugeiconsIcon icon={entry.icon} className="size-5" strokeWidth={1.75} />
          {entry.id === "accounts" && setupPending && <span className="absolute top-2 right-2 size-1.5 rounded-full bg-warning" />}
        </Button>
      ))}
      <Button {...itemProps("logout", "Log out")} variant="ghost" size="icon-lg" aria-label="Log out" className={cn(item, "max-sm:hidden sm:mt-auto")} onClick={onLogOut}>
        <HugeiconsIcon icon={Logout01Icon} className="size-5" strokeWidth={1.75} />
      </Button>
      {hover && (
        // The buttons carry their names, so this label only repeats them for sighted users.
        <span
          aria-hidden
          className={cn("pointer-events-none absolute top-0 left-0 z-50 ease-out motion-reduce:transition-none", hover.slide && tipReady && "transition-transform duration-200")}
          style={boxStyle(hover.box)}
        >
          <span
            className={cn(
              "absolute bottom-full left-1/2 mb-2 w-max -translate-x-1/2 rounded-md bg-foreground px-3 py-1.5 text-xs text-background transition-opacity duration-150 motion-reduce:transition-none sm:top-1/2 sm:bottom-auto sm:left-full sm:mb-0 sm:ml-2 sm:translate-x-0 sm:-translate-y-1/2",
              !(shown && tipReady) && "opacity-0",
            )}
          >
            {hover.label}
            <span className="absolute bottom-0 left-1/2 size-2.5 -translate-x-1/2 translate-y-1/2 rotate-45 rounded-[2px] bg-foreground sm:top-1/2 sm:bottom-auto sm:left-0 sm:-translate-y-1/2" />
          </span>
        </span>
      )}
    </nav>
  );
}
