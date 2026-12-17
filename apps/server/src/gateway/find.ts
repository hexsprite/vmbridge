import { isAttachmentOnlyPrompt } from "./search.ts";
import { str, type Projection, type Wire } from "./types.ts";

/**
 * Find in a thread (`orchestration.searchThread` and `searchThreadStream`) over the copy VM Bridge saved of a thread
 * whose VM is not connected. It follows T3's ThreadFind (t3code apps/server/src/orchestration-v2/ThreadFind.ts), which
 * counts hits in messages and plans as the timeline renders them. VM Bridge reads the Markdown without rendering it:
 * marks, link targets and code fences are left out, and each line is searched on its own, so a phrase wrapped across
 * two lines of one paragraph, or a file link shown as its name, can count differently.
 */

/** An entry find counts hits in: a message, by its message ID, or a plan, by its item ID. */
interface FindDocument {
  entryId: string;
  runId: string | null;
  segments: string[];
}

/** The fields of T3's `OrchestrationV2SearchThreadInput` find reads. */
interface FindInput {
  query: string;
  index?: number;
  offset?: number;
  start?: { entryId: string; occurrence: number; near?: { before: string; after: string } };
}

/** T3's `OrchestrationV2SearchThreadResult`. */
export interface FindResult {
  snapshotSequence: number;
  totalMatches: number;
  activeIndex: number;
  match: { entryId: string; runId: string | null; occurrence: number } | null;
  navigation: { entryId: string; runId: string | null; startIndex: number; count: number }[];
}

// T3 keeps one thread's rendered entries between searches, below these sizes.
const keptEntries = 8_192;
const keptChars = 2_097_152;

export class SavedThreadFind {
  /** The last thread searched, so typing and stepping through hits do not read its saved copy again. */
  private current: { key: string; documents: FindDocument[] } | undefined;

  /** Null when there is no saved copy. `key` changes whenever the saved copy may have. */
  find(key: string, load: () => Projection | null, payload: Wire, snapshotSequence: number): FindResult | null {
    let documents = this.current?.key === key ? this.current.documents : undefined;
    if (!documents) {
      const projection = load();
      if (!projection) return null;
      documents = findDocuments(projection);
      const chars = documents.reduce((sum, document) => sum + document.segments.reduce((total, text) => total + text.length, 0), 0);
      this.current = documents.length <= keptEntries && chars <= keptChars ? { key, documents } : undefined;
    }
    return findIn(documents, findInput(payload), snapshotSequence);
  }
}

/** The client's input, checked: it crosses the network. Limits are T3's schema's. */
function findInput(payload: Wire): FindInput {
  const count = (value: unknown, min: number) => (typeof value === "number" && Number.isInteger(value) && value >= min ? value : undefined);
  const start = (payload.start ?? {}) as Wire;
  const near = (start.near ?? {}) as Wire;
  const entryId = str(start.entryId)?.trim();
  const occurrence = count(start.occurrence, 0);
  const before = str(near.before);
  const after = str(near.after);
  return {
    query: (str(payload.query) ?? "").trim().slice(0, 200),
    index: count(payload.index, 0),
    offset: count(payload.offset, Number.MIN_SAFE_INTEGER),
    start:
      entryId && occurrence !== undefined
        ? { entryId, occurrence, ...(before !== undefined && after !== undefined ? { near: { before: before.slice(-256), after: after.slice(0, 256) } } : {}) }
        : undefined,
  };
}

/** The entries of a saved thread find searches, in timeline order, as T3's ThreadFind picks them. */
export function findDocuments(projection: Projection): FindDocument[] {
  const rows = (projection.visibleTurnItems ?? []).map((row) => (row.item ?? {}) as Wire);
  // Answers rendered inside question cards are not matches of their own.
  const foldedAnswers = new Map<string, unknown>();
  for (const item of rows) {
    const requestId = str((item.questionAnswer as Wire | undefined)?.requestId);
    if (item.type === "user_input_request" && requestId) foldedAnswers.set(`async-answer:${requestId}`, item.runId);
  }
  return rows.flatMap((item): FindDocument[] => {
    const runId = str(item.runId) ?? null;
    const text = str(item.text) ?? "";
    if (item.type === "proposed_plan") {
      const id = str(item.id);
      return id ? [{ entryId: id, runId, segments: planSegments(str(item.markdown) ?? "") }] : [];
    }
    const messageId = str(item.messageId);
    if (!messageId) return [];
    if (item.type === "user_message") {
      if (foldedAnswers.has(messageId) && foldedAnswers.get(messageId) === item.runId) return [];
      return [{ entryId: messageId, runId, segments: isAttachmentOnlyPrompt(text) ? [] : readableSegments(text) }];
    }
    if (item.type === "assistant_message") {
      const shown = item.streaming !== true && !text.trim() ? "(empty response)" : text;
      return [{ entryId: messageId, runId, segments: readableSegments(shown) }];
    }
    return [];
  });
}

// Inline links and images: `[label](href "title")`.
const markdownLink = /(!?)\[([^\]\n]*)\]\((?:<[^>\n]*>|[^()\s]*(?:\([^()\s]*\)[^()\s]*)*)(?:\s+"[^"\n]*")?\)/g;

/** A line of Markdown as it reads: a link as its label, an image as nothing, without code, bold and italic marks. */
function inlineText(line: string) {
  return line
    .replace(markdownLink, (_, image: string, label: string) => (image ? "" : label))
    .replace(/<((?:https?|mailto):[^>\s]+)>/g, "$1")
    .replace(/(`+)(.+?)\1/g, "$2")
    .replace(/(\*\*|__)(?=\S)(.+?)(?<=\S)\1/g, "$2")
    .replace(/(?<![\p{L}\p{N}*])\*(?=\S)(.+?)(?<=\S)\*/gu, "$1")
    .replace(/(?<![\p{L}\p{N}_])_(?=\S)(.+?)(?<=\S)_(?![\p{L}\p{N}])/gu, "$1")
    .replace(/~~(.+?)~~/g, "$1")
    .replace(/\\([!-/:-@[-`{-~])/g, "$1");
}

const fence = /^ {0,3}(`{3,}|~{3,})/;

/** Markdown as the timeline shows it, a line or a table cell per segment. Code shows as written. */
function readableSegments(markdown: string): string[] {
  const segments: string[] = [];
  let open = "";
  for (const line of markdown.split(/\r\n?|\n/)) {
    const marker = fence.exec(line)?.[1];
    if (open) {
      if (marker && marker[0] === open[0] && marker.length >= open.length) open = "";
      else if (line.trim()) segments.push(line);
      continue;
    }
    if (marker) {
      open = marker;
      continue;
    }
    // Rules and table separators show no text.
    if (/^ {0,3}([-*_])(?:[ \t]*\1){2,}[ \t]*$/.test(line) || /^[ \t]*\|?(?:[ \t]*:?-+:?[ \t]*\|)+[ \t]*(?::?-+:?[ \t]*)?$/.test(line)) continue;
    const text = line
      .replace(/^ {0,3}#{1,6}(?:[ \t]+|$)/, "")
      .replace(/[ \t]+#+[ \t]*$/, "")
      .replace(/^(?:[ \t]*>)+[ \t]?/, "")
      .replace(/^[ \t]*(?:[-*+]|\d{1,9}[.)])[ \t]+(?:\[[ xX]\][ \t]+)?/, "");
    const cells = /^[ \t]*\|.*\|[ \t]*$/.test(text) ? text.trim().slice(1, -1).split(/(?<!\\)\|/) : [text];
    for (const cell of cells) {
      const shown = inlineText(cell).trim();
      if (shown) segments.push(shown);
    }
  }
  return segments;
}

/** A plan's title, or "Proposed plan", then its body without the title and a "Summary" heading, as T3 shows it. */
function planSegments(markdown: string): string[] {
  const lines = markdown.replace(/^﻿/, "").split(/\r\n?|\n/);
  const heading = /^ {0,3}#{1,6}[ \t]+(.*?)(?:[ \t]+#+)?[ \t]*$/;
  const at = lines.findIndex((line) => heading.test(line));
  if (at === -1) return ["Proposed plan", ...readableSegments(markdown)];
  const title = inlineText(heading.exec(lines[at]!)?.[1] ?? "").trim();
  let rest = at + 1;
  while (lines[rest]?.trim() === "") rest++;
  if (heading.exec(lines[rest] ?? "")?.[1]?.trim().toLowerCase() === "summary") rest++;
  return [title || "Proposed plan", ...readableSegments([...lines.slice(0, at), ...lines.slice(rest)].join("\n"))];
}

// Counting, as T3's packages/shared/src/threadSearch.ts. A straight quote finds a curly one.
const foldCharacters = (text: string) => text.replace(/ς/g, "σ").replace(/[‘’]/g, "'").replace(/[“”]/g, '"');

function foldCase(text: string) {
  const lowered = foldCharacters(text.toLowerCase());
  if (lowered.length === text.length) return lowered;
  let folded = "";
  for (const character of text) {
    // Lowercasing İ adds a combining dot. Dropping it keeps offsets.
    const lower = foldCharacters(character.toLowerCase()).replace("i̇", "i");
    folded += lower.length === character.length ? lower : character;
  }
  return folded;
}

const escapeRegExp = (text: string) => text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

/** Where `query` occurs in `text`, ignoring case; whitespace in it matches any run of whitespace. */
function occurrences(text: string, query: string, lengths?: number[]): number[] {
  const offsets: number[] = [];
  if (!text || !query) return offsets;
  const haystack = foldCase(text);
  const needle = foldCase(query);
  const words = needle.split(/\s+/);
  if (words.length > 1) {
    for (const match of haystack.matchAll(new RegExp(words.map(escapeRegExp).join("\\s+"), "g"))) {
      offsets.push(match.index);
      lengths?.push(match[0].length);
    }
    return offsets;
  }
  for (let at = haystack.indexOf(needle); at !== -1; at = haystack.indexOf(needle, at + needle.length)) {
    offsets.push(at);
    lengths?.push(needle.length);
  }
  return offsets;
}

const wordCharacter = /[\p{L}\p{N}]/u;

/** How many letters and digits `a` and `b` share walking from `aAt` and `bAt`, skipping the rest. */
function sharedRun(a: string, aAt: number, b: string, bAt: number, step: 1 | -1) {
  let shared = 0;
  for (;;) {
    while (a[aAt] !== undefined && !wordCharacter.test(a[aAt]!)) aAt += step;
    while (b[bAt] !== undefined && !wordCharacter.test(b[bAt]!)) bAt += step;
    if (a[aAt] === undefined || a[aAt] !== b[bAt]) return shared;
    shared++;
    aAt += step;
    bAt += step;
  }
}

/** The hit of an entry a search snippet shows: the one sharing the most letters and digits on both sides. */
function startOccurrence(segments: readonly string[], query: string, near: { before: string; after: string }) {
  const whole = segments.join("\n");
  let best = { occurrence: 0, shared: 0 };
  let occurrence = 0;
  let base = 0;
  for (const text of segments) {
    const lengths: number[] = [];
    for (const [index, offset] of occurrences(text, query, lengths).entries()) {
      const at = base + offset;
      const shared = sharedRun(near.before, near.before.length - 1, whole, at - 1, -1) + sharedRun(near.after, 0, whole, at + lengths[index]!, 1);
      if (shared > best.shared) best = { occurrence, shared };
      occurrence++;
    }
    base += text.length + 1;
  }
  return best.occurrence;
}

/** T3's selection: an index, else the start entry's hit moved by `offset`, wrapping around. */
function findIn(all: readonly FindDocument[], input: FindInput, snapshotSequence: number): FindResult {
  const documents = all.map((document) => ({
    ...document,
    count: document.segments.reduce((sum, text) => sum + occurrences(text, input.query).length, 0),
  }));
  const { start } = input;
  const startDocument = start ? documents.find((document) => document.entryId === start.entryId) : undefined;
  const from = start?.near && startDocument ? { ...start, occurrence: startOccurrence(startDocument.segments, input.query, start.near) } : start;
  const totalMatches = documents.reduce((sum, document) => sum + document.count, 0);
  let requested = input.index ?? 0;
  if (input.index === undefined && from) {
    const startIndex = documents.findIndex((document) => document.entryId === from.entryId);
    if (startIndex >= 0) {
      requested =
        documents.slice(0, startIndex).reduce((sum, document) => sum + document.count, 0) + Math.min(from.occurrence, documents[startIndex]!.count);
      if (requested >= totalMatches) requested = 0;
    }
  }
  const activeIndex =
    input.index === undefined && totalMatches > 0
      ? (((requested + (input.offset ?? 0)) % totalMatches) + totalMatches) % totalMatches
      : Math.min(requested, Math.max(0, totalMatches - 1));
  let selected: { entryId: string; runId: string | null; occurrence: number } | null = null;
  let remaining = activeIndex;
  for (const document of documents) {
    if (remaining < document.count) {
      selected = { entryId: document.entryId, runId: document.runId, occurrence: remaining };
      break;
    }
    remaining -= document.count;
  }
  let startIndex = 0;
  const entries = documents.flatMap(({ entryId, runId, count }) => {
    const entry = { entryId, runId, count, startIndex };
    startIndex += count;
    return count > 0 ? [entry] : [];
  });
  // Up to 17 entries around the selected one, as T3's schema allows.
  const at = entries.findIndex((entry) => entry.entryId === selected?.entryId);
  const navigation = entries.length <= 17 ? entries : Array.from({ length: 17 }, (_, i) => entries[(at + i - 8 + entries.length) % entries.length]!);
  return { snapshotSequence, totalMatches, activeIndex, navigation, match: selected };
}
