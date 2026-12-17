import { sleep } from "../runtime.ts";
import { str, type Projection, type Wire } from "./types.ts";

/**
 * Message search over the threads VM Bridge saved from VMs that are not connected, so a search finds them without
 * waking them. It follows T3's `ThreadSearch.search` (t3code apps/server/src/orchestration-v2/ThreadSearch.ts) and the
 * matcher in packages/shared/src/paletteSearch.ts, with these simplifications: no use or pick boosts, decomposed
 * accents read as written, and a phrase may cross a Markdown heading.
 */

/** One thread search hit, as T3's `OrchestrationThreadSearchMatch`. */
export interface SearchMatch extends Wire {
  threadId: string;
  projectId: string;
  source: "user" | "assistant";
  snippet: string;
  messageCreatedAt: string | null;
  quality?: number;
  hits?: number;
  messageId?: string;
}

/** A saved thread the search may read: the thread's shell row fields and where its saved copy lives. */
export interface SavedThread {
  threadId: string;
  projectId: string;
  vmId: string;
  /** Changes whenever the saved copy may have, so a cached read of an older copy is not used. */
  version: string;
}

/** A message as T3's message index holds it: its text as it reads. */
interface SavedMessage {
  id: string;
  source: "user" | "assistant";
  text: string;
  createdAt: string | null;
}

// Yield between batches so a newer query can interrupt a cold search without dropping older threads.
const batchSize = 8;
// What the cache keeps: messages, not the rest of a thread's history, so it stays small enough for a Worker.
const cacheChars = 8_000_000;
// Larger threads are searched in full without retaining them in the cache.
const threadChars = 1_000_000;
// Matching messages read per search, as T3's MESSAGE_HIT_LIMIT.
const hitLimit = 2_000;

export class SavedThreadSearch {
  /** Each thread's searchable messages, newest first, by thread, in least recently used order. */
  private readonly cache = new Map<string, { version: string; messages: SavedMessage[]; chars: number }>();
  private chars = 0;

  constructor(private readonly load: (threadId: string, vmId: string) => Projection | null) {}

  /**
   * One hit per thread, ranked as T3 ranks one server's hits and cut to `limit`. `threads` are read in the order
   * given, so put the newest first.
   */
  async search(query: string, limit: number, threads: readonly SavedThread[], signal: AbortSignal): Promise<SearchMatch[]> {
    const matcher = messageMatcher(query);
    if (!matcher) return [];
    type Hit = { thread: SavedThread; message: SavedMessage; quality: number; offset: number };
    const best = new Map<string, Hit>();
    const counts = new Map<string, number>();
    let read = 0;
    let batch = 0;
    for (const thread of threads) {
      if (batch === batchSize) {
        await sleep(0);
        batch = 0;
      }
      if (signal.aborted) return [];
      batch++;
      const messages = this.cached(thread) ?? this.remember(thread, this.load(thread.threadId, thread.vmId));
      for (const message of messages) {
        const match = matcher(message.text);
        if (!match) continue;
        const hit = { thread, message, ...match };
        const current = best.get(thread.threadId);
        // Messages at the thread's best quality: a thread that keeps using the word ranks above a passing mention.
        if (!current || hit.quality > current.quality) counts.set(thread.threadId, 1);
        else if (hit.quality === current.quality) counts.set(thread.threadId, (counts.get(thread.threadId) ?? 1) + 1);
        if (!current || compareHits(hit, current) < 0) best.set(thread.threadId, hit);
        if (++read >= hitLimit) break;
      }
      if (read >= hitLimit) break;
    }
    return [...best.values()]
      .sort(compareHits)
      .slice(0, limit)
      .map(({ thread, message, quality, offset }) => ({
        threadId: thread.threadId,
        projectId: thread.projectId,
        source: message.source,
        snippet: searchSnippet(message.text, offset),
        messageCreatedAt: message.createdAt,
        quality,
        hits: counts.get(thread.threadId) ?? 1,
        messageId: message.id,
      }));
  }

  private cached(thread: SavedThread) {
    const entry = this.cache.get(thread.threadId);
    if (entry?.version !== thread.version) return undefined;
    this.cache.delete(thread.threadId);
    this.cache.set(thread.threadId, entry);
    return entry.messages;
  }

  private remember(thread: SavedThread, projection: Projection | null) {
    const messages = projection ? searchableMessages(projection).reverse() : [];
    const chars = messages.reduce((total, message) => total + message.text.length, 0);
    if (chars > threadChars) return messages;
    const previous = this.cache.get(thread.threadId);
    if (previous) this.chars -= previous.chars;
    this.cache.delete(thread.threadId);
    this.cache.set(thread.threadId, { version: thread.version, messages, chars });
    this.chars += chars;
    for (const [threadId, entry] of this.cache) {
      if (this.chars <= cacheChars) break;
      this.cache.delete(threadId);
      this.chars -= entry.chars;
    }
    return messages;
  }
}

/** Best word match first, then what the user wrote, then the newest, as T3 picks and ranks a thread's hit. */
function compareHits(
  left: { quality: number; message: SavedMessage },
  right: { quality: number; message: SavedMessage },
) {
  return (
    right.quality - left.quality ||
    Number(left.message.source !== "user") - Number(right.message.source !== "user") ||
    (right.message.createdAt ?? "").localeCompare(left.message.createdAt ?? "")
  );
}

export const attachmentOnlyPrompt =
  "[User attached one or more files without additional text. Respond using the conversation context and the attached files.]";

/** T3 sends a message of only attachments as this prompt, which clients hide. */
export const isAttachmentOnlyPrompt = (text: string) => text.replace(/^Ultrathink:\s*/i, "") === attachmentOnlyPrompt;

/**
 * The messages of a saved thread T3 indexes for search: its own settled user and assistant messages the thread shows.
 * Not an agent's notices in the user's name, answers shown inside question cards, or attachment-only prompts.
 */
function searchableMessages(projection: Projection): SavedMessage[] {
  const messages = new Map(
    (Array.isArray(projection.messages) ? (projection.messages as Wire[]) : []).map((message) => [message.id, message]),
  );
  return (projection.visibleTurnItems ?? []).flatMap((row) => {
    const item = (row.item ?? {}) as Wire;
    const id = str(item.messageId);
    if (row.visibility !== "local" || !id || item.streaming === true || id.startsWith("async-answer:")) return [];
    if (item.type !== "user_message" && item.type !== "assistant_message") return [];
    const source = item.type === "user_message" ? "user" : "assistant";
    if (source === "user" && (str(item.createdBy) ?? "user") !== "user") return [];
    const message = messages.get(id);
    const text = str(item.text) || str(message?.text) || "";
    if (!text.trim() || isAttachmentOnlyPrompt(text)) return [];
    return [{ id, source, text: readableText(text), createdAt: str(message?.createdAt) ?? null }];
  });
}

// Inline links and images, label first: `[label](href "title")`.
const markdownLink = /!?\[([^\]\n]*)\]\((?:<[^>\n]*>|[^()\s]*(?:\([^()\s]*\)[^()\s]*)*)(?:\s+"[^"\n]*")?\)/g;
const webhookToken = /(\/(?:v1\/hooks\/[0-9a-f]{16}|api\/hooks)\/[^/\s"'\\]+\/)[A-Za-z0-9_-]+/g;

/** A message as it reads, links as their labels, and with webhook URL tokens withheld as T3 withholds them. */
function readableText(text: string) {
  return text.replace(markdownLink, "$1").replace(webhookToken, "$1[withheld]");
}

const snippetLength = 240;
const snippetLead = 24;
const isLowSurrogate = (code: number) => code >= 0xdc00 && code <= 0xdfff;

/** Up to 240 characters from a few words before `at`, without code and bold marks, whitespace collapsed. */
export function searchSnippet(text: string, at: number) {
  let start = Math.max(0, at - snippetLead);
  const wordStart = text.slice(start, at).search(/\s/);
  if (start > 0 && wordStart !== -1) start += wordStart + 1;
  while (start < at && isLowSurrogate(text.charCodeAt(start))) start++;
  const rawEnd = Math.min(text.length, start + snippetLength * 2);
  const shown = text
    .slice(start, rawEnd)
    .replace(/`+|\*\*/g, "")
    .replace(/\s+/g, " ")
    .trim();
  let end = Math.min(shown.length, snippetLength - 2);
  if (end < shown.length && isLowSurrogate(shown.charCodeAt(end))) end--;
  const cut = end < shown.length || rawEnd < text.length;
  return `${start > 0 ? "…" : ""}${shown.slice(0, end)}${cut ? "…" : ""}`;
}

// Matching, as T3's `messageMatcher`.

const alphanumeric = /[\p{L}\p{N}]/u;
const letterMark = /(?![\uFE00-\uFE0F\u{E0100}-\u{E01EF}])[\p{Mn}\p{Mc}]/u;
const spaceless = /[\u0E00-\u0EFF\u1000-\u109F\u1780-\u17FF]/;
const lowercase = /\p{Ll}/u;
const uppercase = /\p{Lu}/u;
const digit = /\p{N}/u;
const symbol = /\p{So}/u;
const apostrophe = /['’]/;
const curlyApostrophes = /[\u2018\u2019]/g;
const nonAscii = /[\u0080-\uffff]/;
const strokeLetters: Record<string, string> = { ł: "l", ø: "o", đ: "d", ð: "d", ħ: "h", ı: "i" };

const wholeWord = 1;
const prefix = 0.8;
const midWord = 0.3;
const phraseBonus = 0.25;
const nearBonus = 0.1;
const nearSpan = 60;
const exactGap = 16;

function foldCharacter(character: string) {
  return character
    .normalize("NFKD")
    .replace(/\p{M}/gu, "")
    .toLowerCase()
    .replace("ς", "σ")
    .replace(/[‘’]/, "'")
    .replace(/[łøđðħı]/, (letter) => strokeLetters[letter]!);
}

/** Case and accents folded one UTF-16 unit at a time, so offsets still read from the original text. */
function foldInPlace(text: string) {
  return text
    .replace(/[\u0080-\uffff]/g, (character) => {
      const folded = foldCharacter(character);
      return folded.length === 1 ? folded : character;
    })
    .toLowerCase();
}

// "İ" lowercases to two units, which would shift every offset after it.
function lowerInPlace(text: string) {
  const lower = text.toLowerCase();
  return lower.length === text.length ? lower : foldInPlace(text);
}

const isCjk = (character: string) => {
  const code = character.codePointAt(0) ?? 0;
  return (code >= 0x3040 && code <= 0x30ff) || (code >= 0x3400 && code <= 0x4dbf) || (code >= 0x4e00 && code <= 0x9fff) || (code >= 0xf900 && code <= 0xfaff);
};
// Two Chinese, Japanese, or Korean characters already make a word.
const hasCjkWord = (token: string) =>
  Array.from(token).some((character) => {
    const code = character.codePointAt(0) ?? 0;
    return isCjk(character) || (code >= 0xac00 && code <= 0xd7af);
  });

/** After a non-letter, at a camelCase or digit boundary, or at any Chinese or Japanese character. */
function isWordStart(beforePrevious: string, previous: string, character: string, next: string) {
  const afterApostrophe = apostrophe.test(previous) && alphanumeric.test(beforePrevious);
  const continues = alphanumeric.test(previous) || (letterMark.test(previous) && alphanumeric.test(character) && !spaceless.test(character));
  return (
    (alphanumeric.test(character) || symbol.test(character)) &&
    !afterApostrophe &&
    (previous === "" ||
      !continues ||
      (lowercase.test(previous) && uppercase.test(character)) ||
      (uppercase.test(previous) && uppercase.test(character) && lowercase.test(next)) ||
      digit.test(previous) !== digit.test(character) ||
      isCjk(character))
  );
}

function startsWordAt(text: string, index: number) {
  const character = text[index]!;
  // A token that opens with punctuation (such as ".ts") brings its own boundary.
  if (!alphanumeric.test(character) && !symbol.test(character)) return true;
  return isWordStart(text[index - 2] ?? "", text[index - 1] ?? "", character, text[index + 1] ?? "");
}

function endsWordAt(text: string, end: number) {
  if (end >= text.length) return true;
  const next = text[end]!;
  if (letterMark.test(next)) return false;
  return !alphanumeric.test(next) || startsWordAt(text, end);
}

// A commit SHA or UUID part: a hit past its start does not count ("cafe" in "7cafe52bb8").
const hexId = /^(?=[a-f]*\d)[0-9a-f]{7,}$/i;
function insideHexId(text: string, start: number, end: number) {
  let from = start;
  while (from > 0 && alphanumeric.test(text[from - 1]!)) from--;
  if (from === start) return false;
  let to = end;
  while (to < text.length && alphanumeric.test(text[to]!)) to++;
  return hexId.test(text.slice(from, to));
}

function unwrapQuery(query: string) {
  let start = 0;
  let end = query.length;
  while (start < end && /["'`“”‘’\s]/.test(query[start]!)) start++;
  while (end > start && /["'`“”‘’\s]/.test(query[end - 1]!)) end--;
  return query.slice(start, end);
}

/** Double quotes around the whole query ask for its words together, as typed. */
function isExactQuery(query: string) {
  const trimmed = query.trim();
  return trimmed.length > 2 && /["“”]/.test(trimmed[0]!) && /["“”]/.test(trimmed.at(-1)!);
}

/** Tokens of three or more characters (or two CJK ones) must match; shorter ones only narrow. */
function messageSearchTokens(query: string) {
  const words = unwrapQuery(query).replace(curlyApostrophes, "'").normalize("NFC").toLowerCase().split(/\s+/).filter(Boolean);
  const searchable = (token: string) => {
    const length = Array.from(token).length;
    return length >= 3 || (length === 2 && hasCjkWord(token));
  };
  return { long: words.filter(searchable), short: words.filter((token) => !searchable(token)), words, exact: isExactQuery(query) };
}

const escapeRegExp = (text: string) => text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

/** The query's words side by side as whole words: within a paragraph, or for an exact query, a short gap. */
function wordsTogether(words: readonly string[], exact: boolean) {
  if (words.length < 2 || words.some((word) => word.length === 0)) return null;
  const escaped = words.map(escapeRegExp);
  return exact
    ? new RegExp(escaped.join(String.raw`(?![^\S\n]*\n[^\S\n]*\n)\s{1,${exactGap}}`), "gu")
    : new RegExp(escaped.join(String.raw`(?=\s)[^\S\n]*(?:\n[^\S\n]*)?`), "gu");
}

function findPhrase(text: string, searched: string, pattern: RegExp) {
  pattern.lastIndex = 0;
  for (let match = pattern.exec(searched); match !== null; match = pattern.exec(searched)) {
    const end = match.index + match[0].length;
    if (startsWordAt(text, match.index) && endsWordAt(text, end)) return { start: match.index, end };
    pattern.lastIndex = match.index + 1;
  }
  return null;
}

/** Where `token` best sits in `searched`: a whole word, else a word start, else inside a word. */
function findToken(text: string, searched: string, token: string, firstOnly: boolean) {
  let quality = 0;
  let at: number[] = [];
  for (let index = searched.indexOf(token); index !== -1; index = searched.indexOf(token, index + 1)) {
    const end = index + token.length;
    if (insideHexId(text, index, end)) continue;
    const found = !startsWordAt(text, index) ? midWord : endsWordAt(text, end) ? wholeWord : prefix;
    if (found > quality) {
      quality = found;
      at = [index];
      if (firstOnly && quality === wholeWord) break;
    } else if (!firstOnly && found === quality) at.push(index);
  }
  return at.length === 0 ? null : { at, quality };
}

/** The shortest stretch of text holding one place of each word. */
function shortestSpan(places: readonly (readonly number[])[]) {
  const hits = places.flatMap((at, word) => at.map((index) => ({ index, word }))).sort((left, right) => left.index - right.index);
  const counts = places.map(() => 0);
  let covered = 0;
  let best = { start: hits[0]?.index ?? 0, length: Number.POSITIVE_INFINITY };
  let left = 0;
  for (const hit of hits) {
    if (++counts[hit.word]! === 1) covered++;
    while (covered === places.length) {
      const first = hits[left]!;
      if (hit.index - first.index < best.length) best = { start: first.index, length: hit.index - first.index };
      if (--counts[first.word]! === 0) covered--;
      left++;
    }
  }
  return best;
}

/**
 * Grades a message against the query, null when it does not match: 1 when every searched word is whole, 0.8 when
 * one only starts a word, 0.3 when one only sits inside words, plus 0.25 when the words are written together, else
 * 0.1 when they are near. Null for a query with no word long enough to search.
 */
export function messageMatcher(query: string) {
  const { long, short, words, exact } = messageSearchTokens(query);
  if (long.length === 0) return null;
  const tokens = [...long, ...short].map((token) => ({
    token,
    folded: foldInPlace(token),
    nonAscii: nonAscii.test(token),
    // A short token must start a word: "fts" is not in "drafts".
    mustStartWord: Array.from(token).length < 4,
    // Too short to search, so it only narrows.
    grades: long.includes(token),
  }));
  const phrase = wordsTogether(words, exact);
  const foldedPhrase = wordsTogether(words.map(foldInPlace), exact);
  const queryNonAscii = nonAscii.test(query);
  return (text: string): { quality: number; offset: number } | null => {
    const plain = lowerInPlace(text);
    let folded: string | undefined;
    let quality = wholeWord;
    const positions: number[][] = [];
    for (const { token, folded: foldedToken, nonAscii: tokenNonAscii, mustStartWord, grades } of tokens) {
      let found = findToken(text, plain, token, tokens.length === 1);
      // Accents typed or left out: "cafe" finds "Café".
      if (found?.quality !== wholeWord && foldedToken && (tokenNonAscii || nonAscii.test(text))) {
        const alternative = findToken(text, (folded ??= foldInPlace(text)), foldedToken, tokens.length === 1);
        if (alternative && (!found || alternative.quality >= found.quality)) found = alternative;
      }
      if (!found || (found.quality === midWord && mustStartWord)) return null;
      if (grades) quality = Math.min(quality, found.quality);
      positions.push(found.at);
    }
    const straight = (value: string) => value.replace(curlyApostrophes, "'");
    const together =
      (phrase && findPhrase(text, straight(plain), phrase)) ??
      (foldedPhrase && (queryNonAscii || nonAscii.test(text)) ? findPhrase(text, straight((folded ??= foldInPlace(text))), foldedPhrase) : null);
    if (together) return { quality: quality + phraseBonus, offset: together.start };
    // An exact query matches only written together; a single word must be whole.
    if (exact && (words.length > 1 || quality < wholeWord)) return null;
    const near = shortestSpan(positions);
    return {
      quality: long.length > 1 && near.length <= nearSpan ? quality + nearBonus : quality,
      offset: short.length > 0 && near.length > nearSpan ? shortestSpan(positions.slice(0, long.length)).start : near.start,
    };
  };
}
