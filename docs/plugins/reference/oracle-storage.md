---
summary: "OracLaw: Oracle AI Vector Search long-term memory, transcript mirror, and storage locations backed by Oracle AI Database."
read_when:
  - You are installing, configuring, or auditing the oracle-storage plugin
title: "Oracle Storage plugin reference"
---

<!-- Generated file. Do not edit by hand.
Run `pnpm plugins:inventory:gen` to rebuild it. Hand-written text survives only
between the openclaw-plugin-reference:manual-start and
openclaw-plugin-reference:manual-end comment markers. -->

OracLaw: Oracle AI Vector Search long-term memory, transcript mirror, and storage locations backed by Oracle AI Database.

## Distribution

- Package: `@openclaw/oracle-storage`
- Install route: included in OpenClaw

## Surface

- CLI commands: `openclaw oracle-memory`
- Contracts: `storageProviders`, `tools`

<!-- openclaw-plugin-reference:manual-start -->

## Oracle AI Database setup

OracLaw keeps long-term memory, conversation transcripts, and storage-location
objects in Oracle AI Database through the Python sidecar in `oraclaw-service/`.
Start the sidecar (`docker compose --profile freepdb up -d` for a local
Oracle Database Free container, or the `adb` profile for Autonomous Database),
then select the plugin as the memory slot owner:

```json5
{
  plugins: {
    slots: { memory: "oracle-storage" },
    entries: {
      "oracle-storage": {
        enabled: true,
        config: {
          serviceUrl: "http://127.0.0.1:8100",
          serviceToken: "${ORACLAW_SERVICE_TOKEN}",
        },
      },
    },
  },
}
```

| Table                 | Written by                                                  |
| --------------------- | ----------------------------------------------------------- |
| `ORACLAW_MEMORIES`    | `memory_store`, auto-capture, and the pre-compaction flush  |
| `ORACLAW_TRANSCRIPTS` | the transcript mirror after each agent run (idempotent)     |
| `ORACLAW_OBJECTS`     | the `oracle` storage provider (backups and other consumers) |

Memories are scoped per agent; the configured default agent keeps the
`default` namespace used by earlier OracLaw releases.

## Back up into Oracle AI Database

The plugin registers an `oracle` storage-location provider. Objects are stored
as BLOBs, never overwritten, and encrypted by core storage before they reach
the database when the location has a passphrase.

```json5
{
  storage: {
    locations: {
      oracle: {
        provider: "oracle",
        settings: { container: "backups" },
        encryption: {
          passphrase: { source: "env", provider: "default", id: "OPENCLAW_STORAGE_PASSPHRASE" },
        },
      },
    },
  },
}
```

```bash
openclaw storage init oracle
openclaw storage test oracle
openclaw backup create --to oracle
```

<!-- openclaw-plugin-reference:manual-end -->
