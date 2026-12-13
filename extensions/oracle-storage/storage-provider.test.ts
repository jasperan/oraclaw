import { afterEach, beforeEach, describe, expect, test } from "vitest";
import { OraclawClient } from "./client.js";
import { bytes, collect, startFakeSidecar, type FakeSidecar } from "./fake-sidecar.test-support.js";
import {
  createOracleStorageProvider,
  describeOracleStorageTarget,
  validateOracleStorageSettings,
} from "./storage-provider.js";

let sidecar: FakeSidecar;

beforeEach(async () => {
  sidecar = await startFakeSidecar();
});

afterEach(async () => {
  await sidecar.close();
});

async function openBackend(settings: Record<string, unknown> = {}, token?: string) {
  const provider = createOracleStorageProvider(() => new OraclawClient(sidecar.baseUrl, token));
  return provider.open({
    locationName: "archive",
    settings,
    resolveSecret: async () => "",
  });
}

describe("oracle storage provider settings", () => {
  test("accepts an optional container and rejects anything else", () => {
    expect(validateOracleStorageSettings({})).toBeUndefined();
    expect(validateOracleStorageSettings({ container: "team-backups" })).toBeUndefined();
    expect(validateOracleStorageSettings({ container: "Bad_Name" })).toMatch(/container/);
    expect(validateOracleStorageSettings({ password: "x" })).toMatch(/does not accept/);
  });

  test("describes the Oracle target without secrets", () => {
    expect(describeOracleStorageTarget({})).toBe("oracle://ORACLAW_OBJECTS");
    expect(describeOracleStorageTarget({ container: "c1" })).toBe("oracle://ORACLAW_OBJECTS/c1");
  });
});

describe("oracle storage backend", () => {
  test("streams objects into Oracle and back, scoped to the location container", async () => {
    const backend = await openBackend({}, "tok");
    expect(backend.displayTarget).toBe("oracle://ORACLAW_OBJECTS/archive");

    const put = await backend.putObject("backups/host/a.tar", bytes("hello ", "oracle"), {
      sizeBytes: 12,
    });
    expect(put.sizeBytes).toBe(12);
    expect(sidecar.objects.has("archive\u0000backups/host/a.tar")).toBe(true);

    const body = await backend.getObject("backups/host/a.tar");
    expect(body).toBeDefined();
    expect(await collect(body!)).toBe("hello oracle");

    expect(await backend.statObject("backups/host/a.tar")).toEqual({
      key: "backups/host/a.tar",
      sizeBytes: 12,
      modifiedAt: 1_700_000_000_000,
    });
    expect(await backend.getObject("missing")).toBeUndefined();
    expect(await backend.statObject("missing")).toBeUndefined();
    expect(sidecar.requests.every((r) => r.auth === "Bearer tok")).toBe(true);
  });

  test("lists by prefix and deletes", async () => {
    const backend = await openBackend({ container: "shared" });
    await backend.putObject("backups/a/1", bytes("1"), {});
    await backend.putObject("backups/a/2", bytes("22"), {});
    await backend.putObject("other/3", bytes("333"), {});

    const listed = [];
    for await (const info of backend.listObjects("backups/")) {
      listed.push(info);
    }
    expect(listed.map((o) => [o.key, o.sizeBytes])).toEqual([
      ["backups/a/1", 1],
      ["backups/a/2", 2],
    ]);

    await backend.deleteObject("backups/a/1");
    expect(await backend.statObject("backups/a/1")).toBeUndefined();
  });

  test("never overwrites an existing key", async () => {
    const backend = await openBackend();
    await backend.putObject("owner.json", bytes("{}"), {});
    await expect(backend.putObject("owner.json", bytes("{}"), {})).rejects.toThrow(
      /already exists/,
    );
  });

  test("rejects invalid declared sizes before upload", async () => {
    const backend = await openBackend();
    await expect(backend.putObject("x", bytes("x"), { sizeBytes: -1 })).rejects.toThrow(
      /nonnegative/,
    );
  });

  test("detects a truncated download", async () => {
    const backend = await openBackend();
    await backend.putObject("big.bin", bytes("0123456789"), {});
    sidecar.truncateNextDownload = true;
    const body = await backend.getObject("big.bin");
    await expect(collect(body!)).rejects.toThrow(/truncated/);
  });

  test("reports probe without inventing capacity", async () => {
    const backend = await openBackend();
    expect(await backend.probe()).toEqual({});
  });
});
