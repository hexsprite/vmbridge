import type { AccessAction, AccessEvent } from "@vmbridge/contracts";

const texts: Record<AccessAction, (subject: string) => string> = {
  "signed-in": () => "Signed in",
  "sign-in-failed": () => "Wrong password",
  "signed-out": () => "Logged out",
  "browser-ended": (browser) => `Ended ${browser}`,
  "password-changed": () => "Changed the password",
  "link-created": (device) => `Made a pairing link for ${device}`,
  "link-removed": (device) => `Cancelled the pairing link for ${device}`,
  "device-paired": (device) => `Paired ${device}`,
  "token-created": (token) => `Made the token ${token}`,
  "device-changed": (device) => `Changed what ${device} can do`,
  "device-removed": (device) => `Removed ${device}`,
  "project-password-shown": (project) => `Showed the OpenCode password of ${project}`,
  "project-password-changed": (project) => `Changed the OpenCode password of ${project}`,
  "secret-changed": (secret) => `Saved ${secret}`,
  "secret-removed": (secret) => `Removed ${secret}`,
  "vm-distrusted": (vm) => `Stopped trusting ${vm}`,
  "vm-trusted": (vm) => `Trusted ${vm} again`,
};

/** An entry of the record of sign-ins, devices and secrets, in words. */
export function accessText({ action, subject, count }: Pick<AccessEvent, "action" | "subject" | "count">) {
  const text = texts[action](subject ?? "an unknown one");
  return count > 1 ? `${text}, ${count} times` : text;
}
