"""Authorized, content-addressed inputs for the browser compiler."""

import asyncio
import hashlib
import json
import re
import subprocess
import tempfile
import zipfile
from functools import lru_cache
from pathlib import Path

from fastapi import APIRouter, Depends, HTTPException, Request
from fastapi.responses import FileResponse, JSONResponse, Response
from pydantic import BaseModel, Field

from auth import get_current_user_or_guest
from collab.access import resolve_project_role
from project_storage import MAIN_SCAN_BYTES, detect_main_document, get_main_document, get_supabase_client, project_dir
from rate_limiter import RateLimiter
from routes.project_export import SPOOL_MEMORY_BYTES, _flush_collab_room, _zip_response, project_files

router = APIRouter(tags=["browser_compile"])
package_router = APIRouter(tags=["browser_compile"])
limit = RateLimiter(times=60, seconds=60, key_prefix="rl_compile_assets")
package_limit = RateLimiter(times=120, seconds=60, key_prefix="rl_browser_tex_packages")

_PACKAGE_NAME = re.compile(r"[a-zA-Z0-9][a-zA-Z0-9_.-]{0,119}\.(?:sty|cls|clo|def|fd|cfg|ldf|bbx|cbx|lbx|code\.tex)")


def _kpsewhich(arg: str) -> str:
    try:
        return subprocess.run(["kpsewhich", arg], capture_output=True, text=True, timeout=5, check=True).stdout.strip()
    except (OSError, subprocess.SubprocessError):
        return ""


@lru_cache(maxsize=1)
def _tex_dist() -> Path | None:
    root = _kpsewhich("-var-value=TEXMFDIST")
    return (Path(root) / "tex").resolve() if root else None


@package_router.get("/packages/{filename}", dependencies=[Depends(package_limit)])
def browser_tex_package(filename: str):
    if _PACKAGE_NAME.fullmatch(filename) is None:
        raise HTTPException(404, "TeX package is unavailable.")
    root = _tex_dist()
    match = _kpsewhich(filename) if root else ""
    if match:
        path = Path(match).resolve()
        if path.is_relative_to(root) and path.name == filename and path.is_file():
            # The same redistributable TeX Live tree is shipped in the Full browser image.
            return FileResponse(path, media_type="application/octet-stream")
    raise HTTPException(404, "TeX package is unavailable.")


class DownloadRequest(BaseModel):
    revision: str
    paths: list[str] = Field(min_length=1, max_length=5000)


def _authorize(project_id, auth):
    if not re.fullmatch(r"[a-zA-Z0-9_-]{1,128}", project_id):
        raise HTTPException(400, "Invalid project id.")
    user_id = auth.get("user_id")
    if not user_id:
        raise HTTPException(401, "Sign in to access this project.")

    sb = get_supabase_client()
    if auth.get("is_guest"):
        guest_id = user_id.removeprefix("guest_").removeprefix("guest-")
        rows = sb.table("guest_projects").select("id").eq("project_id", project_id).eq(
            "guest_session_id", guest_id
        ).limit(1).execute().data
        allowed = bool(rows)
    else:
        allowed = resolve_project_role(project_id, user_id) is not None
    if not allowed:
        raise HTTPException(403, "You do not have access to this project.")
    return sb, hashlib.sha256(f"{user_id}\0{project_id}".encode()).hexdigest()


@lru_cache(maxsize=8192)
def _file_hash(path: Path, size: int, modified: int, changed: int, inode: int) -> str:
    # The stat fields are part of the cache key; a save or atomic replacement changes it.
    with path.open("rb") as source:
        return hashlib.file_digest(source, "sha256").hexdigest()


def _manifest(project_id, sb, scope):
    disk, text = project_files(project_id, sb, compile_assets=True)
    sources = {**disk, **{path: code.encode() for path, code in text.items()}}
    files = []
    for path, source in sorted(sources.items()):
        if isinstance(source, Path):
            stat = source.stat()
            size = stat.st_size
            digest = _file_hash(source, size, stat.st_mtime_ns, stat.st_ctime_ns, stat.st_ino)
        else:
            size = len(source)
            digest = hashlib.sha256(source).hexdigest()
        files.append({"path": path, "size": size, "sha256": digest})
    main = get_main_document(project_id, exists=sources.__contains__)
    if main not in sources:
        def head(rel):
            source = sources[rel]
            if isinstance(source, Path):
                with source.open("rb") as file:
                    source = file.read(MAIN_SCAN_BYTES)
            return source[:MAIN_SCAN_BYTES].decode("utf-8", errors="replace")

        main = detect_main_document(head, sources) or main
    revision = hashlib.sha256(json.dumps([main, files], sort_keys=True).encode()).hexdigest()
    return {"main": main, "revision": revision, "scope": scope, "files": files}, sources


async def _authorized_manifest(project_id, auth):
    sb, scope = await asyncio.to_thread(_authorize, project_id, auth)
    if project_dir(project_id).is_symlink():
        raise HTTPException(404, "Project storage is unavailable.")
    await _flush_collab_room(project_id)
    try:
        return await asyncio.to_thread(_manifest, project_id, sb, scope)
    except FileNotFoundError:
        raise HTTPException(409, "Project files changed. Refresh and try again.") from None


@router.get("/{project_id}/compile-assets", dependencies=[Depends(limit)])
async def compile_asset_manifest(project_id: str, request: Request, auth=Depends(get_current_user_or_guest)):
    manifest, _ = await _authorized_manifest(project_id, auth)
    etag = f'"{manifest["scope"]}:{manifest["revision"]}"'
    headers = {"Cache-Control": "private, no-store", "ETag": etag}
    if request.headers.get("if-none-match") == etag:
        return Response(status_code=304, headers=headers)
    return JSONResponse(manifest, headers=headers)


def _delta_zip(paths, sources):
    tmp = tempfile.SpooledTemporaryFile(max_size=SPOOL_MEMORY_BYTES)
    try:
        with zipfile.ZipFile(tmp, "w", zipfile.ZIP_STORED) as archive:
            for path in dict.fromkeys(paths):
                source = sources[path]
                if isinstance(source, Path):
                    archive.write(source, path)
                else:
                    archive.writestr(path, source)
        tmp.seek(0)
        return tmp
    except BaseException:
        tmp.close()
        raise


@router.post("/{project_id}/compile-assets", dependencies=[Depends(limit)])
async def download_compile_assets(project_id: str, request: DownloadRequest, auth=Depends(get_current_user_or_guest)):
    manifest, sources = await _authorized_manifest(project_id, auth)
    if request.revision != manifest["revision"] or any(path not in sources for path in request.paths):
        raise HTTPException(409, "Project files changed. Refresh and try again.")
    try:
        archive = await asyncio.to_thread(_delta_zip, request.paths, sources)
    except FileNotFoundError:
        raise HTTPException(409, "Project files changed. Refresh and try again.") from None
    response = _zip_response(archive, "compile-assets.zip")
    response.headers["Cache-Control"] = "private, no-store"
    return response
