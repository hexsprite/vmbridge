// How the settings files of agents are read: only what is known to hold on another machine passes.

export type Check = (value: unknown) => boolean;
export const oneOf =
  (...values: string[]): Check =>
  (value) =>
    typeof value === "string" && values.includes(value);
export const text =
  (pattern: RegExp): Check =>
  (value) =>
    typeof value === "string" && pattern.test(value);
export const onOrOff: Check = (value) => typeof value === "boolean";

export const entries = (value: unknown) => (value && typeof value === "object" && !Array.isArray(value) ? Object.entries(value) : []);
export const pick = (value: unknown, allowed: Record<string, Check>) =>
  Object.fromEntries(entries(value).filter(([name, setting]) => Object.hasOwn(allowed, name) && allowed[name]!(setting)));
