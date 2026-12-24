import { checksumFor, releaseRepo } from "@vmbridge/server";

async function download(url: string) {
  const response = await fetch(url, { headers: { "user-agent": "vmbridge" }, signal: AbortSignal.timeout(10 * 60_000) });
  if (!response.ok) throw new Error(`Downloading ${url} failed (${response.status}). Nothing was changed.`);
  return response;
}

/** A file from a release, checked against the release's SHA256SUMS and GitHub's record of who built it. */
export async function downloadRelease(release: string, file: string) {
  const base = `https://github.com/${releaseRepo}/releases/download/v${release}`;
  const sums = await (await download(`${base}/SHA256SUMS`)).text();
  const bytes = new Uint8Array(await (await download(`${base}/${file}`)).arrayBuffer());
  verifyChecksum(bytes, sums, file);
  // The checksum comes from the same release, so it only catches a broken download. This catches a swapped one. Loaded
  // here, since it would slow the start of every other command.
  const { verifyProvenance } = await import("./provenance.ts");
  await verifyProvenance(bytes);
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
