import { useCallback, useEffect, useState } from "react";
import { HugeiconsIcon } from "@hugeicons/react";
import { BrowserIcon } from "@hugeicons/core-free-icons";
import type { AccessReport, ClientInfo } from "@vmbridge/contracts";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { FieldError } from "@/components/ui/field";
import { Item, ItemActions, ItemContent, ItemDescription, ItemGroup, ItemMedia, ItemTitle } from "@/components/ui/item";
import { useAction } from "@/hooks/use-action";
import { accessText } from "@/lib/access";
import { sinceText } from "@/lib/devices";
import { ago, api } from "./api.ts";
import { Section } from "./Page.tsx";

const firstShown = 10;

/** The browsers signed in to the dashboard, and the record of sign-ins, devices and secrets. */
export function Access({ clients, now }: { clients: ClientInfo[]; now: number }) {
  const [report, setReport] = useState<AccessReport | null>(null);
  const [all, setAll] = useState(false);
  const action = useAction();
  const refresh = useCallback(async () => setReport(await api<AccessReport>("/access")), []);
  // Pairing, removing and changing a device all add to the record.
  const devices = JSON.stringify(clients.map((client) => [client.id, client.manageLinks]));
  useEffect(() => void refresh().catch(() => {}), [refresh, devices]);
  if (!report) return null;
  const { browsers, events } = report;

  return (
    <>
      <Section title="Signed-in browsers">
        <ItemGroup className="gap-2">
          {browsers.map((browser) => (
            <Item key={browser.id} variant="outline" size="sm">
              <ItemMedia variant="icon">
                <HugeiconsIcon icon={BrowserIcon} strokeWidth={1.75} />
              </ItemMedia>
              <ItemContent className="min-w-0">
                <ItemTitle>
                  {browser.name ?? "Unknown browser"}
                  {browser.current && <Badge variant="secondary">This browser</Badge>}
                </ItemTitle>
                <ItemDescription className="break-words">
                  {browser.lastUsedAt ? `Used ${ago(browser.lastUsedAt, now)}` : `Signed in ${ago(browser.signedInAt, now)}`}
                  {browser.address && ` from ${browser.address}`}
                </ItemDescription>
              </ItemContent>
              <ItemActions>
                <Button
                  variant="ghost"
                  className="text-destructive"
                  aria-label={`End ${browser.name ?? "unknown browser"}`}
                  disabled={action.busy}
                  onClick={() => void action.run(() => api(`/browsers/${browser.id}`, { method: "DELETE" }).then(refresh))}
                >
                  End
                </Button>
              </ItemActions>
            </Item>
          ))}
        </ItemGroup>
        {action.error && <FieldError>{action.error}</FieldError>}
      </Section>

      {events.length > 0 && (
        <Section title="Sign-ins and changes">
          <ul className="divide-y rounded-xl border">
            {(all ? events : events.slice(0, firstShown)).map((event) => (
              <li key={event.id} className="flex items-baseline justify-between gap-4 px-4 py-2.5 text-sm">
                <div className="min-w-0">
                  <p className={event.action === "sign-in-failed" ? "break-words text-destructive" : "break-words"}>{accessText(event)}</p>
                  <p className="break-words text-xs text-muted-foreground">{[event.device, event.address].filter(Boolean).join(", ")}</p>
                </div>
                <time className="shrink-0 text-xs text-muted-foreground tabular-nums" dateTime={new Date(event.at).toISOString()}>
                  {sinceText(event.at, now)}
                </time>
              </li>
            ))}
          </ul>
          {!all && events.length > firstShown && (
            <div>
              <Button variant="outline" onClick={() => setAll(true)}>
                Show all
              </Button>
            </div>
          )}
        </Section>
      )}
    </>
  );
}
