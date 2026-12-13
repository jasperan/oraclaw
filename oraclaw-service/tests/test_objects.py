"""Tests for /api/storage/* endpoints (OpenClaw storage-location provider)."""

import pytest

from oraclaw_service.services.object_service import (
    _escape_like,
    is_valid_container,
    is_valid_key,
    is_valid_prefix,
)



async def test_put_get_roundtrip(client):
    body = b"oracle-backed backup archive bytes"
    resp = await client.put(
        "/api/storage/archive/object",
        params={"key": "backups/host/2026-12-13.tar.gz"},
        content=body,
        headers={"x-oraclaw-size": str(len(body))},
    )
    assert resp.status_code == 201
    assert resp.json()["size_bytes"] == len(body)

    resp = await client.get(
        "/api/storage/archive/object", params={"key": "backups/host/2026-12-13.tar.gz"}
    )
    assert resp.status_code == 200
    assert resp.content == body
    assert resp.headers["x-oraclaw-size"] == str(len(body))


async def test_put_never_overwrites(client):
    params = {"key": "owner.json"}
    assert (await client.put("/api/storage/archive/object", params=params, content=b"a")).status_code == 201
    resp = await client.put("/api/storage/archive/object", params=params, content=b"b")
    assert resp.status_code == 409


async def test_put_size_mismatch(client):
    resp = await client.put(
        "/api/storage/archive/object",
        params={"key": "short.bin"},
        content=b"abc",
        headers={"x-oraclaw-size": "10"},
    )
    assert resp.status_code == 400


async def test_get_missing_returns_404(client):
    resp = await client.get("/api/storage/archive/object", params={"key": "missing.bin"})
    assert resp.status_code == 404


async def test_stat_list_delete(client):
    for key in ("backups/a/1.tar", "backups/a/2.tar", "other/x"):
        await client.put("/api/storage/archive/object", params={"key": key}, content=b"xy")

    resp = await client.get("/api/storage/archive/stat", params={"key": "backups/a/1.tar"})
    assert resp.status_code == 200
    assert resp.json()["size_bytes"] == 2

    resp = await client.get("/api/storage/archive/objects", params={"prefix": "backups/"})
    assert resp.status_code == 200
    assert [o["key"] for o in resp.json()["objects"]] == ["backups/a/1.tar", "backups/a/2.tar"]

    resp = await client.delete("/api/storage/archive/object", params={"key": "backups/a/1.tar"})
    assert resp.json() == {"deleted": 1}
    resp = await client.get("/api/storage/archive/stat", params={"key": "backups/a/1.tar"})
    assert resp.status_code == 404


async def test_probe(client):
    resp = await client.get("/api/storage/archive/probe")
    assert resp.status_code == 200
    assert "used_bytes" in resp.json()


async def test_rejects_invalid_names(client):
    assert (await client.get("/api/storage/Bad_Name/probe")).status_code == 400
    resp = await client.get("/api/storage/archive/object", params={"key": "../etc/passwd"})
    assert resp.status_code == 400
    resp = await client.get("/api/storage/archive/objects", params={"prefix": "a/../b"})
    assert resp.status_code == 400


async def test_service_unavailable(client_no_db):
    resp = await client_no_db.get("/api/storage/archive/probe")
    assert resp.status_code == 503


def test_validators():
    assert is_valid_container("archive")
    assert not is_valid_container("-archive")
    assert is_valid_key("backups/host/file_1.tar.gz")
    assert not is_valid_key("a//b")
    assert not is_valid_key("x" * 513)
    assert is_valid_prefix("")
    assert is_valid_prefix("backups/")
    assert not is_valid_prefix("/")


def test_escape_like_escapes_wildcards():
    assert _escape_like("a_b%c\\") == "a\\_b\\%c\\\\"
