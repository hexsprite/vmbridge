import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { bundleFromJSON, type SerializedBundle } from "@sigstore/bundle";
import { getTrustedRoot } from "@sigstore/tuf";
import { toSignedEntity, toTrustMaterial, Verifier, type TrustMaterial } from "@sigstore/verify";
import { githubHeaders, releaseRepo } from "@vmbridge/server";

/**
 * Who has to have signed a release: this repository's release workflow, run on main. GitHub vouches for that in the
 * signing certificate, so changing a release's files is not enough. A tag's own run does not count, since whoever can
 * push a tag can put any code behind it, while main only takes reviewed changes.
 */
const signer = `https://github.com/${releaseRepo}/.github/workflows/release.yml@refs/heads/main`;
const issuer = "https://token.actions.githubusercontent.com";

/** Throws unless `bundle` is a build record signed by `signer` that lists `sha256`. */
export function verifyBundle(bundle: SerializedBundle, sha256: string, trust: TrustMaterial) {
  const parsed = bundleFromJSON(bundle);
  if (parsed.content.$case !== "dsseEnvelope") throw new Error("it is not a build record");
  // Checks the certificate, its public log entry and the signature over the record.
  const { identity } = new Verifier(trust).verify(toSignedEntity(parsed), { extensions: { issuer } });
  // Compared here, since the library reads the name it is given as a pattern that may match only part of the signer's.
  if (identity?.subjectAlternativeName !== signer) throw new Error(`it was signed by ${identity?.subjectAlternativeName ?? "someone unknown"}`);
  const record = JSON.parse(parsed.content.dsseEnvelope.payload.toString("utf8")) as { subject?: { digest?: { sha256?: string } }[] };
  if (!record.subject?.some((subject) => subject.digest?.sha256 === sha256)) throw new Error("it is for another file");
}

/** Sigstore's current certificates and log keys, checked against the ones this build came with. */
async function sigstoreTrust() {
  // A new folder each time, so a damaged cache can never block updates.
  const cachePath = mkdtempSync(join(tmpdir(), "vmbridge-sigstore-"));
  try {
    return toTrustMaterial(await getTrustedRoot({ cachePath }));
  } catch (error) {
    throw new Error("VM Bridge couldn't reach Sigstore to check who built the download. Nothing was changed.", { cause: error });
  } finally {
    rmSync(cachePath, { recursive: true, force: true });
  }
}

/** Throws unless GitHub has a build record showing that VM Bridge's release workflow made `bytes` from main. */
export async function verifyProvenance(bytes: Uint8Array) {
  const sha256 = new Bun.CryptoHasher("sha256").update(bytes).digest("hex");
  const response = await fetch(`https://api.github.com/repos/${releaseRepo}/attestations/sha256:${sha256}`, {
    headers: githubHeaders(),
    signal: AbortSignal.timeout(30_000),
  });
  if (response.status === 403 || response.status === 429) {
    throw new Error("GitHub is limiting requests from this network, so the download could not be checked. Try again in an hour. Nothing was changed.");
  }
  if (!response.ok && response.status !== 404) throw new Error(`GitHub answered ${response.status} when asked who built the download. Nothing was changed.`);
  const { attestations = [] } = response.ok ? ((await response.json()) as { attestations?: { bundle: SerializedBundle }[] }) : {};
  if (attestations.length === 0) throw new Error("GitHub has no record of VM Bridge's release workflow building this download. Nothing was changed.");
  const trust = await sigstoreTrust();
  let reason = "";
  for (const { bundle } of attestations) {
    try {
      return verifyBundle(bundle, sha256, trust);
    } catch (error) {
      reason = error instanceof Error ? error.message : String(error);
    }
  }
  throw new Error(`The download's build record did not verify: ${reason}. Nothing was changed.`);
}
