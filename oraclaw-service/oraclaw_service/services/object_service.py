"""Object storage in Oracle AI Database for OpenClaw storage locations.

Backs the ``oracle`` storage-location provider registered by the
``oracle-storage`` plugin: ``openclaw backup create --to <location>`` and any
other storage-location consumer write their objects into ORACLAW_OBJECTS as
BLOBs. Objects are write-once (core storage never overwrites a key), streamed
in bounded chunks in both directions, and namespaced by container so several
locations or installations can share one schema.
"""

import logging
import re
from datetime import datetime, timezone

import oracledb

logger = logging.getLogger(__name__)

CONTAINER_RE = re.compile(r"^[a-z0-9][a-z0-9-]{0,62}$")
_SEGMENT_RE = re.compile(r"^[A-Za-z0-9._-]+$")
MAX_KEY_BYTES = 512
WRITE_CHUNK_BYTES = 1 << 20
READ_CHUNK_BYTES = 1 << 20


class ObjectExistsError(Exception):
    """The key already exists; storage objects are never overwritten."""


class ObjectSizeError(Exception):
    """The uploaded body did not match its declared size."""


def is_valid_container(container: str) -> bool:
    return bool(CONTAINER_RE.match(container))


def is_valid_key(key: str) -> bool:
    if not key or len(key.encode()) > MAX_KEY_BYTES:
        return False
    return all(_SEGMENT_RE.match(seg) and seg not in (".", "..") for seg in key.split("/"))


def is_valid_prefix(prefix: str) -> bool:
    if prefix == "":
        return True
    return is_valid_key(prefix[:-1] if prefix.endswith("/") else prefix)


def _escape_like(value: str) -> str:
    return value.replace("\\", "\\\\").replace("%", "\\%").replace("_", "\\_")


def _epoch_ms(value) -> int | None:
    if not isinstance(value, datetime):
        return None
    if value.tzinfo is None:
        value = value.replace(tzinfo=timezone.utc)
    return int(value.timestamp() * 1000)


class ObjectService:
    def __init__(self, pool):
        self.pool = pool

    async def put(self, container: str, key: str, body, size_bytes: int | None = None) -> dict:
        """Stream ``body`` (an async iterable of bytes) into a new BLOB row."""
        async with self.pool.acquire() as conn:
            cursor = conn.cursor()
            lob_var = cursor.var(oracledb.DB_TYPE_BLOB)
            try:
                await cursor.execute(
                    """
                    INSERT INTO ORACLAW_OBJECTS (container, object_key, size_bytes, body)
                    VALUES (:container, :object_key, 0, EMPTY_BLOB())
                    RETURNING body INTO :body
                    """,
                    {"container": container, "object_key": key, "body": lob_var},
                )
            except oracledb.IntegrityError as exc:
                raise ObjectExistsError(key) from exc
            value = lob_var.getvalue()
            lob = value[0] if isinstance(value, list) else value

            total = 0
            offset = 1
            pending = bytearray()
            try:
                async for chunk in body:
                    if not chunk:
                        continue
                    total += len(chunk)
                    if size_bytes is not None and total > size_bytes:
                        raise ObjectSizeError(f"Storage object {key} exceeds its declared size.")
                    pending.extend(chunk)
                    if len(pending) >= WRITE_CHUNK_BYTES:
                        await lob.write(bytes(pending), offset)
                        offset += len(pending)
                        pending.clear()
                if pending:
                    await lob.write(bytes(pending), offset)
                if size_bytes is not None and total != size_bytes:
                    raise ObjectSizeError(f"Storage object {key} does not match its declared size.")
                await cursor.execute(
                    """
                    UPDATE ORACLAW_OBJECTS
                    SET size_bytes = :size_bytes, modified_at = SYS_EXTRACT_UTC(SYSTIMESTAMP)
                    WHERE container = :container AND object_key = :object_key
                    """,
                    {"size_bytes": total, "container": container, "object_key": key},
                )
                await conn.commit()
            except BaseException:
                await conn.rollback()
                raise
        return {"container": container, "key": key, "size_bytes": total}

    async def open_read(self, container: str, key: str, chunk_size: int = READ_CHUNK_BYTES):
        """Return ``(size_bytes, async_iterator)`` or ``None`` when the key is absent.

        The iterator owns a pooled connection until it is exhausted or closed, so the
        BLOB streams to the client without being materialized in memory.
        """
        conn = await self.pool.acquire()
        try:
            cursor = conn.cursor()
            await cursor.execute(
                """
                SELECT size_bytes, body FROM ORACLAW_OBJECTS
                WHERE container = :container AND object_key = :object_key
                """,
                {"container": container, "object_key": key},
            )
            row = await cursor.fetchone()
        except BaseException:
            await self.pool.release(conn)
            raise
        if not row:
            await self.pool.release(conn)
            return None
        size, lob = int(row[0]), row[1]

        async def stream():
            try:
                offset = 1
                while offset <= size and lob is not None:
                    data = await lob.read(offset, chunk_size)
                    if not data:
                        break
                    yield bytes(data)
                    offset += len(data)
            finally:
                await self.pool.release(conn)

        return size, stream()

    async def stat(self, container: str, key: str) -> dict | None:
        async with self.pool.acquire() as conn:
            cursor = conn.cursor()
            await cursor.execute(
                """
                SELECT object_key, size_bytes, modified_at FROM ORACLAW_OBJECTS
                WHERE container = :container AND object_key = :object_key
                """,
                {"container": container, "object_key": key},
            )
            row = await cursor.fetchone()
        if not row:
            return None
        return {"key": row[0], "size_bytes": int(row[1]), "modified_at": _epoch_ms(row[2])}

    async def list_objects(self, container: str, prefix: str = "") -> list[dict]:
        async with self.pool.acquire() as conn:
            cursor = conn.cursor()
            await cursor.execute(
                """
                SELECT object_key, size_bytes, modified_at FROM ORACLAW_OBJECTS
                WHERE container = :container AND object_key LIKE :pattern ESCAPE '\\'
                ORDER BY object_key
                """,
                {"container": container, "pattern": _escape_like(prefix) + "%"},
            )
            rows = await cursor.fetchall()
        return [
            {"key": r[0], "size_bytes": int(r[1]), "modified_at": _epoch_ms(r[2])} for r in rows
        ]

    async def delete(self, container: str, key: str) -> dict:
        async with self.pool.acquire() as conn:
            cursor = conn.cursor()
            await cursor.execute(
                "DELETE FROM ORACLAW_OBJECTS WHERE container = :container AND object_key = :object_key",
                {"container": container, "object_key": key},
            )
            deleted = cursor.rowcount
            await conn.commit()
        return {"deleted": deleted}

    async def probe(self, container: str) -> dict:
        """Report usage for the container plus quota headroom when the schema has one."""
        async with self.pool.acquire() as conn:
            cursor = conn.cursor()
            await cursor.execute(
                """
                SELECT COUNT(*), NVL(SUM(size_bytes), 0) FROM ORACLAW_OBJECTS
                WHERE container = :container
                """,
                {"container": container},
            )
            count, used = await cursor.fetchone()
            result = {"object_count": int(count), "used_bytes": int(used)}
            try:
                await cursor.execute(
                    """
                    SELECT q.max_bytes, q.bytes FROM user_ts_quotas q
                    JOIN user_users u ON u.default_tablespace = q.tablespace_name
                    """
                )
                quota = await cursor.fetchone()
            except oracledb.DatabaseError:
                quota = None
            if quota and quota[0] is not None and int(quota[0]) > 0:
                total = int(quota[0])
                result["total_bytes"] = total
                result["free_bytes"] = max(total - int(quota[1] or 0), 0)
        return result
