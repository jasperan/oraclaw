import { describe, expect, test } from "vitest";
import {
  buildTranscriptEvents,
  chunkEvents,
  extractMessageText,
  MAX_MIRRORED_TEXT_CHARS,
} from "./transcript-mirror.js";

const messages = [
  { role: "user", content: "I prefer dark mode", timestamp: 1 },
  {
    role: "assistant",
    content: [
      { type: "text", text: "Noted." },
      { type: "toolCall", id: "t1" },
    ],
    timestamp: 2,
  },
  { role: "toolResult", toolCallId: "t1", toolName: "memory_store", content: [], timestamp: 3 },
  "not a message",
  { content: "no role" },
];

describe("transcript mirror", () => {
  test("projects role-bearing messages into message events", () => {
    const events = buildTranscriptEvents("agent:main:main", messages, { sessionId: "s1" });
    expect(events.map((e) => e.event_data.role)).toEqual(["user", "assistant", "toolResult"]);
    expect(events[1]?.event_data).toMatchObject({
      text: "Noted.",
      blockTypes: ["text", "toolCall"],
      sessionId: "s1",
    });
    expect(events[2]?.event_data).toMatchObject({ toolCallId: "t1", toolName: "memory_store" });
  });

  test("uses stable, conversation-scoped fingerprints as event ids", () => {
    const first = buildTranscriptEvents("conv-a", messages).map((e) => e.event_id);
    const again = buildTranscriptEvents("conv-a", messages.slice(1)).map((e) => e.event_id);
    const other = buildTranscriptEvents("conv-b", messages).map((e) => e.event_id);
    expect(again).toEqual(first.slice(1));
    expect(other.some((id) => first.includes(id))).toBe(false);
  });

  test("bounds mirrored text", () => {
    const [event] = buildTranscriptEvents("c", [
      { role: "user", content: "x".repeat(MAX_MIRRORED_TEXT_CHARS + 10) },
    ]);
    expect(String(event?.event_data.text).length).toBe(MAX_MIRRORED_TEXT_CHARS);
    expect(event?.event_data.truncated).toBe(true);
  });

  test("extracts text and chunks batches", () => {
    expect(extractMessageText([{ type: "image" }, { type: "text", text: "a" }])).toBe("a");
    expect(chunkEvents([1, 2, 3, 4, 5], 2)).toEqual([[1, 2], [3, 4], [5]]);
  });
});
