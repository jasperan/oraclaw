import { randomBytes, randomUUID } from "node:crypto";
import { isLiveTestEnabled } from "openclaw/plugin-sdk/test-live";
import { describe, expect, it } from "vitest";
import { OraclawClient } from "./client.js";
import { createOracleStorageProvider } from "./storage-provider.js";
import { buildTranscriptEvents } from "./transcript-mirror.js";

const serviceUrl = process.env.OPENCLAW_LIVE_ORACLAW_URL?.trim() ?? "";
const serviceToken = process.env.OPENCLAW_LIVE_ORACLAW_TOKEN?.trim() || undefined;
const describeLive = isLiveTestEnabled() && serviceUrl ? describe : describe.skip;

async function* chunks(value: Uint8Array, size: number): AsyncIterable<Uint8Array> {
  for (let i = 0; i < value.length; i += size) {
    yield value.subarray(i, i + size);
  }
}

async function readAll(body: AsyncIterable<Uint8Array>): Promise<Buffer> {
  const parts: Buffer[] = [];
  for await (const part of body) {
    parts.push(Buffer.from(part));
  }
  return Buffer.concat(parts);
}

describeLive("OracLaw sidecar on Oracle AI Database (live)", () => {
  const client = new OraclawClient(serviceUrl, serviceToken);

  it("round-trips multi-megabyte BLOB objects without overwriting keys", async () => {
    const container = `live-${randomUUID().slice(0, 8)}`;
    const backend = await createOracleStorageProvider(() => client).open({
      locationName: container,
      settings: {},
      resolveSecret: async () => "",
    });
    const payload = randomBytes(3 * 1024 * 1024 + 17);
    const key = "backups/live-host/archive.tar.gz";

    expect(
      await backend.putObject(key, chunks(payload, 256 * 1024), { sizeBytes: payload.length }),
    ).toEqual({ sizeBytes: payload.length });
    await expect(backend.putObject(key, chunks(payload, 1024), {})).rejects.toThrow(
      /already exists/,
    );
    await expect(
      backend.putObject("backups/live-host/short.bin", chunks(payload.subarray(0, 10), 4), {
        sizeBytes: 11,
      }),
    ).rejects.toThrow();
    expect(await backend.statObject("backups/live-host/short.bin")).toBeUndefined();

    const body = await backend.getObject(key);
    expect(Buffer.compare(await readAll(body!), payload)).toBe(0);
    expect((await backend.statObject(key))?.sizeBytes).toBe(payload.length);

    await backend.putObject("backups/live_host/other", chunks(Buffer.from("x"), 1), {});
    await backend.putObject("backups/liveXhost/other", chunks(Buffer.from("y"), 1), {});
    const listKeys = async (prefix: string) => {
      const keys: string[] = [];
      for await (const info of backend.listObjects(prefix)) {
        keys.push(info.key);
      }
      return keys;
    };
    expect(await listKeys("backups/live-host/")).toEqual([key]);
    expect(await listKeys("backups/live_host/")).toEqual(["backups/live_host/other"]);

    for (const k of [key, "backups/live_host/other", "backups/liveXhost/other"]) {
      await backend.deleteObject(k);
    }
    expect(await backend.getObject(key)).toBeUndefined();
  });

  it("mirrors transcripts idempotently into ORACLAW_TRANSCRIPTS", async () => {
    const conversation = `agent:live:${randomUUID()}`;
    const messages = [
      { role: "user", content: "hello oracle", timestamp: 1 },
      { role: "assistant", content: [{ type: "text", text: "hi" }], timestamp: 2 },
    ];
    const first = await client.appendTranscriptBatch(
      conversation,
      "live",
      buildTranscriptEvents(conversation, messages),
    );
    const second = await client.appendTranscriptBatch(
      conversation,
      "live",
      buildTranscriptEvents(conversation, [
        ...messages,
        { role: "user", content: "again", timestamp: 3 },
      ]),
    );
    expect(first).toMatchObject({ appended: 2, duplicates: 0 });
    expect(second).toMatchObject({ appended: 1, duplicates: 2 });
    const events = await client.getTranscript(conversation);
    expect(events.map((e) => (e.event_data as { role: string }).role)).toEqual([
      "user",
      "assistant",
      "user",
    ]);
    await client.deleteTranscript(conversation);
  });

  it("stores and recalls agent-scoped memories with in-database embeddings", async () => {
    const agent = `live-${randomUUID().slice(0, 8)}`;
    const text = "The user prefers Oracle AI Database for agent memory";
    const { id } = await client.remember({ text, category: "preference", agent_id: agent });
    const recalled = await client.recall({ query: text, agent_id: agent, min_score: 0.5 });
    expect(recalled[0]?.id).toBe(id);
    expect(
      await client.recall({ query: text, agent_id: `${agent}-other`, min_score: 0.5 }),
    ).toEqual([]);
    await client.forget(id);
  });
});
