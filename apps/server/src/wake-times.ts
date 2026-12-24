import type { ProviderId, ProviderListing } from "@vmbridge/contracts";
import { median } from "./analytics.ts";
import type { Store } from "./store.ts";

/** Seconds a wake took in the live runs in docs/PROVIDERS.md, until T3 answered. The middle, where runs differed. */
const testRuns: Partial<Record<ProviderId, number>> = {
  agent37: 6,
  boat: 20.7,
  boxd: 8.5,
  cubicle: 8,
  daytona: 10.5,
  e2b: 16,
  freestyle: 8.3,
  instabox: 10.5,
  microsandbox: 35.1,
  railway: 56,
  superserve: 15.7,
  vast: 56,
};

/** Fewer own wakes than this say little, such as one that waited for a slow network. */
const enoughWakes = 3;

/** How long a wake on `provider` usually takes: the median of this VM Bridge's latest ones, else VM Bridge's test runs. */
export function usualWake(store: Pick<Store, "recentWakeMs">, provider: ProviderId): ProviderListing["wake"] {
  const own = store.recentWakeMs(provider);
  if (own.length >= enoughWakes) return { ms: median(own)!, own: true };
  const seconds = testRuns[provider];
  return seconds === undefined ? null : { ms: seconds * 1000, own: false };
}
