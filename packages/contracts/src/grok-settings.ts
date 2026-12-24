// The Grok Build settings that `vb grok` takes along to a VM.
import { entries, oneOf, onOrOff, pick, text, type Check } from "./settings-checks.ts";

/** A whole number in this range. */
const count =
  (least: number, most: number): Check =>
  (value) =>
    Number.isInteger(value) && (value as number) >= least && (value as number) <= most;
/** Grok falls back to one of its own for a name it does not know, for models too. */
const theme = text(/^[a-z][a-z\d_-]{0,39}$/i);

/** Settings that mean the same on every machine, by their table in Grok's file. */
const tables: Record<string, Record<string, Check>> = {
  models: {
    default: text(/^[a-z\d][\w.:/@~-]{0,199}$/i),
    default_reasoning_effort: oneOf("none", "minimal", "low", "medium", "high", "xhigh", "max"),
  },
  keys: { vim: oneOf("off", "nav", "all") },
  ui: {
    theme,
    auto_dark_theme: theme,
    auto_light_theme: theme,
    compact_mode: onOrOff,
    show_thinking_blocks: onOrOff,
    show_timeline: onOrOff,
    timestamps: oneOf("off", "minimal", "on"),
    tool_call_density: oneOf("detailed", "compact-shells", "compact-ungrouped", "compact-grouped", "compact-all-grouped"),
    render_mermaid: oneOf("auto", "on", "off"),
    render_math: oneOf("auto", "unicode", "simple", "off"),
    max_thoughts_width: count(40, 500),
    link_urls: oneOf("auto", "show"),
    shortcut_hints: oneOf("full", "minimal"),
    sidebar_default_open: onOrOff,
    prompt_suggestions: onOrOff,
    multiline_default: onOrOff,
    follow_up_behavior: oneOf("queue", "steer"),
    combine_queued_prompts: onOrOff,
    double_escape: oneOf("rewind", "tree", "none"),
    confirm_before_rewind: onOrOff,
    single_ctrl_c_quit: onOrOff,
    // Older files have this one in place of `keys.vim`.
    vim_mode: onOrOff,
    cursor_blink: onOrOff,
    page_flip_on_send: onOrOff,
    scroll_speed: count(1, 100),
    scroll_lines: count(1, 10),
    scroll_mode: oneOf("auto", "wheel", "trackpad"),
    invert_scroll: onOrOff,
    keep_text_selection: oneOf("flash", "hold", "word_select"),
  },
};

/**
 * The part of Grok's `config.toml` that also holds on another machine, by table as there. The rest stays out, as it can
 * carry secrets, or name commands, addresses and paths that only exist where it was written: the user's own models, MCP
 * servers, hooks, permission rules, the status line and anything not known here.
 */
export function portableGrokSettings(settings: unknown): Record<string, Record<string, unknown>> {
  const sent = Object.fromEntries(entries(settings));
  return Object.fromEntries(
    Object.entries(tables).flatMap(([name, allowed]) => {
      const table = pick(sent[name], allowed);
      return Object.keys(table).length ? [[name, table] as const] : [];
    }),
  );
}
