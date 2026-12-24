import { escapeHtml, htmlPage } from "../html-page.ts";
import { releaseRepo } from "../release.ts";
import { vmSandbox } from "../security-headers.ts";
import { cookieName, dedicatedHost, sessionCookie } from "./opencode-auth.ts";

// OpenCode's web app comes from a VM, so it opens only at its project's own address. The dashboard's address relays the
// API for OpenCode's other clients. This is what else it answers.

/**
 * `vmbridge opencode`'s sidebar sends this with each dev server request. It serves the answers on this computer, at the
 * dev server's own address. A browser cannot send it to open a page, so none opens at the dashboard's address.
 */
export const sidebarHeader = "x-vmbridge-sidebar";

/** Headers that would change the dashboard's whole address, not only the VM's answer. */
const addressHeaders = ["set-cookie", "clear-site-data", "service-worker-allowed", "strict-transport-security", "report-to", "nel", "alt-svc"];

/** An OpenCode answer on the dashboard's address. Clients read it as they would any other, and a page in it runs apart. */
export function isolated(response: Response) {
  for (const name of addressHeaders) response.headers.delete(name);
  // A policy of the VM's stays beside it, and can only add restrictions.
  response.headers.append("content-security-policy", vmSandbox);
  return response;
}

/** Shown to a browser that opens OpenCode at the dashboard's address. `address` is the project's own, when it has one. */
export function ownAddressPage(address: string | null) {
  if (address) {
    const link = escapeHtml(address);
    return htmlPage(
      403,
      "OpenCode has its own address",
      `<p>In a browser, this project's OpenCode opens here:</p>
<p><a href="${link}">${link}</a></p>
<p>You may need to sign in again.${/^http:\/\/[^/]+\.localhost[:/]/.test(address) ? " Safari can open this address on macOS 26 or later." : ""}</p>`,
    );
  }
  return htmlPage(
    403,
    "OpenCode needs its own address",
    `<p>In a browser, OpenCode can't share an address with the VM Bridge dashboard. You can:</p>
<ul>
<li>Use the OpenCode app or <code>vb opencode</code>, which work with this address.</li>
<li>Open it on the computer that runs VM Bridge, at its <code>localhost</code> address.</li>
<li>Give each project its own address with <code>VMBRIDGE_OPENCODE_DOMAIN</code>. <a href="https://github.com/${releaseRepo}#opencode-connections">How to set it up</a></li>
</ul>`,
  );
}

const endingWorker = `self.addEventListener("install", () => self.skipWaiting());
self.addEventListener("activate", (event) => event.waitUntil((async () => {
  await self.registration.unregister();
  for (const page of await self.clients.matchAll({ type: "window" })) page.navigate(page.url).catch(() => {});
})()));
`;

/**
 * Nothing at the dashboard's address has a service worker, but OpenCode opened there in a browser could leave one. The
 * browser asks for its script again as pages load, and gets one that removes itself and loads those pages again.
 * `Service-Worker-Allowed` lets it replace one that covers the whole address. A dev server's own, which the sidebar asks
 * for, is left alone.
 */
export function endServiceWorker(request: Request, domain?: string) {
  if (request.headers.get("service-worker") !== "script" || request.headers.has(sidebarHeader)) return null;
  if (dedicatedHost(new URL(request.url), domain)) return null;
  return new Response(endingWorker, {
    headers: { "content-type": "text/javascript", "cache-control": "no-store", "service-worker-allowed": "/", "x-content-type-options": "nosniff" },
  });
}

/**
 * For the dashboard's page. A browser that opened OpenCode at this address before still has its session cookie, and may
 * have its files. They go together, once. The dashboard's own cookie stays.
 */
export function withoutOpenCodeFiles(request: Request, response: Response) {
  const url = new URL(request.url);
  if (sessionCookie(request, url) === undefined) return response;
  response.headers.set("clear-site-data", '"cache", "storage"');
  response.headers.append("set-cookie", `${cookieName(url)}=; Path=/; HttpOnly; SameSite=Lax; Max-Age=0`);
  return response;
}
