"""Object storage endpoints behind the OpenClaw ``oracle`` storage-location provider."""

from fastapi import APIRouter, HTTPException, Request
from fastapi.responses import StreamingResponse

from ..services.object_service import (
    ObjectExistsError,
    ObjectSizeError,
    is_valid_container,
    is_valid_key,
    is_valid_prefix,
)

router = APIRouter(prefix="/api/storage")

SIZE_HEADER = "x-oraclaw-size"


def _get_object_service(request: Request):
    svc = getattr(request.app.state, "object_service", None)
    if not svc:
        raise HTTPException(status_code=503, detail="Object storage service not available")
    return svc


def _check_container(container: str) -> None:
    if not is_valid_container(container):
        raise HTTPException(status_code=400, detail="Invalid storage container name")


def _check_key(key: str) -> None:
    if not is_valid_key(key):
        raise HTTPException(status_code=400, detail="Invalid storage object key")


@router.get("/{container}/probe")
async def probe(request: Request, container: str):
    _check_container(container)
    svc = _get_object_service(request)
    return await svc.probe(container)


@router.get("/{container}/objects")
async def list_objects(request: Request, container: str, prefix: str = ""):
    _check_container(container)
    if not is_valid_prefix(prefix):
        raise HTTPException(status_code=400, detail="Invalid storage prefix")
    svc = _get_object_service(request)
    objects = await svc.list_objects(container, prefix)
    return {"objects": objects, "count": len(objects)}


@router.get("/{container}/stat")
async def stat_object(request: Request, container: str, key: str):
    _check_container(container)
    _check_key(key)
    svc = _get_object_service(request)
    info = await svc.stat(container, key)
    if not info:
        raise HTTPException(status_code=404, detail="Storage object not found")
    return info


@router.put("/{container}/object", status_code=201)
async def put_object(request: Request, container: str, key: str):
    _check_container(container)
    _check_key(key)
    svc = _get_object_service(request)
    declared = request.headers.get(SIZE_HEADER)
    size_bytes = None
    if declared is not None:
        if not declared.isdigit():
            raise HTTPException(status_code=400, detail="Invalid declared object size")
        size_bytes = int(declared)
    try:
        return await svc.put(container, key, request.stream(), size_bytes=size_bytes)
    except ObjectExistsError:
        raise HTTPException(status_code=409, detail="Storage object already exists")
    except ObjectSizeError as exc:
        raise HTTPException(status_code=400, detail=str(exc))


@router.get("/{container}/object")
async def get_object(request: Request, container: str, key: str):
    _check_container(container)
    _check_key(key)
    svc = _get_object_service(request)
    opened = await svc.open_read(container, key)
    if opened is None:
        raise HTTPException(status_code=404, detail="Storage object not found")
    size, stream = opened
    return StreamingResponse(
        stream,
        media_type="application/octet-stream",
        headers={SIZE_HEADER: str(size), "content-length": str(size)},
    )


@router.delete("/{container}/object")
async def delete_object(request: Request, container: str, key: str):
    _check_container(container)
    _check_key(key)
    svc = _get_object_service(request)
    return await svc.delete(container, key)
