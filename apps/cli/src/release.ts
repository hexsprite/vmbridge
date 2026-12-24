import { checksumFor, childEnv, releaseRepo } from "@vmbridge/server";

async function download(url: string) {
  const response = await fetch(url, { headers: { "user-agent": "vmbridge" }, signal: AbortSignal.timeout(10 * 60_000) });
  if (!response.ok) throw new Error(`Downloading ${url} failed (${response.status}). Nothing was changed.`);
  return response;
}

/** A file from a release, checked against the release's SHA256SUMS. */
export async function downloadRelease(release: string, file: string) {
  const base = `https://github.com/${releaseRepo}/releases/download/v${release}`;
  const sums = await (await download(`${base}/SHA256SUMS`)).text();
  const bytes = new Uint8Array(await (await download(`${base}/${file}`)).arrayBuffer());
  verifyChecksum(bytes, sums, file);
  return bytes;
}

/** Throws unless SHA256SUMS lists `file` with the SHA-256 of `bytes`. */
export function verifyChecksum(bytes: Uint8Array, sums: string, file: string) {
  const expected = checksumFor(sums, file);
  if (!expected) throw new Error(`The release has no checksum for ${file}. Nothing was changed.`);
  if (new Bun.CryptoHasher("sha256").update(bytes).digest("hex") !== expected) {
    throw new Error("The download does not match its checksum. Nothing was changed.");
  }
}

/** Checks the build attestation with the GitHub CLI when it is installed and signed in. Without it the checksum is the check. */
export function verifyAttestation(file: string) {
  const gh = Bun.which("gh");
  if (!gh || Bun.spawnSync([gh, "auth", "status"], { env: childEnv() }).exitCode !== 0) return;
  const result = Bun.spawnSync([gh, "attestation", "verify", file, "--repo", releaseRepo], { env: childEnv() });
  if (result.exitCode !== 0) {
    const reason = result.stderr.toString().trim().split("\n").at(-1) || "no details";
    throw new Error(`The download's build attestation did not verify (${reason}). Nothing was changed.`);
  }
  console.log("Build attestation verified.");
}
