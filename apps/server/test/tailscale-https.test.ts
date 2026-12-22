import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { chmodSync, existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { CloudflareInfo } from "@vmbridge/contracts";
import { BunNetwork } from "../src/bun/bridge-network.ts";
import { approveLink, tailscaleBinary } from "../src/bun/network.ts";
import type { Secrets, Settings } from "../src/settings.ts";
import type { CloudflareTunnel } from "../src/bun/tunnel.ts";

const dnsName = "box.tail1234.ts.net";
const approveUrl = "https://login.tailscale.com/f/serve?node=n1";

/**
 * A `tailscale` CLI on PATH that serves from a state file. Until `allowed` exists, `serve --bg` prints Tailscale's
 * request to allow Serve on the tailnet and waits, as the real one does.
 */
let dir: string;
let path: string | undefined;
beforeAll(() => {
  dir = mkdtempSync(join(tmpdir(), "vmbridge-tailscale-"));
  const script = `#!/bin/sh
state="${dir}/served"
case "$*" in
  "status --json") echo '{"BackendState":"Running","CertDomains":["${dnsName}"],"Self":{"DNSName":"${dnsName}.","TailscaleIPs":["100.64.0.1"]}}' ;;
  "serve status --json") if [ -f "$state" ]; then cat "$state"; else echo '{}'; fi ;;
  serve\\ --bg*)
    if [ -f "${dir}/broken" ]; then echo "error: listener already exists for port 443" >&2; exit 1; fi
    if [ ! -f "${dir}/allowed" ]; then
      printf '\\nServe is not enabled on your tailnet.\\nTo enable, visit:\\n\\n         ${approveUrl}\\n\\n'
      while [ ! -f "${dir}/allowed" ]; do sleep 0.05; done
      echo "Success."
    fi
    echo '{"TCP":{"443":{"HTTPS":true}},"Web":{"${dnsName}:443":{"Handlers":{"/":{"Proxy":"http://127.0.0.1:3998"}}}}}' > "$state"
    echo "Available within your tailnet: https://${dnsName}/" ;;
  *off) rm -f "$state" ;;
  *) echo "unexpected: $*" >&2; exit 1 ;;
esac
`;
  writeFileSync(join(dir, "tailscale"), script);
  chmodSync(join(dir, "tailscale"), 0o755);
  path = process.env.PATH;
  process.env.PATH = `${dir}:${path}`;
  // Never the real one: these tests turn HTTPS on and off.
  if (tailscaleBinary() !== join(dir, "tailscale")) throw new Error("The fake tailscale CLI is not the one VM Bridge would run.");
});
afterAll(() => {
  process.env.PATH = path;
  rmSync(dir, { recursive: true, force: true });
});

function network() {
  const cloudflare = { enabled: false, state: "off", url: null } as unknown as CloudflareInfo;
  return new BunNetwork({
    served: () => ({ hosts: ["127.0.0.1"], port: 3998, fixed: false, localNetwork: false, publicUrl: null }),
    applyAddresses: async () => {},
    settings: {} as Settings,
    secrets: {} as Secrets,
    tunnel: () => ({ info: () => cloudflare }) as unknown as CloudflareTunnel,
    httpsAnswerMs: 200,
  });
}

describe("turning on Tailscale HTTPS", () => {
  test("when the tailnet must allow it first, shows Tailscale's link, keeps waiting without the dashboard, and finishes once allowed", async () => {
    const bridge = network();
    const answer = await bridge.change("https", { enabled: true });
    expect(answer?.tailscale).toMatchObject({ httpsUrl: null, httpsChange: { turning: "on", approveUrl, error: null } });
    // A reload, or another tab, sees the same.
    expect((await bridge.info()).tailscale.httpsChange.turning).toBe("on");
    // The switch again while it waits starts nothing new.
    expect((await bridge.change("https", { enabled: false }))?.tailscale.httpsChange.turning).toBe("on");

    writeFileSync(join(dir, "allowed"), "");
    for (let i = 0; i < 100 && (await bridge.info()).tailscale.httpsChange.turning; i++) await Bun.sleep(20);
    expect((await bridge.info()).tailscale).toMatchObject({ httpsUrl: `https://${dnsName}`, httpsChange: { turning: null, approveUrl: null, error: null } });

    const off = await bridge.change("https", { enabled: false });
    expect(off?.tailscale).toMatchObject({ httpsUrl: null, httpsChange: { turning: null, error: null } });
    expect(existsSync(join(dir, "served"))).toBe(false);
  });

  test("a change Tailscale refuses says why, and the next try clears it", async () => {
    const bridge = network();
    writeFileSync(join(dir, "broken"), "");
    const answer = await bridge.change("https", { enabled: true });
    expect(answer?.tailscale).toMatchObject({ httpsUrl: null, httpsChange: { turning: null, error: "error: listener already exists for port 443" } });

    rmSync(join(dir, "broken"));
    expect((await bridge.change("https", { enabled: true }))?.tailscale).toMatchObject({ httpsUrl: `https://${dnsName}`, httpsChange: { error: null } });
    await bridge.change("https", { enabled: false });
  });

  test("Tailscale's link is the one to allow it, not the address it serves", () => {
    const output = `Available within your tailnet:\n\nhttps://${dnsName}:8443/\n|-- / proxy http://127.0.0.1:3998\n`;
    expect(approveLink(output, dnsName)).toBeNull();
    expect(approveLink(`To enable, visit:\n\n         ${approveUrl}\n`, dnsName)).toBe(approveUrl);
  });
});
