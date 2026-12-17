import { createHash } from "node:crypto";
import type { Sql } from "../sql.ts";
import type { Backend } from "../vm/backend.ts";
import { str, type Wire } from "./types.ts";

/** T3's limits for images a message sends (`PROVIDER_SEND_TURN_MAX_*`). */
const maxImages = 100;
const maxImageBytes = 10 * 1024 * 1024;
const maxTotalBytes = 80 * 1024 * 1024;
const maxDataUrlChars = 14_000_000;
/** As long as uploads wait for their message (see `Attachments`). */
const keepMs = 24 * 60 * 60_000;
/** Durable Object SQL takes at most 2 MB in one value. */
const chunkBytes = 1024 * 1024;

/** A stored attachment's ID as T3 makes it: its thread's segment, then a UUID. */
export const storedId = /^[a-z0-9_]+(?:-[a-z0-9_]+)*-[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

/** T3's `toSafeThreadAttachmentSegment`. */
function threadSegment(threadId: string) {
  const segment = threadId
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9_-]+/g, "-")
    .replace(/-+/g, "-")
    .replace(/^[-_]+|[-_]+$/g, "")
    .slice(0, 80)
    .replace(/[-_]+$/g, "");
  return segment === "pending" ? "_pending" : segment;
}

/**
 * T3's `createDeterministicAttachmentId` with `chatAttachmentStableKey`: the same image at the same place in the same
 * message always gets the same ID, so the thread's VM gives the image VM Bridge held the ID VM Bridge answered with.
 */
export function chatAttachmentId(threadId: string, messageId: string, index: number, bytes: Uint8Array) {
  const segment = threadSegment(threadId);
  if (!segment) return null;
  const digest = createHash("sha256").update(bytes).digest("hex");
  const hash = createHash("sha256").update(JSON.stringify([threadId, `${messageId}:${index}:${digest}`])).digest("hex");
  return `${segment}-${hash.slice(0, 8)}-${hash.slice(8, 12)}-${hash.slice(12, 16)}-${hash.slice(16, 20)}-${hash.slice(20, 32)}`;
}

/** T3's `parseBase64DataUrl`: the declared type and the base64 payload, whitespace removed. Null when malformed. */
function parseDataUrl(dataUrl: string) {
  const trimmed = dataUrl.trim();
  const comma = trimmed.indexOf(",");
  if (trimmed.slice(0, 5).toLowerCase() !== "data:" || comma === -1) return null;
  const header = trimmed
    .slice(5, comma)
    .split(";")
    .map((part) => part.trim())
    .filter(Boolean);
  if (header.length < 2 || header.at(-1)!.toLowerCase() !== "base64") return null;
  const payload = trimmed.slice(comma + 1);
  if (/[^A-Za-z0-9+/=\t\n\f\r ]/.test(payload)) return null;
  const base64 = payload.replace(/[\t\n\f\r ]+/g, "");
  // Node stops decoding at the first `=`, so padding is only allowed at the end.
  if (!base64 || base64.length % 4 !== 0 || /=[^=]|={3}/.test(base64)) return null;
  return { mimeType: header[0]!.toLowerCase(), base64 };
}

const trimmed = (value: unknown, max: number) => {
  const text = str(value)?.trim();
  return text && text.length <= max ? text : undefined;
};

interface Held {
  id: string;
  batchId: string;
  position: number;
  threadId: string;
  messageId: string;
  name: string;
  mimeType: string;
  sizeBytes: number;
  vmId: string | null;
  vmAttachmentId: string | null;
}

const columns =
  "id, batch_id AS batchId, position, thread_id AS threadId, message_id AS messageId, name, mime_type AS mimeType, size_bytes AS sizeBytes, vm_id AS vmId, vm_attachment_id AS vmAttachmentId";

/**
 * Images a T3 client sends inline (`assets.persistChatAttachments`) for a thread whose VM is not connected, such as a
 * new thread before its launch picks a VM. VM Bridge stores them as T3 would, under the IDs T3 would give them, and
 * makes the same request on the VM the message goes to, which stores them under the same IDs. The bytes are dropped
 * once that VM has them.
 *
 * Each request's images are kept together: T3 numbers an image by its place in the request, so they are sent on whole.
 */
export class ChatAttachments {
  constructor(private readonly db: Sql) {}

  /** Checks and stores a request's images as T3 does, answering with T3's messages. */
  hold(input: Wire) {
    const threadId = str(input.threadId)?.trim();
    const messageId = str(input.messageId)?.trim();
    const list = input.attachments;
    if (!threadId || !messageId || !Array.isArray(list)) throw new Error("This message's images cannot be attached.");
    if (list.length > maxImages) throw new Error(`You can attach up to ${maxImages} files per message or question response.`);
    const images = list.map((item: Wire, index) => {
      const name = trimmed(item?.name, 255);
      const mimeType = trimmed(item?.mimeType, 100);
      const dataUrl = trimmed(item?.dataUrl, maxDataUrlChars);
      const size = item?.sizeBytes;
      const valid = item?.type === "image" && name && mimeType && /^image\//i.test(mimeType) && dataUrl;
      if (!valid || typeof size !== "number" || !Number.isInteger(size) || size < 0 || size > maxImageBytes) {
        throw new Error(`Attachment ${name ?? index + 1} is not a valid image.`);
      }
      const parsed = parseDataUrl(dataUrl);
      if (!parsed || parsed.mimeType !== mimeType.toLowerCase()) throw new Error(`Attachment ${name} has an invalid image payload.`);
      const bytes = new Uint8Array(Buffer.from(parsed.base64, "base64"));
      if (bytes.byteLength !== size) throw new Error(`Attachment ${name} size does not match its payload.`);
      const id = chatAttachmentId(threadId, messageId, index, bytes);
      if (!id) throw new Error("Could not allocate an attachment identifier.");
      return { type: "image" as const, id, name, mimeType, sizeBytes: size, bytes };
    });
    if (images.reduce((total, image) => total + image.sizeBytes, 0) > maxTotalBytes) {
      throw new Error("Images can total up to 80 MiB per message or question response. Use smaller images or send fewer at once.");
    }
    const now = Date.now();
    const batchId = crypto.randomUUID();
    this.db.transaction(() => {
      this.sweep(now);
      for (const [position, image] of images.entries()) {
        // The same image sent again for the same message: kept once, with the request that sent it last.
        this.db.run("DELETE FROM chat_attachments WHERE id = ?", image.id);
        this.db.run(
          "INSERT INTO chat_attachments (id, batch_id, position, thread_id, message_id, name, mime_type, size_bytes, expires_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)",
          image.id, batchId, position, threadId, messageId, image.name, image.mimeType, image.sizeBytes, now + keepMs,
        );
        for (let offset = 0, seq = 0; offset < image.bytes.byteLength; offset += chunkBytes, seq++) {
          this.db.run("INSERT INTO chat_attachment_chunks (attachment_id, seq, data) VALUES (?, ?, ?)", image.id, seq, image.bytes.slice(offset, offset + chunkBytes));
        }
      }
    });
    return images.map(({ bytes: _, ...attachment }) => attachment);
  }

  sweep(now = Date.now()) {
    this.db.run("DELETE FROM chat_attachments WHERE expires_at <= ?", now);
  }

  /** An image still held here, not yet on a VM. */
  held(attachmentId: string) {
    return this.db.one<Held>(`SELECT ${columns} FROM chat_attachments WHERE id = ? AND vm_id IS NULL AND expires_at > ?`, attachmentId, Date.now());
  }

  /** A held image's bytes. */
  file(attachmentId: string) {
    const upload = this.held(attachmentId);
    if (!upload) return undefined;
    // Durable Object SQL gives an ArrayBuffer for a BLOB, bun:sqlite a Uint8Array.
    const chunks = this.db.all<{ data: Uint8Array<ArrayBuffer> | ArrayBuffer }>("SELECT data FROM chat_attachment_chunks WHERE attachment_id = ? ORDER BY seq", attachmentId);
    return { upload, body: new Blob(chunks.map((chunk) => chunk.data), { type: upload.mimeType }) };
  }

  /**
   * Gives the VM the images among `ids` that were held for `threadId`, and answers with the ID the VM has each under.
   * An image held for another thread is left alone, for the VM to refuse as any attachment it does not have.
   */
  async handOver(threadId: string, ids: Iterable<string>, vmId: string, backend: Backend, signal?: AbortSignal) {
    const given = new Map<string, string>();
    const batches = new Set<string>();
    for (const id of ids) {
      const image = this.db.one<Held>(`SELECT ${columns} FROM chat_attachments WHERE id = ? AND thread_id = ? AND expires_at > ?`, id, threadId, Date.now());
      if (!image) continue;
      if (image.vmId === null) batches.add(image.batchId);
      else if (image.vmId === vmId && image.vmAttachmentId) given.set(id, image.vmAttachmentId);
      else throw new Error(`Attachment '${image.name}' went to another VM. Attach it again.`);
    }
    for (const batchId of batches) {
      signal?.throwIfAborted();
      for (const [id, vmAttachmentId] of await this.send(batchId, vmId, backend, signal)) given.set(id, vmAttachmentId);
    }
    return given;
  }

  private async send(batchId: string, vmId: string, backend: Backend, signal?: AbortSignal) {
    const images = this.db.all<Held>(`SELECT ${columns} FROM chat_attachments WHERE batch_id = ? ORDER BY position`, batchId);
    // Another message with them, such as a retry, got there first.
    if (images.every((image) => image.vmId === vmId && image.vmAttachmentId)) return images.map((image) => [image.id, image.vmAttachmentId!] as const);
    // An image the client sent again in a later request moved there, leaving a gap that would renumber the rest.
    if (images.some((image, index) => image.position !== index || image.vmId !== null)) {
      throw new Error("This message's images changed since they were attached. Attach them again.");
    }
    const attachments = images.map((image) => {
      const chunks = this.db.all<{ data: Uint8Array | ArrayBuffer }>("SELECT data FROM chat_attachment_chunks WHERE attachment_id = ? ORDER BY seq", image.id);
      const bytes = Buffer.concat(chunks.map((chunk) => new Uint8Array(chunk.data)));
      if (bytes.byteLength !== image.sizeBytes) throw new Error(`Attachment '${image.name}' expired. Attach it again.`);
      const { name, mimeType, sizeBytes } = image;
      return { type: "image", name, mimeType, sizeBytes, dataUrl: `data:${mimeType};base64,${bytes.toString("base64")}` };
    });
    const { threadId, messageId } = images[0]!;
    // As long as the upload of a held file may take.
    const answer = await backend.call<Wire>("assets.persistChatAttachments", { threadId, messageId, attachments }, 5 * 60_000, signal);
    const stored = Array.isArray(answer?.attachments) ? (answer.attachments as Wire[]) : [];
    const vmIds = images.map((_, index) => str(stored[index]?.id));
    if (vmIds.some((id) => !id)) throw new Error(`The T3 server on VM ${vmId} did not store this message's images.`);
    signal?.throwIfAborted();
    this.db.transaction(() => {
      for (const [index, image] of images.entries()) {
        this.db.run("UPDATE chat_attachments SET vm_id = ?, vm_attachment_id = ? WHERE id = ?", vmId, vmIds[index]!, image.id);
        this.db.run("DELETE FROM chat_attachment_chunks WHERE attachment_id = ?", image.id);
      }
    });
    return images.map((image, index) => [image.id, vmIds[index]!] as const);
  }
}
