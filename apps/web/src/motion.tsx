import { useEffect, useState, type ReactNode } from "react";
import { cn } from "@/lib/utils";

/** How many times `value` has changed since this mounted. As a key, it replays an animation on each change but the first show. */
export function useChanges(value: unknown) {
  const [seen, setSeen] = useState({ value, changes: 0 });
  if (Object.is(seen.value, value)) return seen.changes;
  setSeen({ value, changes: seen.changes + 1 });
  return seen.changes + 1;
}

/** Keeps the last `value` for `ms` after it becomes null, so what shows it can leave with an animation. */
export function usePresence<T>(value: T | null, ms: number) {
  const [kept, setKept] = useState(value);
  if (value !== null && value !== kept) setKept(value);
  const leaving = value === null && kept !== null;
  useEffect(() => {
    if (!leaving) return;
    const timer = setTimeout(() => setKept(null), ms);
    return () => clearTimeout(timer);
  }, [leaving, ms]);
  return { shown: value ?? kept, leaving };
}

export interface ListRow<T> {
  id: string;
  item: T;
  /** It joined after the list was first shown. */
  fresh: boolean;
  /** It is gone, and only shown while it leaves. */
  leaving: boolean;
}

/** The items to draw: each new one marked fresh, and each removed one kept in its place for `ms` while it leaves. */
export function useList<T>(items: readonly T[], id: (item: T) => string, ms = 240): ListRow<T>[] {
  const [first] = useState(() => new Set(items.map(id)));
  const [state, setState] = useState<{ items: readonly T[]; gone: { item: T; after: string | null }[] }>({ items, gone: [] });
  let { gone } = state;
  if (state.items !== items) {
    const now = new Set(items.map(id));
    const back = gone.some((row) => now.has(id(row.item)));
    const removed = state.items.flatMap((item, index) => (now.has(id(item)) ? [] : [{ item, after: index ? id(state.items[index - 1]!) : null }]));
    // The same array when nothing left, so a refresh does not start the wait again.
    if (back || removed.length) gone = [...gone.filter((row) => !now.has(id(row.item))), ...removed];
    setState({ items, gone });
  }
  useEffect(() => {
    if (!gone.length) return;
    const timer = setTimeout(() => setState((current) => ({ ...current, gone: [] })), ms);
    return () => clearTimeout(timer);
  }, [gone, ms]);
  const rows = items.map((item): ListRow<T> => ({ id: id(item), item, fresh: !first.has(id(item)), leaving: false }));
  for (const { item, after } of gone) {
    const index = after === null ? 0 : rows.findIndex((row) => row.id === after) + 1;
    rows.splice(after !== null && index === 0 ? rows.length : index, 0, { id: id(item), item, fresh: false, leaving: true });
  }
  return rows;
}

/** A row of a list from `useList`, which opens as it joins and closes as it leaves. */
export function Row({ row, className, children }: { row: ListRow<unknown>; className?: string; children: ReactNode }) {
  return (
    <div className={cn("row", row.leaving ? "row-out pointer-events-none" : row.fresh && "row-in", className)} inert={row.leaving}>
      <div>{children}</div>
    </div>
  );
}

/** Opens around its content, and closes once there is none. For notices that push the page down. */
export function Reveal({ children, className }: { children: ReactNode; className?: string }) {
  const { shown, leaving } = usePresence(children || null, 240);
  if (!shown) return null;
  return (
    <div className={cn("row", leaving ? "row-out" : "row-in", className)}>
      <div>{shown}</div>
    </div>
  );
}

/** Slides its content in whenever `on` changes, but not the first time. */
export function Swap({ on, className, children }: { on: unknown; className?: string; children: ReactNode }) {
  const changes = useChanges(on);
  return (
    <span key={changes} className={cn("inline-flex items-center", changes > 0 && "swap", className)}>
      {children}
    </span>
  );
}

const digits = Array.from({ length: 10 }, (_, digit) => <span key={digit}>{digit}</span>);

/** Text whose digits roll to their new values like a meter, up from zero at first. The rest of it stays put. */
export function Rolling({ children }: { children: string | number }) {
  const text = String(children);
  const [rolling, setRolling] = useState(false);
  // After the first paint, or the browser would never see the zeros.
  useEffect(() => {
    const frame = requestAnimationFrame(() => setRolling(true));
    return () => cancelAnimationFrame(frame);
  }, []);
  return (
    <span className="relative inline-flex tabular-nums">
      <span className="sr-only">{text}</span>
      {[...text].map((character, index) => (
        // Counted from the end, so the cents stay the cents when the number gets longer.
        <span key={text.length - index} aria-hidden className={/\d/.test(character) ? "digit" : "whitespace-pre"}>
          {/\d/.test(character) ? <span style={{ transform: `translateY(-${rolling ? Number(character) : 0}lh)` }}>{digits}</span> : character}
        </span>
      ))}
    </span>
  );
}

/** Runs a state change as a view transition where the browser has them, so elements with a transition name fly to their new place. */
export function transition(change: () => Promise<void>) {
  if (document.startViewTransition) document.startViewTransition(change);
  else void change();
}

/** A short shake for a refused form. */
export function shake(element: HTMLElement | null) {
  if (!element || matchMedia("(prefers-reduced-motion: reduce)").matches) return;
  element.animate({ transform: ["translateX(0)", "translateX(-6px)", "translateX(5px)", "translateX(-3px)", "translateX(0)"] }, { duration: 320, easing: "ease-out" });
}
