import hljs from "highlight.js/lib/core";
import bash from "highlight.js/lib/languages/bash";

/**
 * highlight.js marks a fixed list of commands, wherever they stand: not `apt-get`, `npx` or a tool the script just
 * installed, but `test` in `NODE_ENV=test`. Here a word is a command when it stands where one goes: at the start of a
 * line that does not continue the one before, after `|`, `;`, `&`, `(` or `!`, and after words that another command
 * follows, such as `sudo -E` or `then`. Variables set for the command can come first.
 */
const command = {
  scope: "built_in",
  begin:
    /(?<=(?:(?<!\\\n)^(?:[ \t]*\w+=[^\s"']+[ \t])*|[|;&(!]|\b(?:sudo|env|exec|if|elif|while|until|then|else|do)(?:[ \t]+(?:-\S+|\w+=\S+))*[ \t])[ \t]*)\b(?!(?:if|then|elif|else|fi|for|while|until|do|done|case|esac|in|function|select|time)\b)[a-z][\w.-]*(?![\w.=)(-])/,
};

hljs.registerLanguage("bash", (api) => {
  const language = bash(api);
  return { ...language, keywords: { ...(language.keywords as Record<string, unknown>), built_in: [] }, contains: [command, ...language.contains] };
});

/** A bash script as HTML, escaped, with highlight.js's `hljs-` classes (colored in styles.css). */
export const highlightBash = (script: string) => hljs.highlight(script, { language: "bash" }).value;
