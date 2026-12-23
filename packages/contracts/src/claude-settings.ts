// The Claude Code settings that `vb claude` takes along to a VM.

type Check = (value: unknown) => boolean;
const oneOf =
  (...values: string[]): Check =>
  (value) =>
    typeof value === "string" && values.includes(value);
const text =
  (pattern: RegExp): Check =>
  (value) =>
    typeof value === "string" && pattern.test(value);
const onOrOff: Check = (value) => typeof value === "boolean";

const modelName = /^[a-z][\w.:[\]-]{0,99}$/i;
const effort = oneOf("low", "medium", "high", "xhigh");
/** A number of tokens. */
const compactWindow: Check = (value) => typeof value === "number" && Number.isInteger(value) && value >= 100_000 && value <= 10_000_000;

/** Settings that mean the same on every machine. Custom themes and output styles are files on the user's own. */
const checks: Record<string, Check> = {
  model: text(modelName),
  effortLevel: effort,
  autoCompactEnabled: onOrOff,
  autoCompactWindow: compactWindow,
  alwaysThinkingEnabled: onOrOff,
  fastMode: onOrOff,
  language: text(/^[\p{L}\p{M}][\p{L}\p{M} ()-]{0,39}$/u),
  outputStyle: oneOf("default", "Proactive", "Explanatory", "Learning"),
  theme: oneOf("auto", "dark", "light", "dark-daltonized", "light-daltonized", "dark-ansi", "light-ansi"),
  tui: oneOf("default", "fullscreen"),
  viewMode: oneOf("default", "verbose", "focus"),
  editorMode: oneOf("normal", "vim"),
  verbose: onOrOff,
  showThinkingSummaries: onOrOff,
  showTurnDuration: onOrOff,
  spinnerTipsEnabled: onOrOff,
  prefersReducedMotion: onOrOff,
  syntaxHighlightingDisabled: onOrOff,
  axScreenReader: onOrOff,
  skipDangerousModePermissionPrompt: onOrOff,
};
/** What `/effort` and `/autocompact` save for each model, under `modelSettings`. */
const modelChecks: Record<string, Check> = {
  effortLevel: effort,
  autoCompactWindow: (value) => value === "auto" || compactWindow(value),
};
/** Not "dontAsk", which refuses all but what the user's permission rules allow, as those stay behind. */
const permissionChecks: Record<string, Check> = {
  defaultMode: oneOf("default", "manual", "acceptEdits", "plan", "auto", "bypassPermissions"),
};

const entries = (value: unknown) => (value && typeof value === "object" && !Array.isArray(value) ? Object.entries(value) : []);
const pick = (value: unknown, allowed: Record<string, Check>) =>
  Object.fromEntries(entries(value).filter(([name, setting]) => Object.hasOwn(allowed, name) && allowed[name]!(setting)));

/**
 * The part of a Claude Code settings file that also holds on another machine. The rest stays out, as it can carry
 * secrets, or name commands and paths that only exist where it was written: `env`, `apiKeyHelper`, hooks, the status
 * line, MCP servers, plugins, permission rules and anything not known here.
 */
export function portableClaudeSettings(settings: unknown): Record<string, unknown> {
  const { modelSettings, permissions } = Object.fromEntries(entries(settings));
  const models = entries(modelSettings).flatMap(([model, value]) => {
    const kept = pick(value, modelChecks);
    return modelName.test(model) && Object.keys(kept).length ? [[model, kept] as const] : [];
  });
  const mode = pick(permissions, permissionChecks);
  return {
    ...pick(settings, checks),
    ...(models.length ? { modelSettings: Object.fromEntries(models) } : {}),
    ...(Object.keys(mode).length ? { permissions: mode } : {}),
  };
}
