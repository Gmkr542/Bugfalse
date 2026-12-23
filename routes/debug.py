import json
import os
import re
import time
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
)

router = APIRouter()
MAX_CODE_CHARS = 100_000
ALLOWED_MODES = {"analyze", "fix", "improve", "update", "refactor", "optimize", "security", "tests", "custom"}
ALLOWED_REPO_MODES = {"overview", "audit", "update", "improve", "transform", "fix", "generate"}

_DATA_EXTENSIONS = {".txt", ".csv", ".tsv", ".sql", ".log", ".ndjson"}
_DATA_DIR_PREFIXES = ("data/", "datasets/", "corpus/", "dictionaries/", "logs/")
_GROQ_MODELS_CACHE: dict[str, Any] = {"models": [], "expires": 0.0}


class DebugRequest(BaseModel):
    code: str = Field(..., min_length=1, max_length=MAX_CODE_CHARS)
    filename: str = Field(default="main.py", max_length=160)
    language: str | None = None
    framework: str | None = None
    mode: str = "analyze"
    instruction: str | None = Field(default=None, max_length=3000)
    apiKey: str | None = None
    geminiKey: str | None = None


class RepoDebugRequest(BaseModel):
    files: dict[str, str] = Field(default_factory=dict)
    mode: str = Field(default="overview")
    instruction: str | None = Field(default=None, max_length=3000)
    repo_name: str | None = Field(default=None, max_length=200)
    apiKey: str | None = None
    geminiKey: str | None = None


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
    max_total_chars: int = 8_500,
    per_file_cap: int = 1_800,
    max_files_included: int = 6,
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
        tag = " [data omitted]" if _is_data_or_corpus_file(path) else ""
        manifest_lines.append(f"- {path} ({len(content)} chars){tag}")

    manifest_block = "REPOSITORY FILE MANIFEST:\n" + "\n".join(manifest_lines[:50])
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
        cleaned = re.sub(r"^```(?:json|[a-zA-Z0-9_-]+)?\s*|\s*```$", "", cleaned, flags=re.IGNORECASE | re.DOTALL).strip()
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
    content_match = re.search(r'"(?:content|fixed_code|updated_code|code)"\s*:\s*"((?:\\.|[^"\\])*)', cleaned)
    if content_match:
        try:
            decoded = json.loads('"' + content_match.group(1) + '"')
            if decoded.strip():
                return {"content": decoded}
        except Exception:
            pass
    return {"summary": cleaned}


def _extract_file_code(file_res: dict[str, Any], raw_fallback: str = "") -> str:
    for key in ("content", "fixed_code", "updated_code", "code", "source"):
        val = file_res.get(key)
        if isinstance(val, str) and val.strip():
            return val
    text = (raw_fallback or file_res.get("summary") or "").strip()
    if text.startswith("```"):
        text = re.sub(r"^```[a-zA-Z0-9_-]*\s*|\s*```$", "", text, flags=re.DOTALL).strip()
    if text and not text.startswith("{") and len(text) > 25:
        return text
    return ""


def _get_groq_model_pool(session, token: str) -> list[str]:
    """Return Groq chat models ordered by highest free-tier TPM quota first."""
    now = time.time()
    if _GROQ_MODELS_CACHE["models"] and _GROQ_MODELS_CACHE["expires"] > now:
        live_ids = list(_GROQ_MODELS_CACHE["models"])
    else:
        live_ids = []
        try:
            res = session.get(
                "https://api.groq.com/openai/v1/models",
                headers={"Authorization": f"Bearer {token}"},
                timeout=15,
            )
            if res.ok:
                live_ids = [
                    str(m["id"])
                    for m in res.json().get("data", [])
                    if isinstance(m, dict) and m.get("id")
                ]
                _GROQ_MODELS_CACHE.update(models=live_ids, expires=now + 600)
        except Exception:
            pass

    # Models with higher free-tier TPM (15K-30K TPM) first; low-TPM models (8K TPM) last
    high_tpm_preferred = [
        "llama-3.1-8b-instant",
        "meta-llama/llama-4-scout-17b-16e-instruct",
        "llama-4-scout-17b-16e-instruct",
        "meta-llama/llama-4-maverick-17b-128e-instruct",
        "llama-4-maverick-17b-128e-instruct",
        "llama-3.3-70b-versatile",
        "qwen/qwen3-32b",
        "gemma2-9b-it",
        "moonshotai/kimi-k2-instruct",
        "openai/gpt-oss-20b",
        "openai/gpt-oss-120b",
    ]
    pool: list[str] = []
    for m in high_tpm_preferred:
        if (not live_ids or m in live_ids) and m not in pool:
            pool.append(m)
    for mid in live_ids:
        low = mid.lower()
        if mid in pool or any(x in low for x in ("embed", "whisper", "guard", "tts", "speech", "safeguard")):
            continue
        if any(x in low for x in ("llama", "qwen", "kimi", "mixtral", "gemma", "gpt-oss")):
            pool.append(mid)
    if GROQ_MODEL and GROQ_MODEL not in pool:
        pool.append(GROQ_MODEL)
    return pool or ["llama-3.1-8b-instant", "llama-3.3-70b-versatile"]


def _parse_retry_wait(detail: str, retry_header: str | None) -> float:
    if retry_header:
        try:
            return min(8.0, max(1.0, float(retry_header)))
        except ValueError:
            pass
    m = re.search(r"try again in\s+([0-9.]+)\s*s", detail, flags=re.IGNORECASE)
    if m:
        try:
            return min(8.0, max(1.0, float(m.group(1)) + 0.5))
        except ValueError:
            pass
    return 0.0


def _call_llm_json(
    system_prompt: str,
    user_prompt: str,
    groq_key: str,
    gemini_key: str,
    max_tokens: int = 2400,
    temperature: float = 0.15,
    start_offset: int = 0,
) -> tuple[dict[str, Any] | None, str | None, str, str]:
    """Use Gemini (1M context) if configured, else rotate across Groq model TPM buckets with smart retry."""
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
                return _parse_json_object(raw_text), None, "gemini", raw_text
        except Exception:
            if not groq_key:
                return None, "Gemini project request failed.", "gemini", ""

    if not groq_key:
        return None, "No AI API key configured.", "local", ""

    session = _session()
    pool = _get_groq_model_pool(session, groq_key)
    if start_offset and len(pool) > 1:
        shift = start_offset % len(pool)
        pool = pool[shift:] + pool[:shift]

    last_err = "HTTP 429"
    shortest_wait = 0.0

    for pass_num in range(2):
        if pass_num == 1:
            if shortest_wait > 0:
                time.sleep(shortest_wait)
            else:
                break

        for model in pool:
            req_body: dict[str, Any] = {
                "model": model,
                "messages": [
                    {"role": "system", "content": system_prompt},
                    {"role": "user", "content": user_prompt},
                ],
                "temperature": temperature,
                "max_tokens": max_tokens,
                "response_format": {"type": "json_object"},
            }
            try:
                res = session.post(
                    GROQ_URL,
                    headers={"Authorization": f"Bearer {groq_key}", "Content-Type": "application/json"},
                    json=req_body,
                    timeout=90,
                )
                if res.status_code == 400 and "response_format" in req_body:
                    req_body.pop("response_format", None)
                    res = session.post(
                        GROQ_URL,
                        headers={"Authorization": f"Bearer {groq_key}", "Content-Type": "application/json"},
                        json=req_body,
                        timeout=90,
                    )

                if res.status_code in (404, 413, 429, 500, 502, 503):
                    detail = ""
                    try:
                        detail = res.json().get("error", {}).get("message", "")[:140]
                    except Exception:
                        detail = res.text[:140]
                    last_err = f"HTTP {res.status_code}" + (f" ({detail})" if detail else "")
                    if res.status_code == 429:
                        w = _parse_retry_wait(detail, res.headers.get("retry-after"))
                        if w > 0 and (shortest_wait == 0.0 or w < shortest_wait):
                            shortest_wait = w
                    continue

                if not res.ok:
                    return None, f"HTTP {res.status_code}", "groq", ""

                data = res.json()
                msg = (data.get("choices") or [{}])[0].get("message") or {}
                raw_content = (msg.get("content") or msg.get("reasoning_content") or "").strip()
                if not raw_content:
                    last_err = f"empty response from {model}"
                    continue
                return _parse_json_object(raw_content), None, f"groq ({model})", raw_content
            except requests.RequestException:
                last_err = "AI request timed out or failed."
                continue

    return None, last_err, "groq", ""


def _resolve_target_path(raw_target: str, existing_files: dict[str, str], allow_new: bool) -> str:
    clean = _clean_rel_path(raw_target)
    if not clean or _is_data_or_corpus_file(clean):
        return ""
    if clean in existing_files:
        return clean
    base = clean.split("/")[-1].lower()
    matches = [p for p in existing_files if p.split("/")[-1].lower() == base and not _is_data_or_corpus_file(p)]
    if len(matches) == 1:
        return matches[0]
    return clean if allow_new else ""


@router.post("/")
async def debug(payload: DebugRequest):
    if not payload.code.strip():
        raise HTTPException(status_code=422, detail="Field 'code' must not be empty.")
    mode = payload.mode if payload.mode in ALLOWED_MODES else "analyze"
    api_key = (payload.apiKey or os.getenv("GROQ_API_KEY") or os.getenv("GROQ_TOKEN") or "").strip()
    gemini_key = (payload.geminiKey or os.getenv("GEMINI_API_KEY") or GEMINI_API_KEY or "").strip()
    gate_findings = pre_llm_deterministic_gate({payload.filename: payload.code})
    secret_hits = [g for g in gate_findings if g.get("kind") == "potential-secret"]
    if secret_hits:
        return {
            "provider": "pre-llm-gate",
            "mode": mode,
            "ai_available": bool(api_key or gemini_key),
            "error": f"Blocked before LLM call: {secret_hits[0]['message']} in {payload.filename}.",
            "issues": [{"severity": "error", "type": "SecretLeakRisk", "line": 1, "message": secret_hits[0]["message"]}],
            "fixed_code": None,
        }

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
            "improvements": ["Configure GROQ_API_KEY or GEMINI_API_KEY in environment or AI -> Settings."],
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
    gemini_key = (payload.geminiKey or os.getenv("GEMINI_API_KEY") or GEMINI_API_KEY or "").strip()

    gate_findings = pre_llm_deterministic_gate(payload.files)
    secret_hits = [g for g in gate_findings if g.get("kind") == "potential-secret"]
    if secret_hits:
        return {
            "provider": "pre-llm-gate",
            "mode": mode,
            "ai_available": bool(groq_key or gemini_key),
            "error": f"Blocked before LLM call: {secret_hits[0]['message']} in {secret_hits[0]['path']}.",
            "issues": [{"file": s["path"], "severity": "error", "line": 1, "message": s["message"]} for s in secret_hits],
            "updated_files": {},
            "skipped_files": list(payload.files.keys()),
            "rate_limited": 0,
        }

    path_filter = filter_protected_paths(list(payload.files.keys()))
    protected_skipped = path_filter["skipped"]
    working_files = {p: c for p, c in payload.files.items() if p not in set(protected_skipped)}

    local_issues = []
    for path, content in working_files.items():
        for hint in local_python_hint(content, path):
            hint["file"] = path
            local_issues.append(hint)

    if not groq_key and not gemini_key:
        return {
            "provider": "local",
            "mode": mode,
            "ai_available": False,
            "summary": f"Repository has {len(payload.files)} loaded file(s). Configure GROQ_API_KEY or GEMINI_API_KEY in AI -> Settings.",
            "architecture": [f"Loaded {len(payload.files)} workspace files."],
            "issues": local_issues,
            "updated_files": {},
        }

    repo_label = payload.repo_name or "Workspace Project"
    user_goal = (payload.instruction or "").strip()
    sys_prompt = "You are a principal software architect generating and upgrading multi-file repositories. Always respond with valid JSON only."

    # ── Multi-Pass File-by-File Execution with Per-File Model Rotation ──
    if mode in {"transform", "improve", "update", "generate"}:
        bundle, included = _build_repo_bundle(
            working_files,
            max_total_chars=24_000 if gemini_key else 7_500,
            per_file_cap=5_000 if gemini_key else 1_600,
            max_files_included=10 if gemini_key else 6,
        )
        candidate_list = ", ".join(included[:10]) if included else "(new files)"

        if mode == "generate":
            idea = user_goal or "Build a clean, market-ready full-stack web application with FastAPI backend, responsive UI, README, and tests."
            plan_prompt = (
                f"Plan a complete, market-ready project '{repo_label}' from this idea: {idea}\n"
                "Select 4 essential files to create. Return ONLY valid JSON with keys:\n"
                '- "summary": concise description of the application\n'
                '- "architecture": list of key modules and how they connect\n'
                '- "shared_contract": concise design tokens, CSS classes, HTML element IDs, and API routes that all files must share\n'
                '- "target_files": ordered list of 4 exact relative file paths to generate'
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
                f"Available primary source files: [{candidate_list}].\n"
                "Do NOT modify raw data/corpus files (.txt, .csv, data/). Pick the 3 highest-impact source files from the available list.\n"
                "Return ONLY valid JSON with keys:\n"
                '- "summary": executive summary of the planned transformation\n'
                '- "architecture": list of architectural highlights\n'
                '- "shared_contract": exact CSS variables/classes, HTML element IDs, and JS/API interfaces all updated files must share\n'
                '- "target_files": ordered list of 3 exact relative file paths from the manifest to update\n\n'
                f"{bundle}"
            )

        plan_data, plan_err, provider_used, _ = _call_llm_json(
            sys_prompt,
            plan_prompt,
            groq_key=groq_key,
            gemini_key=gemini_key,
            max_tokens=1000,
            temperature=0.15,
            start_offset=0,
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
        allow_new = mode in {"generate", "update"}
        targets: list[str] = []
        for raw_t in raw_targets:
            resolved = _resolve_target_path(str(raw_t), payload.files, allow_new=allow_new)
            if resolved and resolved not in targets:
                targets.append(resolved)
        targets = targets[:3]

        if not targets and included:
            targets = [p for p in included if not _is_data_or_corpus_file(p)][:3]

        shared_contract = str(plan_data.get("shared_contract") or "")
        summary_text = str(plan_data.get("summary") or f"Completed project {mode}.")
        arch_list = plan_data.get("architecture") if isinstance(plan_data.get("architecture"), list) else []

        valid_updates: dict[str, str] = {}
        file_notes: list[str] = []

        for idx, target_path in enumerate(targets):
            existing_code = payload.files.get(target_path, "")
            existing_snippet = existing_code[:3_600] if existing_code else "(new file to create)"
            file_prompt = (
                f"Project: {repo_label} | Mode: {mode}\n"
                f"Goal Summary: {summary_text}\n"
                + (f"User Instruction: {user_goal}\n" if user_goal else "")
                + (f"Shared Cross-File Contract (strictly match IDs, classes, routes & imports):\n{shared_contract[:1200]}\n\n" if shared_contract else "")
                + f"Target File: {target_path}\n"
                + f"Current File Content:\n```\n{existing_snippet}\n```\n\n"
                + 'Return ONLY a valid JSON object with a single key "content" containing the COMPLETE, runnable updated source code for this file (concise, self-contained, and free of placeholder stubs).'
            )
            file_res, file_err, used_model, raw_file_text = _call_llm_json(
                sys_prompt,
                file_prompt,
                groq_key=groq_key,
                gemini_key=gemini_key,
                max_tokens=2400,
                temperature=0.15,
                start_offset=idx + 1,
            )
            if file_err:
                file_notes.append(f"Skipped {target_path}: {file_err}")
                continue
            if isinstance(file_res, dict):
                new_code = _extract_file_code(file_res, raw_file_text)
                if new_code:
                    if target_path not in payload.files or new_code.strip() != existing_code.strip():
                        valid_updates[target_path] = new_code
                        file_notes.append(f"Updated {target_path} via {used_model}")
                else:
                    file_notes.append(f"Skipped {target_path}: no code returned by model.")

        skipped_list = list(protected_skipped) + [
            n.split(":", 1)[0].replace("Skipped ", "").strip()
            for n in file_notes
            if n.startswith("Skipped ")
        ]
        rate_limited_cnt = sum(1 for n in file_notes if "429" in n)
        return {
            "provider": provider_used,
            "mode": mode,
            "ai_available": True,
            "analyzed_files": targets or included,
            "summary": summary_text,
            "architecture": arch_list,
            "recommendations": [],
            "notes": file_notes or [f"Updated {len(valid_updates)} file(s) across {repo_label}."],
            "issues": local_issues,
            "updated_files": valid_updates,
            "skipped_files": skipped_list,
            "rate_limited": rate_limited_cnt,
        }

    # ── Single-Pass Analysis Modes (overview / audit / fix) ──
    bundle, included = _build_repo_bundle(
        working_files,
        max_total_chars=24_000 if gemini_key else 8_500,
        per_file_cap=5_000 if gemini_key else 1_800,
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

    parsed, err, provider_used, _ = _call_llm_json(
        sys_prompt,
        f"{task_prompt}\n\n{bundle}",
        groq_key=groq_key,
        gemini_key=gemini_key,
        max_tokens=2800,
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
        "skipped_files": list(protected_skipped),
        "rate_limited": 0,
    }


@router.get("/status")
async def debug_status():
    configured = bool(os.getenv("GROQ_API_KEY") or os.getenv("GROQ_TOKEN") or os.getenv("GEMINI_API_KEY"))
    return {
        "provider": "gemini+groq" if os.getenv("GEMINI_API_KEY") else "groq",
        "configured": configured,
        "model": os.getenv("GROQ_MODEL") or "auto-discover",
    }


def pre_llm_deterministic_gate(files_dict):
    """Quick local syntax/secret/path gate before invoking external LLM providers."""
    findings = []
    if not isinstance(files_dict, dict):
        return findings
    secret_patterns = ("AIza", "sk-", "ghp_", "xoxb-")
    for path, content in files_dict.items():
        if not isinstance(content, str):
            continue
        if path.endswith(".py"):
            try:
                compile(content, path, "exec")
            except SyntaxError as exc:
                findings.append({"path": path, "kind": "python-syntax", "message": str(exc)})
        for pat in secret_patterns:
            if pat in content:
                findings.append({"path": path, "kind": "potential-secret", "message": f"Matched token prefix {pat}"})
    return findings


def filter_protected_paths(paths, protected_names=("README.md",)):
    """Exclude protected docs/localization files from default auto-fix passes."""
    protected_set = {p.lower() for p in protected_names}
    allowed, skipped = [], []
    for p in paths or []:
        base = p.split("/")[-1].lower()
        if base in protected_set:
            skipped.append(p)
        else:
            allowed.append(p)
    return {"allowed": allowed, "skipped": skipped}
