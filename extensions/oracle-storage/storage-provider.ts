import type { StorageProvider } from "openclaw/plugin-sdk/plugin-entry";
import { OraclawClientError, type OraclawClient } from "./client.js";

export const ORACLE_STORAGE_PROVIDER_ID = "oracle";

const CONTAINER_RE = /^[a-z0-9][a-z0-9-]{0,62}$/;
const ALLOWED_SETTINGS = new Set(["container"]);

export function validateOracleStorageSettings(
  settings: Readonly<Record<string, unknown>>,
): string | undefined {
  for (const key of Object.keys(settings)) {
    if (!ALLOWED_SETTINGS.has(key)) {
      return `Oracle storage does not accept the setting "${key}"; only "container" is supported.`;
    }
  }
  const { container } = settings;
  if (container !== undefined && (typeof container !== "string" || !CONTAINER_RE.test(container))) {
    return "Oracle storage container must be 1-63 lowercase letters, digits, or hyphens, starting with a letter or digit.";
  }
  return undefined;
}

export function describeOracleStorageTarget(
  settings: Readonly<Record<string, unknown>>,
): string | undefined {
  const container = typeof settings.container === "string" ? settings.container : undefined;
  return container ? `oracle://ORACLAW_OBJECTS/${container}` : "oracle://ORACLAW_OBJECTS";
}

function storageError(error: unknown, action: string): Error {
  if (error instanceof OraclawClientError) {
    if (error.status === 409) {
      return new Error("Oracle storage object already exists; use a new object key.");
    }
    if (error.status === 503) {
      return new Error(
        "Oracle storage is unavailable: the OracLaw sidecar has no database pool. Check ORACLE_* settings and run `openclaw oracle-memory health`.",
      );
    }
    if (error.status === 401) {
      return new Error(
        "The OracLaw sidecar rejected the request; set the oracle-storage serviceToken to match ORACLAW_SERVICE_TOKEN.",
      );
    }
  }
  const message = error instanceof Error ? error.message : String(error);
  return new Error(`Oracle storage ${action} failed: ${message}`);
}

async function* verifiedBody(
  body: AsyncIterable<Uint8Array>,
  expected: number,
  key: string,
  signal?: AbortSignal,
): AsyncIterable<Uint8Array> {
  let received = 0;
  for await (const chunk of body) {
    signal?.throwIfAborted();
    received += chunk.byteLength;
    if (Number.isFinite(expected) && received > expected) {
      throw new Error(`Oracle storage object ${key} exceeds its recorded size.`);
    }
    yield chunk;
  }
  if (Number.isFinite(expected) && received !== expected) {
    throw new Error(`Oracle storage object ${key} was truncated; retry the download.`);
  }
}

export function createOracleStorageProvider(getClient: () => OraclawClient): StorageProvider {
  return {
    id: ORACLE_STORAGE_PROVIDER_ID,
    label: "Oracle AI Database",
    validateSettings: validateOracleStorageSettings,
    describeTarget: describeOracleStorageTarget,
    async open(params) {
      params.signal?.throwIfAborted();
      const settingsError = validateOracleStorageSettings(params.settings);
      if (settingsError) {
        throw new Error(settingsError);
      }
      const container =
        typeof params.settings.container === "string"
          ? params.settings.container
          : params.locationName;
      const client = getClient();
      return {
        displayTarget: `oracle://ORACLAW_OBJECTS/${container}`,
        async probe(opts) {
          try {
            const result = await client.probeObjects(container, opts?.signal);
            return {
              ...(result.free_bytes !== undefined ? { freeBytes: result.free_bytes } : {}),
              ...(result.total_bytes !== undefined ? { totalBytes: result.total_bytes } : {}),
            };
          } catch (error) {
            throw storageError(error, "probe");
          }
        },
        async putObject(key, body, opts) {
          if (
            opts.sizeBytes !== undefined &&
            (!Number.isSafeInteger(opts.sizeBytes) || opts.sizeBytes < 0)
          ) {
            throw new Error("Oracle storage sizeBytes must be a nonnegative safe integer.");
          }
          try {
            const result = await client.putObject(container, key, body, opts);
            return { sizeBytes: result.size_bytes };
          } catch (error) {
            throw storageError(error, "upload");
          }
        },
        async getObject(key, opts) {
          try {
            const result = await client.getObject(container, key, opts?.signal);
            return result
              ? verifiedBody(result.body, result.sizeBytes, key, opts?.signal)
              : undefined;
          } catch (error) {
            throw storageError(error, "download");
          }
        },
        async statObject(key, opts) {
          try {
            const info = await client.statObject(container, key, opts?.signal);
            return info
              ? {
                  key: info.key,
                  sizeBytes: info.size_bytes,
                  ...(typeof info.modified_at === "number" ? { modifiedAt: info.modified_at } : {}),
                }
              : undefined;
          } catch (error) {
            throw storageError(error, "stat");
          }
        },
        async *listObjects(prefix, opts) {
          let objects;
          try {
            objects = await client.listObjects(container, prefix, opts?.signal);
          } catch (error) {
            throw storageError(error, "list");
          }
          for (const info of objects) {
            opts?.signal?.throwIfAborted();
            yield {
              key: info.key,
              sizeBytes: info.size_bytes,
              ...(typeof info.modified_at === "number" ? { modifiedAt: info.modified_at } : {}),
            };
          }
        },
        async deleteObject(key, opts) {
          try {
            await client.deleteObject(container, key, opts?.signal);
          } catch (error) {
            throw storageError(error, "delete");
          }
        },
      };
    },
  };
}
