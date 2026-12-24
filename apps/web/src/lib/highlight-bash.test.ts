import { expect, test } from "bun:test";
import { highlightBash } from "./highlight-bash.ts";

/** The words highlighted as one kind, in order. */
const marked = (script: string, kind: string) => [...highlightBash(script).matchAll(new RegExp(`<span class="hljs-${kind}">([^<]*)</span>`, "g"))].map((match) => match[1]);

test("commands are marked wherever one goes, known to bash or not, and their arguments are not", () => {
  const script = `#!/bin/bash
sudo -E apt-get install -y \\
  ffmpeg \\
  jq
curl -fsSL https://install.meteor.com | sh && meteor --version
if ! playwright --version; then
  npx -y playwright@1.60 install
fi
DEBIAN_FRONTEND=noninteractive dpkg -i document.deb
export NODE_ENV=test`;
  expect(marked(script, "built_in")).toEqual(["sudo", "apt-get", "curl", "sh", "meteor", "playwright", "npx", "dpkg", "export"]);
  expect(marked(script, "keyword")).toEqual(["if", "then", "fi"]);
  expect(marked(script, "attr")).toEqual(["-E", "-y", "-fsSL", "--version", "--version", "-y", "-i"]);
});

test("the text stays exactly as typed, with HTML in it escaped", () => {
  const script = `echo "<img src=x onerror=alert(1)>" # a & b\n\n  cat <<'EOF'\n</pre><script>\nEOF\n`;
  const html = highlightBash(script);
  expect(html).not.toMatch(/<(?!\/?span)/);
  const text = html.replace(/<[^>]+>/g, "").replaceAll("&lt;", "<").replaceAll("&gt;", ">").replaceAll("&quot;", '"').replaceAll("&#x27;", "'").replaceAll("&amp;", "&");
  expect(text).toBe(script);
});
