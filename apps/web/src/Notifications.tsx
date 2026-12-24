import { useState } from "react";
import { toast } from "sonner";
import { notificationKinds, type NotificationAddress, type NotificationKind } from "@vmbridge/contracts";
import { Button } from "@/components/ui/button";
import { Field, FieldDescription, FieldError, FieldLabel } from "@/components/ui/field";
import { Input } from "@/components/ui/input";
import { Item, ItemActions, ItemContent, ItemDescription, ItemTitle } from "@/components/ui/item";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { useAction } from "@/hooks/use-action";
import { api } from "./api.ts";
import { Section } from "./Page.tsx";

const kinds: Record<NotificationKind, { label: string; placeholder: string; hint: string }> = {
  ntfy: {
    label: "ntfy phone app",
    placeholder: "https://ntfy.sh/your-topic",
    hint: "Subscribe to a topic in the ntfy app and enter its address. Anyone who knows the topic can read it, so pick a long, random name.",
  },
  slack: { label: "Slack", placeholder: "https://hooks.slack.com/services/...", hint: "Create an incoming webhook in Slack and paste its address." },
  webhook: { label: "Webhook", placeholder: "https://example.com/hook", hint: "Gets a POST with JSON: title, text and url." },
};

export function Notifications({ address }: { address: NotificationAddress | null }) {
  return (
    <>
      <Address address={address} />
      <Browser />
    </>
  );
}

/** The address is write-only: the server sends back only its host. */
function Address({ address }: { address: NotificationAddress | null }) {
  const [kind, setKind] = useState<NotificationKind>(address?.kind ?? "ntfy");
  const [url, setUrl] = useState("");
  const saving = useAction();
  const testing = useAction();
  return (
    <Section title="Phone and chat">
      <p className="text-sm text-muted-foreground">
        When a thread needs you, finishes or fails, VM Bridge sends the project&apos;s name, the thread&apos;s title and a link to it. Messages and code are never sent.
      </p>
      {address && (
        <div className="flex flex-col gap-2">
          <Item variant="outline">
            <ItemContent className="min-w-0">
              <ItemTitle>{kinds[address.kind].label}</ItemTitle>
              <ItemDescription className="break-all">{address.host}</ItemDescription>
            </ItemContent>
            <ItemActions>
              <Button
                variant="outline"
                size="sm"
                disabled={testing.busy}
                onClick={() => void testing.run(() => api("/notifications/test", { body: {} })).then((ok) => ok && toast.success("Test sent."))}
              >
                Send a test
              </Button>
              <Button
                variant="ghost"
                size="sm"
                className="text-destructive"
                disabled={saving.busy}
                onClick={() => {
                  testing.setError(null);
                  void saving.run(() => api("/notifications", { method: "DELETE" })).then((ok) => ok && toast.success("Address removed."));
                }}
              >
                Remove
              </Button>
            </ItemActions>
          </Item>
          {testing.error && <FieldError className="break-words">{testing.error}</FieldError>}
        </div>
      )}
      <form
        className="flex flex-col gap-6"
        onSubmit={(event) => {
          event.preventDefault();
          testing.setError(null);
          void saving.run(() => api("/notifications", { method: "PUT", body: { kind, url } })).then((ok) => {
            if (!ok) return;
            setUrl("");
            toast.success("Address saved. Send a test to check it.");
          });
        }}
      >
        <Field>
          <FieldLabel htmlFor="notification-kind">Send to</FieldLabel>
          <Select value={kind} onValueChange={(value) => setKind(value as NotificationKind)}>
            <SelectTrigger id="notification-kind" className="w-full data-[size=default]:h-9">
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              {notificationKinds.map((entry) => (
                <SelectItem key={entry} value={entry}>
                  {kinds[entry].label}
                </SelectItem>
              ))}
            </SelectContent>
          </Select>
        </Field>
        <Field data-invalid={Boolean(saving.error)}>
          <FieldLabel htmlFor="notification-address">{address ? "New address" : "Address"}</FieldLabel>
          <Input id="notification-address" className="h-9" type="url" autoComplete="off" placeholder={kinds[kind].placeholder} value={url} onChange={(event) => setUrl(event.target.value)} />
          <FieldDescription>{kinds[kind].hint}</FieldDescription>
          {saving.error && <FieldError>{saving.error}</FieldError>}
        </Field>
        <div>
          <Button type="submit" size="lg" className="px-4" disabled={saving.busy || !url.trim()}>
            {address ? "Replace" : "Save"}
          </Button>
        </div>
      </form>
    </Section>
  );
}

/** Asks this browser to show notifications, such as when a VM that could not start is up. Hidden where it cannot. */
function Browser() {
  const [permission, setPermission] = useState(() => (typeof Notification === "undefined" ? null : Notification.permission));
  if (!permission) return null;
  return (
    <Section title="This browser">
      <Field>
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
    </Section>
  );
}
