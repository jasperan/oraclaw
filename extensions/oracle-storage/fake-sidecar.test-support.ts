import http from "node:http";
import type { AddressInfo } from "node:net";

type Memory = { memory_id: string; agent_id: string; text: string; category: string };
type TranscriptRow = { id: string; session_id: string; agent_id: string; event_type: string };

export type FakeSidecar = {
  baseUrl: string;
  objects: Map<string, Buffer>;
  memories: Memory[];
  transcripts: TranscriptRow[];
  requests: Array<{ method: string; path: string; auth?: string }>;
  truncateNextDownload: boolean;
  close: () => Promise<void>;
};

async function readBody(req: http.IncomingMessage): Promise<Buffer> {
  const chunks: Buffer[] = [];
  for await (const chunk of req) {
    chunks.push(chunk as Buffer);
  }
  return Buffer.concat(chunks);
}

function json(res: http.ServerResponse, status: number, body: unknown) {
  res.writeHead(status, { "content-type": "application/json" });
  res.end(JSON.stringify(body));
}

export async function startFakeSidecar(): Promise<FakeSidecar> {
  const state: Omit<FakeSidecar, "baseUrl" | "close"> = {
    objects: new Map(),
    memories: [],
    transcripts: [],
    requests: [],
    truncateNextDownload: false,
  };
  let nextId = 1;
  const handle = async (req: http.IncomingMessage, res: http.ServerResponse) => {
    const url = new URL(req.url ?? "/", "http://localhost");
    const path = url.pathname;
    state.requests.push({ method: req.method ?? "", path, auth: req.headers.authorization });

    const storage = /^\/api\/storage\/([^/]+)\/(probe|objects|stat|object)$/.exec(path);
    if (storage) {
      const [, container, op] = storage;
      const key = url.searchParams.get("key") ?? "";
      const id = `${container}\u0000${key}`;
      if (op === "probe") {
        return json(res, 200, { object_count: state.objects.size, used_bytes: 0 });
      }
      if (op === "objects") {
        const prefix = url.searchParams.get("prefix") ?? "";
        const objects = [...state.objects.entries()]
          .filter(([k]) => k.startsWith(`${container}\u0000${prefix}`))
          .map(([k, v]) => ({ key: k.split("\u0000")[1], size_bytes: v.length, modified_at: 1 }))
          .toSorted((a, b) => (a.key ?? "").localeCompare(b.key ?? ""));
        return json(res, 200, { objects, count: objects.length });
      }
      const existing = state.objects.get(id);
      if (op === "stat") {
        return existing
          ? json(res, 200, { key, size_bytes: existing.length, modified_at: 1_700_000_000_000 })
          : json(res, 404, { detail: "Storage object not found" });
      }
      if (req.method === "PUT") {
        const body = await readBody(req);
        if (existing) {
          return json(res, 409, { detail: "Storage object already exists" });
        }
        const declared = req.headers["x-oraclaw-size"];
        if (typeof declared === "string" && Number(declared) !== body.length) {
          return json(res, 400, { detail: "size mismatch" });
        }
        state.objects.set(id, body);
        return json(res, 201, { container, key, size_bytes: body.length });
      }
      if (req.method === "DELETE") {
        state.objects.delete(id);
        return json(res, 200, { deleted: existing ? 1 : 0 });
      }
      if (!existing) {
        return json(res, 404, { detail: "Storage object not found" });
      }
      res.writeHead(200, {
        "content-type": "application/octet-stream",
        "x-oraclaw-size": String(existing.length),
      });
      if (state.truncateNextDownload) {
        state.truncateNextDownload = false;
        res.end(existing.subarray(0, Math.max(0, existing.length - 1)));
        return;
      }
      res.end(existing);
      return;
    }

    if (path === "/api/memory/remember" && req.method === "POST") {
      const body = JSON.parse((await readBody(req)).toString()) as Record<string, string>;
      const memory_id = `mem-${nextId++}`;
      state.memories.push({
        memory_id,
        agent_id: body.agent_id ?? "default",
        text: body.text ?? "",
        category: body.category ?? "other",
      });
      return json(res, 200, { memory_id, stored: true });
    }
    if (path === "/api/memory/recall" && req.method === "POST") {
      const body = JSON.parse((await readBody(req)).toString()) as Record<string, string>;
      const agent = body.agent_id ?? "default";
      const results = state.memories
        .filter((m) => m.agent_id === agent && m.text === body.query)
        .map((m) => Object.assign({}, m, { importance: 0.7, score: 1 }));
      return json(res, 200, { results, count: results.length });
    }
    if (path === "/api/transcripts/batch" && req.method === "POST") {
      const body = JSON.parse((await readBody(req)).toString()) as {
        session_id: string;
        agent_id: string;
        events: Array<{ event_id?: string; event_type: string }>;
      };
      let appended = 0;
      let duplicates = 0;
      for (const event of body.events) {
        const id = event.event_id ?? `ev-${nextId++}`;
        if (state.transcripts.some((row) => row.id === id)) {
          duplicates++;
          continue;
        }
        state.transcripts.push({
          id,
          session_id: body.session_id,
          agent_id: body.agent_id,
          event_type: event.event_type,
        });
        appended++;
      }
      return json(res, 200, { session_id: body.session_id, appended, duplicates });
    }
    json(res, 404, { detail: "not found" });
  };
  const server = http.createServer((req, res) => {
    void handle(req, res);
  });
  await new Promise<void>((resolve) => {
    server.listen(0, "127.0.0.1", resolve);
  });
  const { port } = server.address() as AddressInfo;
  return Object.assign(state, {
    baseUrl: `http://127.0.0.1:${port}`,
    close: () =>
      new Promise<void>((resolve) => {
        server.close(() => resolve());
      }),
  });
}

export async function* bytes(...parts: string[]): AsyncIterable<Uint8Array> {
  for (const part of parts) {
    yield new TextEncoder().encode(part);
  }
}

export async function collect(body: AsyncIterable<Uint8Array>): Promise<string> {
  const chunks: Buffer[] = [];
  for await (const chunk of body) {
    chunks.push(Buffer.from(chunk));
  }
  return Buffer.concat(chunks).toString();
}
