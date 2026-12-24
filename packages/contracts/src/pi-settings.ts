// The Pi settings that `vb pi` takes along to a VM.
import { entries, oneOf, onOrOff, pick, text, type Check } from "./settings-checks.ts";

/** A whole number in this range. */
const count =
  (least: number, most: number): Check =>
  (value) =>
    Number.isInteger(value) && (value as number) >= least && (value as number) <= most;
const thinking = oneOf("off", "minimal", "low", "medium", "high", "xhigh", "max");
const modelId = /^[a-z\d][\w.:/@~-]{0,199}$/i;
const oneAtATime = oneOf("all", "one-at-a-time");
const themeName = /^[\w][\w .-]{0,59}$/;
const builtInThemes = ["system", "dark", "light"];

/** Settings that mean the same on every machine. A provider that comes from the user's own extensions is not on a VM, where Pi then picks one. */
const checks: Record<string, Check> = {
  defaultProvider: text(/^[a-z\d][\w.-]{0,59}$/i),
  defaultModel: text(modelId),
  defaultThinkingLevel: thinking,
  hideThinkingBlock: onOrOff,
  steeringMode: oneAtATime,
  followUpMode: oneAtATime,
  doubleEscapeAction: oneOf("tree", "fork", "none"),
  treeFilterMode: oneOf("default", "no-tools", "user-only", "labeled-only", "all"),
  quietStartup: (value) => onOrOff(value) || value === "header",
  collapseChangelog: onOrOff,
  tuiMode: oneOf("regular", "fullscreen"),
  fullscreenExitOutput: oneOf("transcript", "resume-hint"),
  fullscreenScrollbar: oneOf("auto", "always", "hidden"),
  fullscreenCopyOnSelect: onOrOff,
  fullscreenWheelScrollLines: (value) => value === "auto" || count(1, 100)(value),
  editorPaddingX: count(0, 3),
  outputPad: count(0, 1),
  autocompleteMaxVisible: count(3, 20),
  showHardwareCursor: onOrOff,
};
/** The same, one level down. */
const groups: Record<string, Record<string, Check>> = {
  compaction: { enabled: onOrOff, reserveTokens: count(0, 10_000_000), keepRecentTokens: count(0, 10_000_000) },
  markdown: { mermaid: oneOf("off", "final", "streaming"), showLinkUrls: onOrOff, codeBlockIndent: text(/^ {0,8}$/) },
  notices: { cacheMisses: onOrOff, cacheWarming: onOrOff, compactionCosts: onOrOff, reasoningDrops: onOrOff },
};

const color: Check = (value) => count(0, 255)(value) || text(/^(?:#[\da-f]{3,6}|ok(?:lch|hsl)\([\d.% -]{1,40}\)|[\w-]{0,60})$/i)(value);
const colors = (value: unknown) => Object.fromEntries(entries(value).filter(([name, shade]) => /^\w[\w-]{0,59}$/.test(name) && color(shade)));

/** A theme file of the user's own: only names and colors. */
function portableTheme(name: string, value: unknown) {
  const theme = Object.fromEntries(entries(value));
  const parts = { vars: colors(theme.vars), colors: colors(theme.colors), export: colors(theme.export) };
  if (!themeName.test(name) || builtInThemes.includes(name) || !Object.keys(parts.colors).length) return null;
  return { name, ...pick(theme, { appearance: oneOf("dark", "light") }), ...Object.fromEntries(Object.entries(parts).filter(([, part]) => Object.keys(part).length)) };
}

/** The themes a `theme` setting names: one, or one for light and one for dark. */
export const themesNamed = (setting: unknown) => (typeof setting === "string" ? setting.split("/") : []);

/**
 * The part of a Pi settings file that also holds on another machine, with the user's own themes it names under
 * `customThemes`, where `vb pi` puts them. The rest stays out, as it can carry secrets, or name packages, commands and
 * paths that only exist where it was written: extensions, skills, the shell, proxies and anything not known here.
 */
export function portablePiSettings(settings: unknown): Record<string, unknown> {
  const { theme, modelThinkingLevels, customThemes, ...rest } = Object.fromEntries(entries(settings));
  const kept = Object.entries(groups).flatMap(([name, allowed]) => {
    const group = pick(rest[name], allowed);
    return Object.keys(group).length ? [[name, group] as const] : [];
  });
  const levels = Object.fromEntries(entries(modelThinkingLevels).filter(([model, level]) => modelId.test(model) && thinking(level)));
  const own = Object.fromEntries(entries(customThemes));
  const named = themesNamed(theme);
  const themes = Object.fromEntries(
    named.flatMap((name) => {
      const portable = portableTheme(name, own[name]);
      return portable ? [[name, portable] as const] : [];
    }),
  );
  // Pi shows an error at every start for a theme it does not have.
  const hasThemes = (named.length === 1 || named.length === 2) && named.every((name) => builtInThemes.includes(name) || themes[name]);
  return {
    ...pick(rest, checks),
    ...Object.fromEntries(kept),
    ...(Object.keys(levels).length ? { modelThinkingLevels: levels } : {}),
    ...(hasThemes ? { theme } : {}),
    ...(hasThemes && Object.keys(themes).length ? { customThemes: themes } : {}),
  };
}
