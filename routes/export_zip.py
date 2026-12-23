import io
import re
import zipfile
from fastapi import APIRouter, HTTPException
from fastapi.responses import StreamingResponse
from pydantic import BaseModel, Field

router = APIRouter()

MAX_ZIP_FILES = 150
MAX_ZIP_TOTAL_BYTES = 10 * 1024 * 1024  # 10 MB


class ProjectZipRequest(BaseModel):
    project_name: str = Field(default="bugfalse-project", min_length=1, max_length=100)
    files: dict[str, str] = Field(..., min_length=1)
    only_paths: list[str] | None = None
    wrap_in_root_folder: bool = True


def _safe_archive_name(raw_name: str) -> str:
    cleaned = re.sub(r"[^A-Za-z0-9._-]+", "-", raw_name.strip()).strip("-.")
    return cleaned or "bugfalse-project"


def _safe_rel_path(raw_path: str) -> str:
    normalized = raw_path.strip().lstrip("/").replace("\\", "/")
    parts = [p for p in normalized.split("/") if p and p not in {".", ".."}]
    return "/".join(parts)


@router.post("/zip")
def generate_project_zip(payload: ProjectZipRequest):
    if len(payload.files) > MAX_ZIP_FILES:
        raise HTTPException(status_code=413, detail=f"Project exceeds {MAX_ZIP_FILES} file limit.")

    selected = set(payload.only_paths) if payload.only_paths else None
    root_folder = _safe_archive_name(payload.project_name)

    buf = io.BytesIO()
    total_bytes = 0
    written = 0

    with zipfile.ZipFile(buf, mode="w", compression=zipfile.ZIP_DEFLATED) as zf:
        for raw_path, content in sorted(payload.files.items()):
            if selected is not None and raw_path not in selected:
                continue
            rel_path = _safe_rel_path(raw_path)
            if not rel_path:
                continue

            encoded = (content or "").encode("utf-8")
            total_bytes += len(encoded)
            if total_bytes > MAX_ZIP_TOTAL_BYTES:
                raise HTTPException(status_code=413, detail="Project archive exceeds 10 MB size limit.")

            arcname = f"{root_folder}/{rel_path}" if payload.wrap_in_root_folder else rel_path
            zf.writestr(arcname, encoded)
            written += 1

    if written == 0:
        raise HTTPException(status_code=422, detail="No valid files provided to package.")

    buf.seek(0)
    filename = f"{root_folder}.zip"
    return StreamingResponse(
        buf,
        media_type="application/zip",
        headers={
            "Content-Disposition": f'attachment; filename="{filename}"',
            "Content-Length": str(buf.getbuffer().nbytes),
            "X-Archive-Files": str(written),
        },
    )


def build_export_manifest_payload(changed_files, version="14.0.0"):
    """Build a deterministic JSON manifest for updated-files ZIP exports."""
    import datetime, json
    payload = {
        "generator": "BugFalse Studio",
        "version": version,
        "exported_at": datetime.datetime.utcnow().isoformat() + "Z",
        "files": sorted(list(changed_files or [])),
        "count": len(changed_files or []),
    }
    return json.dumps(payload, indent=2)
