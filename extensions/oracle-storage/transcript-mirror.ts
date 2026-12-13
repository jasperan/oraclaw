import { createHash } from "node:crypto";
import type { TranscriptBatchEvent } from "./client.js";

export const MAX_MIRRORED_TEXT_CHARS = 65_536;
export const MAX_EVENTS_PER_BATCH = 500;

type MessageRecord = Record<string, unknown>;

function asRecord(value: unknown): MessageRecord | undefined {
  return value && typeof value === "object" && !Array.isArray(value)
    ? (value as MessageRecord)
    : undefined;
}

export function extractMessageText(content: unknown): string {
  if (typeof content === "string") {
    return content;
  }
  if (!Array.isArray(content)) {
    return "";
  }
  const parts: string[] = [];
  for (const block of content) {
    const record = asRecord(block);
    if (record?.type === "text" && typeof record.text === "string") {
      parts.push(record.text);
    }
  }
  return parts.join("\n");
}

function blockTypes(content: unknown): string[] {
  if (!Array.isArray(content)) {
    return typeof content === "string" ? ["text"] : [];
  }
  const types = new Set<string>();
  for (const block of content) {
    const type = asRecord(block)?.type;
    if (typeof type === "string") {
      types.add(type);
    }
  }
  return [...types];
}

/**
 * Projects agent messages into idempotent ORACLAW_TRANSCRIPTS events. Event ids are content
 * fingerprints scoped to the conversation, so resending retained history after compaction or a
 * restart is skipped by the sidecar instead of duplicating rows.
 */
export function buildTranscriptEvents(
  conversationId: string,
  messages: readonly unknown[],
  extra: { sessionId?: string; runId?: string } = {},
): TranscriptBatchEvent[] {
  const events: TranscriptBatchEvent[] = [];
  for (const message of messages) {
    const record = asRecord(message);
    const role = typeof record?.role === "string" ? record.role : undefined;
    if (!record || !role) {
      continue;
    }
    const fullText = extractMessageText(record.content);
    const text =
      fullText.length > MAX_MIRRORED_TEXT_CHARS
        ? fullText.slice(0, MAX_MIRRORED_TEXT_CHARS)
        : fullText;
    const timestamp =
      typeof record.timestamp === "number" || typeof record.timestamp === "string"
        ? record.timestamp
        : undefined;
    const toolCallId = typeof record.toolCallId === "string" ? record.toolCallId : undefined;
    const toolName = typeof record.toolName === "string" ? record.toolName : undefined;
    const eventId = createHash("sha256")
      .update(
        JSON.stringify([conversationId, role, timestamp ?? null, toolCallId ?? null, fullText]),
      )
      .digest("hex");
    events.push({
      event_id: `msg-${eventId}`,
      event_type: "message",
      event_data: {
        role,
        text,
        ...(fullText.length > text.length ? { truncated: true } : {}),
        ...(timestamp !== undefined ? { timestamp } : {}),
        ...(toolCallId ? { toolCallId } : {}),
        ...(toolName ? { toolName } : {}),
        blockTypes: blockTypes(record.content),
        ...(extra.sessionId ? { sessionId: extra.sessionId } : {}),
        ...(extra.runId ? { runId: extra.runId } : {}),
      },
    });
  }
  return events;
}

export function chunkEvents<T>(events: readonly T[], size = MAX_EVENTS_PER_BATCH): T[][] {
  const chunks: T[][] = [];
  for (let i = 0; i < events.length; i += size) {
    chunks.push(events.slice(i, i + size));
  }
  return chunks;
}
