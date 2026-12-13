import type { OpenClawPluginApi } from "openclaw/plugin-sdk/plugin-entry";
import { createTestPluginApi } from "openclaw/plugin-sdk/plugin-test-api";
import { afterEach, beforeEach, describe, expect, test } from "vitest";
import { startFakeSidecar, type FakeSidecar } from "./fake-sidecar.test-support.js";
import plugin, { resolveMemoryNamespace } from "./index.js";

type Captured = {
  tools: Map<string, (ctx: Record<string, unknown>) => unknown>;
  hooks: Map<string, (event: unknown, ctx: unknown) => Promise<unknown>>;
  storageProviders: string[];
  memoryCapability?: Parameters<OpenClawPluginApi["registerMemoryCapability"]>[0];
  services: string[];
};

let sidecar: FakeSidecar;

beforeEach(async () => {
  sidecar = await startFakeSidecar();
});

afterEach(async () => {
  await sidecar.close();
});

function register(pluginConfig: Record<string, unknown> = {}): Captured {
  const captured: Captured = {
    tools: new Map(),
    hooks: new Map(),
    storageProviders: [],
    services: [],
  };
  const api = createTestPluginApi({
    id: "oracle-storage",
    pluginConfig: { serviceUrl: sidecar.baseUrl, ...pluginConfig },
    registerTool: ((tool: unknown, opts?: { name?: string }) => {
      if (typeof tool === "function" && opts?.name) {
        captured.tools.set(opts.name, tool as (ctx: Record<string, unknown>) => unknown);
      }
    }) as OpenClawPluginApi["registerTool"],
    on: ((name: string, handler: (event: unknown, ctx: unknown) => Promise<unknown>) => {
      captured.hooks.set(name, handler);
    }) as OpenClawPluginApi["on"],
    registerStorageProvider: (provider) => {
      captured.storageProviders.push(provider.id);
    },
    registerMemoryCapability: (capability) => {
      captured.memoryCapability = capability;
    },
    registerService: ((service: { id: string }) => {
      captured.services.push(service.id);
    }) as OpenClawPluginApi["registerService"],
  });
  plugin.register(api);
  return captured;
}

type ToolLike = {
  execute: (id: string, params: unknown) => Promise<{ details: Record<string, unknown> }>;
};

describe("oracle-storage registration", () => {
  test("registers memory tools, Oracle storage provider, and memory capability", () => {
    const captured = register();
    expect([...captured.tools.keys()].toSorted()).toEqual([
      "memory_forget",
      "memory_recall",
      "memory_store",
    ]);
    expect(captured.storageProviders).toEqual(["oracle"]);
    expect(captured.services).toEqual(["oracle-storage"]);
    expect(captured.hooks.has("before_prompt_build")).toBe(true);
    expect(captured.hooks.has("agent_end")).toBe(true);
    expect(captured.memoryCapability?.recallToolNames).toEqual(["memory_recall"]);
    const plan = captured.memoryCapability?.providerFlushPlanResolver?.({});
    expect(plan && "persistenceToolNames" in plan ? plan.persistenceToolNames : []).toEqual([
      "memory_store",
    ]);
    expect(
      captured.memoryCapability?.promptBuilder?.({
        availableTools: new Set(["memory_recall"]),
      } as never),
    ).toEqual(expect.arrayContaining(["## Memory (Oracle AI Database)"]));
  });

  test("hooks are skipped when disabled", () => {
    const captured = register({ autoRecall: false, autoCapture: false, transcriptMirror: false });
    expect(captured.hooks.size).toBe(0);
  });

  test("scopes memories per agent while the default agent keeps the legacy namespace", async () => {
    const captured = register();
    const store = captured.tools.get("memory_store")!;
    const workTool = store({ agentId: "work" }) as ToolLike;
    const mainTool = store({ agentId: "main" }) as ToolLike;

    expect((await workTool.execute("1", { text: "Prefers Oracle" })).details.action).toBe(
      "created",
    );
    expect((await workTool.execute("2", { text: "Prefers Oracle" })).details.action).toBe(
      "duplicate",
    );
    await mainTool.execute("3", { text: "Prefers Oracle" });

    expect(sidecar.memories.map((m) => m.agent_id)).toEqual(["work", "default"]);
    expect(resolveMemoryNamespace(undefined, {})).toBe("default");
  });

  test("mirrors agent runs into Oracle transcripts idempotently and skips incognito", async () => {
    const captured = register({ autoCapture: false });
    const agentEnd = captured.hooks.get("agent_end")!;
    const event = {
      success: true,
      messages: [
        { role: "user", content: "hi", timestamp: 1 },
        { role: "assistant", content: [{ type: "text", text: "hello" }], timestamp: 2 },
      ],
    };
    const ctx = { agentId: "main", sessionKey: "agent:main:main", sessionId: "s1" };
    await agentEnd(event, ctx);
    await agentEnd(
      { ...event, messages: [...event.messages, { role: "user", content: "again", timestamp: 3 }] },
      ctx,
    );
    expect(sidecar.transcripts.map((t) => [t.session_id, t.agent_id])).toEqual([
      ["agent:main:main", "default"],
      ["agent:main:main", "default"],
      ["agent:main:main", "default"],
    ]);

    await agentEnd(event, { agentId: "main", sessionKey: "agent:main:dashboard:incognito-x1" });
    expect(sidecar.transcripts).toHaveLength(3);
  });

  test("auto-captures memory-worthy user text", async () => {
    const captured = register({ transcriptMirror: false });
    await captured.hooks.get("agent_end")!(
      { success: true, messages: [{ role: "user", content: "Remember that I prefer tabs" }] },
      { agentId: "ops", sessionKey: "agent:ops:main" },
    );
    expect(sidecar.memories).toEqual([
      expect.objectContaining({ agent_id: "ops", text: "Remember that I prefer tabs" }),
    ]);
  });
});
