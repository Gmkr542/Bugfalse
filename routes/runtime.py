import os
import shutil
import sys
from pathlib import Path
from fastapi import APIRouter
from pydantic import BaseModel, Field

router = APIRouter()


class DetectRequest(BaseModel):
    filename: str = Field(default="main.py", max_length=200)
    files: dict[str, str] = Field(default_factory=dict)


def detect_language(filename: str) -> str:
    ext = Path(filename).suffix.lower()
    return {
        ".py": "python",
        ".js": "javascript",
        ".ts": "typescript",
        ".html": "html",
        ".css": "css",
        ".json": "json",
        ".sql": "sql",
        ".md": "markdown",
    }.get(ext, "plaintext")


def _is_runtime_available(language: str) -> bool:
    if language == "python":
        return bool(sys.executable or shutil.which("python") or shutil.which("python3"))
    if language == "javascript":
        return bool(shutil.which("node"))
    if language == "typescript":
        return bool(shutil.which("tsx") or shutil.which("ts-node"))
    return False


@router.get("/catalog")
async def catalog():
    runtimes = [
        {"id": "python", "label": "Python", "extensions": [".py"], "available": _is_runtime_available("python")},
        {"id": "javascript", "label": "JavaScript", "extensions": [".js"], "available": _is_runtime_available("javascript")},
        {"id": "typescript", "label": "TypeScript", "extensions": [".ts"], "available": _is_runtime_available("typescript")},
    ]
    return {
        "runtimes": runtimes,
        "execution_enabled": os.getenv("BUGFALSE_ENABLE_LOCAL_EXECUTION", "false").lower() == "true",
    }


@router.post("/detect")
async def detect(payload: DetectRequest):
    language = detect_language(payload.filename)
    return {
        "language": language,
        "language_label": language.title(),
        "framework": None,
        "runtime_available": _is_runtime_available(language),
    }
