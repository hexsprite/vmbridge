"use client";

import { useEffect, useRef, useState } from "react";
import { copy } from "@/lib/copy";
import { providers } from "@/lib/data";
import { useInView, useReducedMotion } from "@/lib/hooks";
import { Logo, ProviderLogo } from "./brand";
import { Section } from "./Section";
import { useSiteState } from "./SiteState";

/** Each provider's seat: its percent position and the spoke path back to the centre. The radii repeat around the ring. */
const seats = (radii: number[]) =>
  providers.map((provider, i) => {
    const angle = ((-90 + i * (360 / providers.length)) * Math.PI) / 180;
    const radius = radii[i % radii.length];
    const x = Math.round((50 + radius * Math.cos(angle)) * 100) / 100;
    const y = Math.round((50 + radius * Math.sin(angle)) * 100) / 100;
    return { provider, x, y, spoke: `M50 50 L ${x} ${y}` };
  });

const ring = seats([38]);
/** Fifteen names do not fit side by side on a phone, so every third seat moves in. */
const staggered = seats([40, 42, 24]);

/**
 * The fifteen providers on a ring around the bridge mark: the ring is the whole demo.
 * Title and body sit in the left column at xl; the ring fills the right and stays
 * visible, centred, at every width. Nodes are sized so neighbours never overlap.
 */
export function Providers() {
  const orbit = useRef<HTMLDivElement>(null);
  const inView = useInView(orbit);
  const reduced = useReducedMotion();
  const { phase } = useSiteState();
  const packets = inView && !reduced && phase !== "asleep";
  const [seen, setSeen] = useState(false);
  useEffect(() => {
    if (inView) setSeen(true);
  }, [inView]);
  const shown = reduced || seen;

  return (
    <Section id="providers" title={copy.providers.title} body={copy.providers.body}>
      <div ref={orbit}>
        <Ring spots={staggered} shown={shown} packets={packets} className="aspect-[5/6] max-w-[22rem] sm:hidden" />
        <Ring spots={ring} shown={shown} packets={packets} className="hidden aspect-square max-w-[34rem] sm:block xl:short:max-w-[32rem]" />
      </div>
    </Section>
  );
}

function Ring({ spots, shown, packets, className }: { spots: typeof ring; shown: boolean; packets: boolean; className: string }) {
  return (
    <div data-provider-ring className={`relative mx-auto w-full ${className}`}>
      <svg viewBox="0 0 100 100" preserveAspectRatio="none" className="absolute inset-0 size-full" aria-hidden>
        <circle
          cx={50}
          cy={50}
          r={38}
          fill="none"
          stroke="rgb(255 255 255 / 0.22)"
          strokeDasharray="0.6 1.6"
          strokeWidth={1}
          vectorEffect="non-scaling-stroke"
        />
        {spots.map((spot) => (
          <path
            key={spot.provider.id}
            d={spot.spoke}
            fill="none"
            stroke="rgb(255 255 255 / 0.16)"
            strokeWidth={1}
            vectorEffect="non-scaling-stroke"
          />
        ))}
        {packets
          ? spots.map((spot, i) => (
              <path
                key={spot.provider.id}
                d="M0 0h0.01"
                fill="none"
                stroke="var(--primary)"
                strokeWidth={7}
                strokeLinecap="round"
                vectorEffect="non-scaling-stroke"
              >
                <animateMotion dur="1.6s" begin={`-${(i * 1.6) / spots.length}s`} repeatCount="indefinite" path={spot.spoke} />
              </path>
            ))
          : null}
      </svg>
      <div className="absolute top-1/2 left-1/2 -translate-x-1/2 -translate-y-1/2 rounded-md bg-background p-3">
        <Logo className="size-12 sm:size-14" />
      </div>
      {spots.map((spot, i) => (
        <div
          key={spot.provider.id}
          className={`reveal-scale absolute -translate-x-1/2 -translate-y-1/2 rounded-md sm:bg-background ${shown ? "reveal-in" : ""}`}
          style={{ left: `${spot.x}%`, top: `${spot.y}%`, transitionDelay: shown ? `${Math.min(i, 8) * 60}ms` : "0ms" }}
        >
          <div className="flex flex-col items-center gap-0.5 p-0.5 opacity-90 transition-[transform,opacity] duration-150 hover:-translate-y-0.5 hover:opacity-100 sm:gap-1 sm:p-1.5">
            <span className="bg-background transition-transform duration-150 hover:scale-[1.06]">
              <ProviderLogo provider={spot.provider} className="size-8 rounded-md ring-white/10 sm:size-11" />
            </span>
            <span className="bg-background text-[11px] leading-4 font-medium sm:text-[13px] sm:leading-normal">{spot.provider.name}</span>
          </div>
        </div>
      ))}
    </div>
  );
}
