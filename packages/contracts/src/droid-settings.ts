// The Droid settings that `vb droid` takes along to a VM.
import { entries, oneOf, onOrOff, pick, text, type Check } from "./settings-checks.ts";

/** One of Factory's own. A `custom:` one is defined with an address and a key, which stay where they are. */
const model = text(/^(?!custom:)[a-z\d][\w.:/@-]{0,199}$/i);
const effort = oneOf("none", "dynamic", "off", "minimal", "low", "medium", "high", "xhigh", "max");
const autonomy = ["off", "low", "medium", "high"];
/** Only the terminal's bell can be heard from a VM. */
const sound = oneOf("off", "bell");

/** Settings that mean the same on every machine. */
const checks: Record<string, Check> = {
  model,
  reasoningEffort: effort,
  // The user's own styles are files.
  outputStyle: oneOf("default", "concise"),
  subagentAutonomyLevel: oneOf("inherit", ...autonomy),
  // Whether Factory's website gets a copy of each session.
  cloudSessionSync: onOrOff,
  includeCoAuthoredByDroid: onOrOff,
  enableDroidShield: onOrOff,
  vimMode: onOrOff,
  diffMode: oneOf("github", "unified"),
  toolResultDisplay: oneOf("expanded", "compact"),
  showThinkingInMainView: onOrOff,
  streamAssistantResponses: onOrOff,
  showTokenUsageIndicator: onOrOff,
  theme: text(/^[a-z][\w-]{0,59}$/i),
  overrideTerminalColors: onOrOff,
  nerdFont: onOrOff,
  completionSound: sound,
  awaitingInputSound: sound,
  soundFocusMode: oneOf("always", "focused", "unfocused"),
};
/** The same, one level down. */
const groups: Record<string, Record<string, Check>> = {
  sessionDefaultSettings: {
    model,
    reasoningEffort: effort,
    interactionMode: oneOf("auto", "spec"),
    autonomyLevel: oneOf(...autonomy),
    // What older versions wrote for the two above, which Droid still reads.
    autonomyMode: oneOf("normal", "spec", "auto-low", "auto-medium", "auto-high"),
    specModeModel: model,
    specModeReasoningEffort: effort,
  },
  telemetry: { enabled: onOrOff },
};

/**
 * The part of Droid's `settings.json` that also holds on another machine. The rest stays out, as it can carry secrets,
 * or name commands, addresses and paths that only exist where it was written: the user's own models, hooks, permission
 * rules, trusted folders and anything not known here.
 */
export function portableDroidSettings(settings: unknown): Record<string, unknown> {
  const sent = Object.fromEntries(entries(settings));
  const kept = Object.entries(groups).flatMap(([name, allowed]) => {
    const group = pick(sent[name], allowed);
    return Object.keys(group).length ? [[name, group] as const] : [];
  });
  return { ...pick(sent, checks), ...Object.fromEntries(kept) };
}
