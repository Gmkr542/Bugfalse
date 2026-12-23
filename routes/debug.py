import json
import os
import re
from typing import Any

import requests
from fastapi import APIRouter, HTTPException
from pydantic import BaseModel, Field

from config import GEMINI_API_KEY, GEMINI_URL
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
    max_total_chars: int = 18_000,
    per_file_cap: int = 4_000,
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


def _recover_truncated_updates(raw_text: str) -> dict[str, str]:
    """Recover any complete file entries inside `"updated_files": { ... }` if output truncated at max_tokens."""
    marker = re.search(r'"updated_files"\s*:\s*\{', raw_text)
    if not marker:
        return {}
    pos = marker.end()
    n = len(raw_text)
    recovered: dict[str, str] = {}

    def _read_json_string(idx: int) -> tuple[str | None, int]:
        while idx < n and raw_text[idx] in " \t\r\n,":
            idx += 1
        if idx >= n or raw_text[idx] != '"':
            return None, idx
        end = idx + 1
        while end < n:
            ch = raw_text[end]
            if ch == "\\":
                end += 2
                continue
            if ch == '"':
                try:
                    val = json.loads(raw_text[idx:end + 1])
                    return val, end + 1
                except Exception:
                    return None, end + 1
            end += 1
        return None, n

    while pos < n:
        key, pos = _read_json_string(pos)
        if key is None:
            break
        while pos < n and raw_text[pos] in " \t\r\n:":
            pos += 1
        val, pos = _read_json_string(pos)
        if val is None:
            break
        recovered[key] = val
        while pos < n and raw_text[pos] in " \t\r\n,":
            pos += 1
        if pos < n and raw_text[pos] == "}":
            break
    return recovered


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

    summary_match = re.search(r'"summary"\s*:\s*("(?:\\.|[^"\\])*")', cleaned)
    summary = "Completed partial project update."
    if summary_match:
        try:
            summary = json.loads(summary_match.group(1))
        except Exception:
            pass
    partial_files = _recover_truncated_updates(cleaned)
    if partial_files:
        return {"summary": summary, "updated_files": partial_files}
    return {"summary": cleaned}


def _call_llm_json(
    system_prompt: str,
    user_prompt: str,
    groq_key: str,
    gemini_key: str,
    max_tokens: int = 4096,
    temperature: float = 0.15,
) -> tuple[dict[str, Any] | None, str | None, str]:
    """Call Gemini (1M context) when configured, or Groq with automatic 404/413 recovery."""
    if gemini_key:
        try:
            gem_sess = requests.Session()
            res = gem_sess.post(
                f"{GEMINI_URL}?key={gemini_key}",
                json={
                    "contents": [{"parts": [{"text": f"{system_prompt}\n\n{user_prompt}"}]}],
                    "generationConfig": {
                        "temperature": temperature,
                        "maxOutputTokens": max(8192, max_tokens),
                        "responseMimeType": "application/json",
                    },
                },
                timeout=90,
            )
            if res.ok:
                data = res.json()
                raw_text = data["candidates"][0]["content"]["parts"][0]["text"]
                return _parse_json_object(raw_text), None, "gemini"
        except Exception:
            if not groq_key:
                return None, "Gemini project request failed.", "gemini"

    if not groq_key:
        return None, "No AI API key configured.", "local"

    session = _session()
    try:
        model = resolve_model(session, groq_key, configured=GROQ_MODEL or None)
        req_body = {
            "model": model,
            "messages": [
                {"role": "system", "content": system_prompt},
                {"role": "user", "content": user_prompt},
            ],
            "temperature": temperature,
            "max_tokens": max_tokens,
        }
        res = session.post(
            GROQ_URL,
            headers={"Authorization": f"Bearer {groq_key}", "Content-Type": "application/json"},
            json=req_body,
            timeout=90,
        )
        if res.status_code == 404:
            invalidate_model_cache()
            discovered = resolve_model(session, groq_key, configured=None, force_refresh=True)
            if discovered and discovered != req_body["model"]:
                req_body["model"] = discovered
                res = session.post(
                    GROQ_URL,
                    headers={"Authorization": f"Bearer {groq_key}", "Content-Type": "application/json"},
                    json=req_body,
                    timeout=90,
                )
        if not res.ok:
            return None, f"HTTP {res.status_code}", "groq"

        raw_content = res.json()["choices"][0]["message"]["content"]
        return _parse_json_object(raw_content), None, "groq"
    except requests.RequestException:
        return None, "AI request timed out or failed.", "groq"


@router.post("/")
async def debug(payload: DebugRequest):
    if not payload.code.strip():
        raise HTTPException(status_code=422, detail="Field 'code' must not be empty.")
    mode = payload.mode if payload.mode in ALLOWED_MODES else "analyze"
    api_key = (payload.apiKey or os.getenv("GROQ_API_KEY") or os.getenv("GROQ_TOKEN") or "").strip()

    gemini_key = os.getenv("GEMINI_API_KEY", "").strip() or GEMINI_API_KEY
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
            "improvements": ["Configure GROQ_API_KEY or GEMINI_API_KEY in environment to enable AI fixes and updates."],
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

    groq_key = (payload.apiKey or os.getenv("GROQ_API_KEY") or os.getenv("GROQ_TOKEN") or "").strip()
    gemini_key = (os.getenv("GEMINI_API_KEY", "").strip() or GEMINI_API_KEY).strip()

    local_issues = []
    for path, content in payload.files.items():
        for hint in local_python_hint(content, path):
            hint["file"] = path
            local_issues.append(hint)

    if not groq_key and not gemini_key:
        return {
            "provider": "local",
            "mode": mode,
            "ai_available": False,
            "summary": f"Repository has {len(payload.files)} loaded file(s). Configure GROQ_API_KEY or GEMINI_API_KEY for full AI repo analysis and multi-file updates.",
            "architecture": [f"Loaded {len(payload.files)} workspace files."],
            "issues": local_issues,
            "updated_files": {},
        }

    repo_label = payload.repo_name or "Workspace Project"
    user_goal = (payload.instruction or "").strip()
    sys_prompt = "You are a principal software architect generating and upgrading multi-file repositories. Always respond with valid JSON only."

    if mode in {"transform", "improve", "update", "generate"}:
        bundle, included = _build_repo_bundle(
            payload.files,
            max_total_chars=24_000 if gemini_key else 12_000,
            per_file_cap=5_000 if gemini_key else 2_500,
            max_files_included=10 if gemini_key else 6,
        )
        if mode == "generate":
            idea = user_goal or "Build a clean, market-ready full-stack web application with FastAPI backend, responsive UI, README, and tests."
            plan_prompt = (
                f"Plan a complete, market-ready project '{repo_label}' from this idea: {idea}\n"
                "Select 4 to 6 essential files to create. Return ONLY valid JSON with keys:\n"
                '- "summary": concise description of the application\n'
                '- "architecture": list of key modules and how they connect\n'
                '- "shared_contract": concise design tokens, CSS classes, HTML element IDs, and API routes that all files must share\n'
                '- "target_files": ordered list of 4 to 6 relative file paths to generate'
            )
        else:
            mode_desc = {
                "transform": "World-Class Transformation (elevate UI/UX polish, responsive layout, modularity, validation, and error handling)",
                "improve": "Overall Project Improvement (refactor duplicate code, strengthen error handling, and clean structure)",
                "update": f"Coordinated Project Update ({user_goal or 'improve cross-file consistency and error handling'})",
            }[mode]
            focus = f" Specific focus: {user_goal}" if (user_goal and mode != "update") else ""
            plan_prompt = (
                f"Plan a {mode_desc} for project '{repo_label}'.{focus}\n"
                "Do not touch raw data/corpus files (.txt, .csv, data/). Pick the 3 to 4 highest-impact source files to update (or add).\n"
                "Return ONLY valid JSON with keys:\n"
                '- "summary": executive summary of the planned transformation\n'
                '- "architecture": list of architectural highlights\n'
                '- "shared_contract": exact CSS variables/classes, HTML element IDs, and JS/API interfaces all updated files must share\n'
                f'- "target_files": ordered list of 3 to 4 relative file paths to update\n\n{bundle}'
            )

        plan_data, plan_err, provider_used = _call_llm_json(
            sys_prompt,
            plan_prompt,
            groq_key=groq_key,
            gemini_key=gemini_key,
            max_tokens=1500,
            temperature=0.15,
        )
        if plan_err == "HTTP 413" and groq_key:
            compact_bundle, included = _build_repo_bundle(payload.files, max_total_chars=5_500, per_file_cap=1_400, max_files_included=4)
            plan_prompt_compact = plan_prompt.split("\n\nREPOSITORY FILE MANIFEST:")[0] + f"\n\n{compact_bundle}"
            plan_data, plan_err, provider_used = _call_llm_json(
                sys_prompt,
                plan_prompt_compact,
                groq_key=groq_key,
                gemini_key="",
                max_tokens=1200,
                temperature=0.15,
            )

        if plan_err or not isinstance(plan_data, dict):
            return {
                "provider": provider_used,
                "mode": mode,
                "ai_available": False,
                "error": f"AI provider returned {plan_err or 'an invalid plan'}.",
                "issues": local_issues,
                "updated_files": {},
            }

        raw_targets = plan_data.get("target_files") if isinstance(plan_data.get("target_files"), list) else []
        targets = [_clean_rel_path(str(p)) for p in raw_targets if _clean_rel_path(str(p)) and not _is_data_or_corpus_file(str(p))][:4]
        if not targets and included:
            targets = [p for p in included if not _is_data_or_corpus_file(p)][:3]

        shared_contract = str(plan_data.get("shared_contract") or "")
        summary_text = str(plan_data.get("summary") or f"Completed project {mode}.")
        arch_list = plan_data.get("architecture") if isinstance(plan_data.get("architecture"), list) else []

        valid_updates: dict[str, str] = {}
        for target_path in targets:
            existing_code = payload.files.get(target_path, "")
            existing_snippet = existing_code[:12_000] if existing_code else "(new file to create)"
            file_prompt = (
                f"Project: {repo_label} | Mode: {mode}\n"
                f"Goal Summary: {summary_text}\n"
                + (f"User Instruction: {user_goal}\n" if user_goal else "")
                + (f"Shared Cross-File Contract (strictly match IDs, classes, routes & imports):\n{shared_contract}\n\n" if shared_contract else "")
                + f"Target File: {target_path}\n"
                + f"Current File Content:\n```\n{existing_snippet}\n```\n\n"
                + "Return ONLY a valid JSON object with a single key \"content\" containing the COMPLETE, runnable updated source code for this file (no placeholders or truncation)."
            )
            file_res, file_err, _ = _call_llm_json(
                sys_prompt,
                file_prompt,
                groq_key=groq_key,
                gemini_key=gemini_key,
                max_tokens=4096,
                temperature=0.15,
            )
            if not file_err and isinstance(file_res, dict):
                new_code = file_res.get("content") or file_res.get("fixed_code")
                if isinstance(new_code, str) and new_code.strip():
                    if target_path not in payload.files or new_code.strip() != existing_code.strip():
                        valid_updates[target_path] = new_code

        return {
            "provider": provider_used,
            "mode": mode,
            "ai_available": True,
            "analyzed_files": targets or included,
            "summary": summary_text,
            "architecture": arch_list,
            "recommendations": [],
            "notes": [f"Updated {len(valid_updates)} file(s) across {repo_label} via multi-pass generation."],
            "issues": local_issues,
            "updated_files": valid_updates,
        }

    bundle, included = _build_repo_bundle(
        payload.files,
        max_total_chars=24_000 if gemini_key else 14_000,
        per_file_cap=5_000 if gemini_key else 3_000,
        max_files_included=10 if gemini_key else 6,
    )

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
    else:
        extra = f" Specific issue reported: {user_goal}" if user_goal else ""
        task_prompt = (
            f"Find and fix cross-file bugs, broken imports, syntax errors, and runtime edge cases across project '{repo_label}'.{extra}\n"
            "Provide the COMPLETE fixed content for up to 3 modified files. "
            "Return a valid JSON object with keys: "
            '"summary" (what bugs were fixed), '
            '"issues" (list of fixed issues with "file", "severity", "line", "message"), '
            '"updated_files" (object mapping exact relative file path -> complete fixed file content string).'
        )

    parsed, err, provider_used = _call_llm_json(
        sys_prompt,
        f"{task_prompt}\n\n{bundle}",
        groq_key=groq_key,
        gemini_key=gemini_key,
        max_tokens=4096,
        temperature=0.15,
    )
    if err == "HTTP 413" and groq_key:
        compact_bundle, included = _build_repo_bundle(payload.files, max_total_chars=6_000, per_file_cap=1_600, max_files_included=4)
        parsed, err, provider_used = _call_llm_json(
            sys_prompt,
            f"{task_prompt}\n\n{compact_bundle}",
            groq_key=groq_key,
            gemini_key="",
            max_tokens=3000,
            temperature=0.15,
        )

    if err or not isinstance(parsed, dict):
        return {
            "provider": provider_used,
            "mode": mode,
            "ai_available": False,
            "error": f"AI provider returned {err or 'an invalid response'}.",
            "issues": local_issues,
            "updated_files": {},
        }

    raw_updates = parsed.get("updated_files") if isinstance(parsed.get("updated_files"), dict) else {}
    valid_updates = {
        _clean_rel_path(str(path)): str(code)
        for path, code in raw_updates.items()
        if _clean_rel_path(str(path)) in payload.files
        and isinstance(code, str)
        and code.strip()
        and code.strip() != payload.files[_clean_rel_path(str(path))].strip()
    }

    ai_issues = parsed.get("issues") if isinstance(parsed.get("issues"), list) else []
    merged_issues = local_issues + [i for i in ai_issues if isinstance(i, dict)]

    return {
        "provider": provider_used,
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


@router.get("/status")
async def debug_status():
    configured = bool(os.getenv("GROQ_API_KEY") or os.getenv("GROQ_TOKEN") or os.getenv("GEMINI_API_KEY"))
    return {
        "provider": "gemini+groq" if os.getenv("GEMINI_API_KEY") else "groq",
        "configured": configured,
        "model": os.getenv("GROQ_MODEL") or "auto-discover",
    }
