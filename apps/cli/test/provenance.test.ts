import { expect, test } from "bun:test";
import type { SerializedBundle } from "@sigstore/bundle";
import { TrustedRoot } from "@sigstore/protobuf-specs";
import seeds from "@sigstore/tuf/seeds.json" with { type: "json" };
import { toTrustMaterial } from "@sigstore/verify";
import { verifyBundle } from "../src/provenance.ts";

// Real build records of vmbridge-linux-x64, as GitHub serves them, checked against the trusted certificates that ship
// with the Sigstore package.
const fixture = async (release: string) => (await Bun.file(`${import.meta.dir}/attestations/${release}.json`).json()) as SerializedBundle;
const trust = toTrustMaterial(
  TrustedRoot.fromJSON(JSON.parse(Buffer.from(seeds["https://tuf-repo-cdn.sigstore.dev"].targets["trusted_root.json"], "base64").toString())),
);
const release54 = "013e167d16840f60e3c00eadf1d97ff2825e54777913f9e31ab5458b33ad61ac";
const release14 = "b02f2dbfd544766906f378e12a4bc4931ef353e2da64b257019d3badb07d880e";

test("accepts a program the release workflow built on main", async () => {
  const bundle = await fixture("v1.1.54");
  expect(() => verifyBundle(bundle, release54, trust)).not.toThrow();
});

test("refuses another program, also when the record is changed to list it", async () => {
  const bundle = await fixture("v1.1.54");
  const other = "f".repeat(64);
  expect(() => verifyBundle(bundle, other, trust)).toThrow("another file");

  const envelope = bundle.dsseEnvelope!;
  const payload = Buffer.from(Buffer.from(envelope.payload, "base64").toString().replace(release54, other)).toString("base64");
  expect(() => verifyBundle({ ...bundle, dsseEnvelope: { ...envelope, payload } } as SerializedBundle, other, trust)).toThrow();
});

test("refuses a build of a pushed tag, though the same workflow signed it", async () => {
  const bundle = await fixture("v1.1.14");
  expect(() => verifyBundle(bundle, release14, trust)).toThrow("signed by https://github.com/vkpdeveloper/vmbridge/.github/workflows/release.yml@refs/tags/v1.1.14");
});
