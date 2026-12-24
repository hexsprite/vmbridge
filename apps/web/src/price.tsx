import type { PricedSize, ProviderInfo } from "@vmbridge/contracts";
import { hoursPerMonth } from "@/lib/vm-status";

type Priced = Pick<ProviderInfo, "priceIs" | "asleepDiskOnly">;

/** Small unit prices keep enough digits to tell providers apart. */
export const unitPrice = (amount: number) => new Intl.NumberFormat(undefined, { style: "currency", currency: "USD", minimumFractionDigits: 2, maximumSignificantDigits: 3 }).format(amount);

/** A price per hour. Null: not published. */
export function rate(hourly: number | null) {
  if (hourly === null) return "Unknown";
  return hourly === 0 ? "Free" : `${unitPrice(hourly)}/h`;
}

/** Sleeping VMs cost so little per hour that a month says more. */
const perMonth = (hourly: number) => `${new Intl.NumberFormat(undefined, { style: "currency", currency: "USD" }).format(hourly * hoursPerMonth)}/month`;

const prefix = { exact: "", most: "up to ", least: "from " };

/** Such as "$0.036/h awake, free asleep". Null on a user's own machines (AWS), which have no price by size. */
export function sizePrice({ runningHourly, asleepHourly }: PricedSize, { priceIs, asleepDiskOnly }: Priced) {
  if (runningHourly === null) return null;
  if (runningHourly === 0 && asleepHourly === 0) return "Free";
  const awake = `${prefix[priceIs]}${rate(runningHourly)} awake`;
  if (asleepHourly === null) return `${awake}, asleep price unknown`;
  if (asleepHourly === 0) return `${awake}, ${asleepDiskOnly ? "disk only" : "free"} asleep`;
  return `${awake}, ${priceIs === "most" ? "up to " : ""}${perMonth(asleepHourly)} asleep`;
}

/** A size to pick, with its price. The closed menu shows the size alone, as it has no room for both. */
export function SizeOption({ size, provider }: { size: PricedSize; provider: Priced }) {
  const price = sizePrice(size, provider);
  return (
    <>
      {size.label}
      {price && <span className="text-xs text-muted-foreground [[data-slot=select-value]_&]:hidden">{price}</span>}
    </>
  );
}
