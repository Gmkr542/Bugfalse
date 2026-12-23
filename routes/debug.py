import json
import os
import re
from typing import Any

import requests
from fastapi import APIRouter, HTTPException
from pydantic import BaseModel, Field

from services.gemini_service import analyze_code as gemini_analyze
from services.groq_service import (
    GROQ_MODEL,
    GROQ_URL,
    _session,
    analyze_code as groq_analyze,
    invalidate_model_cache,
    resolve_model,
)

router = APIRouter()
MAX_CODE_CHARS = 100_000
ALLOWED_MODES = {"analyze", "fix", "improve", "update", "refactor", "optimize", "security", "tests", "custom"}
ALLOWED_REPO_MODES = {"overview", "audit", "update", "improve", "transform", "fix", "generate"}

# Exclude raw data/corpus files from LLM source bundles while keeping them in the manifest
_DATA_EXTENSIONS = {".txt", ".csv", ".tsv", ".sql", ".log", ".ndjson"}
_DATA_DIR_PREFIXES = ("data/", "datasets/", "corpus/", "dictionaries/", "logs/")


class DebugRequest(BaseModel):
    code: str = Field(..., min_length=1, max_length=MAX_CODE_CHARS)
    filename: str = Field(default="main.py", max_length=160)
    language: str | None = None
    framework: str | None = None
    mode: str = "analyze"
    instruction: str | None = Field(default=None, max_length=3000)
    apiKey: str | None = None


class RepoDebugRequest(BaseModel):
    files: dict[str, str] = Field(default_factory=dict)
    mode: str = Field(default="overview")
    instruction: str | None = Field(default=None, max_length=3000)
    repo_name: str | None = Field(default=None, max_length=200)
    apiKey: str | None = None


def local_python_hint(code: str, filename: str):
    if not filename.lower().endswith(".py"):
        return []
    try:
        compile(code, filename, "exec")
        return []
    except SyntaxError as exc:
        return [{
            "severity": "error",
            "type": "SyntaxError",
            "message": exc.msg,
            "line": exc.lineno,
            "column": exc.offset,
        }]


def _clean_rel_path(path: str) -> str:
    rel = path.strip().lstrip("/").replace("\\", "/")
    parts = [p for p in rel.split("/") if p and p not in {".", ".."}]
    return "/".join(parts)


def _is_data_or_corpus_file(path: str) -> bool:
    low = path.lower()
    if any(low.startswith(prefix) for prefix in _DATA_DIR_PREFIXES):
        return True
    _, ext = os.path.splitext(low)
    return ext in _DATA_EXTENSIONS


def _build_repo_bundle(
    files: dict[str, str],
    max_total_chars: int = 16_000,
    per_file_cap: int = 3_500,
    max_files_included: int = 10,
) -> tuple[str, list[str]]:
    if not files:
        return "REPOSITORY FILE MANIFEST:\n(empty project)", []

    priority_names = {
        "index.html", "app.py", "main.py", "index.py",
        "app.js", "script.js", "main.js", "style.css", "styles.css",
        "package.json", "requirements.txt", "readme.md",
    }

    def _rank(kv: tuple[str, str]):
        path = kv[0]
        low = path.lower()
        base = low.split("/")[-1]
        is_data = _is_data_or_corpus_file(low)
        is_priority = base in priority_names
        return (
            1 if is_data else 0,
            0 if is_priority else 1,
            path.count("/"),
            path,
        )

    ordered = sorted(files.items(), key=_rank)
    manifest_lines = []
    for path, content in ordered:
        tag = " [data/corpus omitted from prompt]" if _is_data_or_corpus_file(path) else ""
        manifest_lines.append(f"- {path} ({len(content)} chars){tag}")

    manifest_block = "REPOSITORY FILE MANIFEST:\n" + "\n".join(manifest_lines[:80])
    chunks = [manifest_block]
    used = len(manifest_block)
    included_paths: list[str] = []

    for path, content in ordered:
        if len(included_paths) >= max_files_included:
            break
        if _is_data_or_corpus_file(path):
            continue
        snippet = content if len(content) <= per_file_cap else content[:per_file_cap] + "\n# ... [truncated] ..."
        block = f"\n=== FILE: {path} ===\n{snippet}"
        if used + len(block) > max_total_chars:
            continue
        chunks.append(block)
        used += len(block)
        included_paths.append(path)

    return "\n".join(chunks), included_paths


def _parse_json_object(raw_text: str) -> dict[str, Any]:
    cleaned = raw_text.strip()
    if cleaned.startswith("```"):
        cleaned = re.sub(r"^```(?:json)?\s*|\s*```$", "", cleaned, flags=re.IGNORECASE | re.DOTALL).strip()
    try:
        parsed = json.loads(cleaned)
        if isinstance(parsed, dict):
            return parsed
    except Exception:
        pass
    match = re.search(r"\{.*\}", cleaned, flags=re.DOTALL)
    if match:
        try:
            parsed = json.loads(match.group(0))
            if isinstance(parsed, dict):
                return parsed
        except Exception:
            pass
    return {"summary": cleaned}


@router.post("/")
async def debug(payload: DebugRequest):
    if not payload.code.strip():
        raise HTTPException(status_code=422, detail="Field 'code' must not be empty.")
    mode = payload.mode if payload.mode in ALLOWED_MODES else "analyze"
    api_key = (payload.apiKey or os.getenv("GROQ_API_KEY") or os.getenv("GROQ_TOKEN") or "").strip()

    gemini_key = os.getenv("GEMINI_API_KEY", "").strip()
    if not api_key and gemini_key:
        gem_res = gemini_analyze(code=payload.code, api_key=gemini_key)
        if "error" not in gem_res:
            gem_res.setdefault("issues", [])
            gem_res.setdefault("improvements", [])
            gem_res.setdefault("fixed_code", None)
            gem_res.update({"provider": "gemini", "mode": mode, "ai_available": True})
            return gem_res

    if not api_key:
        return {
            "provider": "local",
            "mode": mode,
            "issues": local_python_hint(payload.code, payload.filename),
            "fixed_code": None,
            "improvements": ["Configure GROQ_API_KEY in environment or AI -> Settings to enable AI fixes and updates."],
            "analysis": "AI provider is not configured. Returned local Python syntax diagnostics only.",
            "ai_available": False,
        }

    result = groq_analyze(
        code=payload.code,
        api_key=api_key,
        mode=mode,
        filename=payload.filename,
        language=payload.language,
        framework=payload.framework,
        instruction=payload.instruction,
    )
    if "error" in result:
        return {
            "provider": "groq",
            "mode": mode,
            "error": result["error"],
            "hint": result.get("hint"),
            "issues": local_python_hint(payload.code, payload.filename),
            "ai_available": False,
        }

    result.setdefault("issues", [])
    result.setdefault("improvements", [])
    result.setdefault("fixed_code", None)
    result.update({"provider": "groq", "mode": mode, "ai_available": True})
    return result


@router.post("/repo")
async def debug_repo(payload: RepoDebugRequest):
    mode = payload.mode if payload.mode in ALLOWED_REPO_MODES else "overview"
    if mode != "generate" and not payload.files:
        raise HTTPException(status_code=422, detail="At least one file is required for this project mode.")

    api_key = (payload.apiKey or os.getenv("GROQ_API_KEY") or os.getenv("GROQ_TOKEN") or "").strip()

    local_issues = []
    for path, content in payload.files.items():
        for hint in local_python_hint(content, path):
            hint["file"] = path
            local_issues.append(hint)

    if not api_key:
        return {
            "provider": "local",
            "mode": mode,
            "ai_available": False,
            "summary": f"Repository has {len(payload.files)} loaded file(s). Configure GROQ_API_KEY for full AI repo analysis and multi-file updates.",
            "architecture": [f"Loaded {len(payload.files)} workspace files."],
            "issues": local_issues,
            "updated_files": {},
        }

    bundle, included = _build_repo_bundle(payload.files)
    repo_label = payload.repo_name or "Workspace Project"
    user_goal = (payload.instruction or "").strip()

    if mode == "overview":
        task_prompt = (
            f"Analyze the entire project '{repo_label}'. Return a valid JSON object with keys: "
            '"summary" (concise project overview), '
            '"architecture" (list of strings describing entry points, tech stack, and module interactions), '
            '"recommendations" (list of high-value project-wide improvements).'
        )
    elif mode == "audit":
        task_prompt = (
            f"Perform a cross-file bug, broken-import, configuration, and security audit across project '{repo_label}'. "
            "Return a valid JSON object with keys: "
            '"summary" (overall audit conclusion), '
            '"issues" (list of objects with "file", "severity", "line", "message"), '
            '"recommendations" (list of actionable fixes).'
        )
    elif mode == "generate":
        idea = user_goal or "Build a clean, full-stack starter web application with FastAPI backend, responsive UI, README, and tests."
        task_prompt = (
            f"Generate a complete, market-ready project '{repo_label}' from this product idea: {idea}\n"
            "Create a clean multi-file folder structure (including backend/app entry point, frontend UI/CSS/JS if applicable, requirements/config, and README.md). "
            "Provide COMPLETE, runnable source code for every generated file (never placeholders or TODO stubs). "
            "Return a valid JSON object with keys: "
            '"summary" (concise description of the generated application), '
            '"architecture" (list of key components and how they connect), '
            '"updated_files" (object mapping relative file path -> complete file content string), '
            '"notes" (list of setup/run instructions).'
        )
    elif mode == "transform":
        extra = f" Specific focus: {user_goal}" if user_goal else ""
        task_prompt = (
            f"Perform a World-Class Transformation across the core source files of project '{repo_label}'.{extra}\n"
            "Elevate UI/UX polish, responsive layout, architecture modularity, input validation, and error handling across the primary source files (do not rewrite raw data/corpus files). "
            "Provide the COMPLETE content for every modified or new source file (up to 6 key files). "
            "Return a valid JSON object with keys: "
            '"summary" (executive summary of the transformation), '
            '"updated_files" (object mapping exact relative file path -> complete file content string), '
            '"notes" (list of highlights and verification steps).'
        )
    elif mode == "improve":
        extra = f" Specific focus: {user_goal}" if user_goal else ""
        task_prompt = (
            f"Improve the overall quality, readability, consistency, and maintainability across project '{repo_label}'.{extra}\n"
            "Refactor duplicate code, strengthen error handling, and clean up structure across primary source files. "
            "Provide the COMPLETE updated content for each modified file. "
            "Return a valid JSON object with keys: "
            '"summary" (what was improved across the project), '
            '"updated_files" (object mapping exact relative file path -> complete updated file content string), '
            '"notes" (list of follow-up notes).'
        )
    elif mode == "fix":
        extra = f" Specific issue reported: {user_goal}" if user_goal else ""
        task_prompt = (
            f"Find and fix all cross-file bugs, broken imports, syntax errors, and runtime edge cases across project '{repo_label}'.{extra}\n"
            "Provide the COMPLETE fixed content for each modified file. "
            "Return a valid JSON object with keys: "
            '"summary" (what bugs were fixed), '
            '"issues" (list of fixed issues with "file", "severity", "line", "message"), '
            '"updated_files" (object mapping exact relative file path -> complete fixed file content string).'
        )
    else:
        goal = user_goal or "Improve cross-file consistency, error handling, and code quality across the project."
        task_prompt = (
            f"Apply a coordinated multi-file update to project '{repo_label}' for this goal: {goal}\n"
            "Only include files that genuinely need changes (or new files required by the goal), and provide the COMPLETE content for each file. "
            "Return a valid JSON object with keys: "
            '"summary" (what was changed across the project), '
            '"updated_files" (object mapping exact relative file path -> complete file content string), '
            '"notes" (list of follow-up verification notes).'
        )

    session = _session()
    try:
        model = resolve_model(session, api_key, configured=GROQ_MODEL or None)

        def _post_repo(bundle_text: str, max_tokens: int = 4096):
            req_body = {
                "model": model,
                "messages": [
                    {
                        "role": "system",
                        "content": "You are a principal software architect generating and upgrading multi-file repositories. Always respond with valid JSON only.",
                    },
                    {"role": "user", "content": f"{task_prompt}\n\n{bundle_text}"},
                ],
                "temperature": 0.2 if mode == "generate" else 0.15,
                "max_tokens": max_tokens,
            }
            resp = session.post(
                GROQ_URL,
                headers={"Authorization": f"Bearer {api_key}", "Content-Type": "application/json"},
                json=req_body,
                timeout=90,
            )
            if resp.status_code == 404:
                invalidate_model_cache()
                discovered = resolve_model(session, api_key, configured=None, force_refresh=True)
                if discovered and discovered != req_body["model"]:
                    req_body["model"] = discovered
                    resp = session.post(
                        GROQ_URL,
                        headers={"Authorization": f"Bearer {api_key}", "Content-Type": "application/json"},
                        json=req_body,
                        timeout=90,
                    )
            return resp

        res = _post_repo(bundle, max_tokens=4096)

        # Automatic compact retry if Groq returns HTTP 413 (Request Entity / TPM Too Large)
        if res.status_code == 413:
            compact_bundle, included = _build_repo_bundle(
                payload.files,
                max_total_chars=6_500,
                per_file_cap=1_800,
                max_files_included=4,
            )
            res = _post_repo(compact_bundle, max_tokens=3000)

        if not res.ok:
            return {
                "provider": "groq",
                "mode": mode,
                "ai_available": False,
                "error": f"AI provider returned HTTP {res.status_code}.",
                "issues": local_issues,
                "updated_files": {},
            }

        raw_content = res.json()["choices"][0]["message"]["content"]
        parsed = _parse_json_object(raw_content)

        raw_updates = parsed.get("updated_files") if isinstance(parsed.get("updated_files"), dict) else {}
        allow_new_files = mode in {"generate", "transform", "update", "improve"}
        valid_updates: dict[str, str] = {}
        for raw_path, code in raw_updates.items():
            clean_path = _clean_rel_path(str(raw_path))
            if not clean_path or not isinstance(code, str) or not code.strip():
                continue
            if clean_path in payload.files:
                if code.strip() != payload.files[clean_path].strip():
                    valid_updates[clean_path] = code
            elif allow_new_files:
                valid_updates[clean_path] = code

        ai_issues = parsed.get("issues") if isinstance(parsed.get("issues"), list) else []
        merged_issues = local_issues + [i for i in ai_issues if isinstance(i, dict)]

        return {
            "provider": "groq",
            "mode": mode,
            "ai_available": True,
            "analyzed_files": included,
            "summary": parsed.get("summary") or f"Completed project {mode}.",
            "architecture": parsed.get("architecture") if isinstance(parsed.get("architecture"), list) else [],
            "recommendations": parsed.get("recommendations") if isinstance(parsed.get("recommendations"), list) else [],
            "notes": parsed.get("notes") if isinstance(parsed.get("notes"), list) else [],
            "issues": merged_issues,
            "updated_files": valid_updates,
        }
    except requests.RequestException:
        return {
            "provider": "groq",
            "mode": mode,
            "ai_available": False,
            "error": "AI project request timed out or failed.",
            "issues": local_issues,
            "updated_files": {},
        }


@router.get("/status")
async def debug_status():
    configured = bool(os.getenv("GROQ_API_KEY") or os.getenv("GROQ_TOKEN"))
    return {
        "provider": "groq",
        "configured": configured,
        "model": os.getenv("GROQ_MODEL") or "auto-discover",
    }
