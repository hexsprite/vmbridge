const acronyms = new Set(["glm", "gpt", "oss"]);

/** A name made from an ID: "anthropic/claude-opus-5-5" becomes "Claude Opus 5.5". */
export function readableName(id: string) {
  return (id.split("/").at(-1) || id)
    // The release date some IDs end in, as in "claude-opus-4-6-20251117".
    .replace(/-20\d{6}$/, "")
    .split(/[-_\s]+/)
    .filter(Boolean)
    .map((word) => (acronyms.has(word.toLowerCase()) ? word.toUpperCase() : word[0]!.toUpperCase() + word.slice(1)))
    .join(" ")
    .replace(/(\d) (?=\d)/g, "$1.");
}

/** A model's name exactly as its provider lists it. One made from its ID stands in when there is none, or it is just the ID. */
export const modelName = (id: string, listed: unknown) => (typeof listed === "string" && listed && listed !== id ? listed : readableName(id));
