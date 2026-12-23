import base64
import io
import logging
import os
import re
import zipfile
from urllib.parse import urlparse

import requests
from fastapi import APIRouter, HTTPException
from pydantic import BaseModel, Field

logger = logging.getLogger("bugfalse.github")
router = APIRouter()

MAX_IMPORT_FILES = 80
MAX_FILE_BYTES = 250_000
MAX_TOTAL_BYTES = 3_000_000

ALLOWED_EXTENSIONS = {
    ".py", ".js", ".mjs", ".cjs", ".jsx", ".ts", ".tsx",
    ".html", ".htm", ".css", ".scss", ".json", ".md", ".txt",
    ".yaml", ".yml", ".toml", ".ini", ".cfg", ".env.example",
    ".sql", ".sh", ".bash", ".java", ".c", ".h", ".cpp", ".hpp",
    ".cs", ".go", ".rs", ".php", ".rb", ".swift", ".kt", ".kts",
    ".xml", ".svg", ".dockerfile",
}
ALLOWED_FILENAMES = {
    "dockerfile", "makefile", "procfile", "readme", "license",
    "requirements.txt", "package.json", "tsconfig.json", "cargo.toml", "go.mod",
}
SKIP_DIRS = {
    ".git", "node_modules", "__pycache__", ".venv", "venv", "env",
    "dist", "build", ".next", ".nuxt", "target", "vendor", ".pytest_cache",
}


class GitHubImportRequest(BaseModel):
    repo_url: str = Field(..., min_length=3, max_length=500)
    branch: str | None = Field(default=None, max_length=120)
    subpath: str | None = Field(default=None, max_length=250)


def parse_github_url(raw_url: str) -> tuple[str, str, str | None, str | None]:
    cleaned = raw_url.strip().rstrip("/")
    if cleaned.endswith(".git"):
        cleaned = cleaned[:-4]

    if re.fullmatch(r"[A-Za-z0-9_.-]+/[A-Za-z0-9_.-]+", cleaned):
        owner, repo = cleaned.split("/", 1)
        return owner, repo, None, None

    if not cleaned.startswith(("http://", "https://")):
        cleaned = "https://" + cleaned

    parsed = urlparse(cleaned)
    if parsed.netloc.lower() not in {"github.com", "www.github.com"}:
        raise ValueError("Enter a valid github.com URL (e.g., https://github.com/owner/repo) or owner/repo.")

    parts = [p for p in parsed.path.split("/") if p]
    if len(parts) < 2:
        raise ValueError("GitHub URL must include both owner and repository name.")

    owner, repo = parts[0], parts[1]
    if not re.fullmatch(r"[A-Za-z0-9_.-]+", owner) or not re.fullmatch(r"[A-Za-z0-9_.-]+", repo):
        raise ValueError("Invalid GitHub owner or repository name.")

    branch = None
    subpath = None
    if len(parts) >= 4 and parts[2] in {"tree", "blob"}:
        branch = parts[3]
        if len(parts) > 4:
            subpath = "/".join(parts[4:])

    return owner, repo, branch, subpath


def _is_supported_file(path: str) -> bool:
    parts = path.split("/")
    if any(part in SKIP_DIRS or (part.startswith(".") and part not in {".env.example", ".gitignore"}) for part in parts[:-1]):
        return False
    filename = parts[-1].lower()
    if filename in ALLOWED_FILENAMES:
        return True
    _, ext = os.path.splitext(filename)
    return ext in ALLOWED_EXTENSIONS


def _github_headers() -> dict[str, str]:
    headers = {
        "Accept": "application/vnd.github+json",
        "User-Agent": "BugFalse/6.3",
    }
    token = os.getenv("GITHUB_TOKEN") or os.getenv("GH_TOKEN")
    if token:
        headers["Authorization"] = f"Bearer {token}"
    return headers


def _sort_key(path: str):
    priority = {"main.py", "app.py", "index.py", "index.js", "index.ts", "index.html", "package.json", "readme.md"}
    return (0 if path.split("/")[-1].lower() in priority else 1, path.count("/"), path)


@router.post("/import")
def import_github_repo(payload: GitHubImportRequest):
    try:
        owner, repo, url_branch, url_subpath = parse_github_url(payload.repo_url)
    except ValueError as exc:
        raise HTTPException(status_code=422, detail=str(exc))

    branch = (payload.branch or "").strip() or url_branch
    subpath = (payload.subpath or "").strip().strip("/") or url_subpath

    session = requests.Session()
    headers = _github_headers()

    try:
        repo_res = session.get(f"https://api.github.com/repos/{owner}/{repo}", headers=headers, timeout=15)
        if repo_res.status_code == 404:
            raise HTTPException(status_code=404, detail=f"Repository '{owner}/{repo}' not found or is private.")

        if repo_res.status_code == 403:
            # Fallback to direct public codeload archive URL without api.github.com quota
            candidate_branches = [branch] if branch else ["main", "master"]
            zip_res = None
            target_branch = candidate_branches[0]
            for br in candidate_branches:
                direct = session.get(
                    f"https://github.com/{owner}/{repo}/archive/refs/heads/{br}.zip",
                    headers={"User-Agent": "BugFalse/9.0"},
                    timeout=25,
                )
                if direct.ok and getattr(direct, "content", None) and zipfile.is_zipfile(io.BytesIO(direct.content)):
                    zip_res = direct
                    target_branch = br
                    break
            if zip_res is None:
                raise HTTPException(status_code=429, detail="GitHub API rate limit exceeded. Configure GITHUB_TOKEN or retry later.")
        else:
            if not repo_res.ok:
                raise HTTPException(status_code=502, detail=f"GitHub API error ({repo_res.status_code}).")

            default_branch = repo_res.json().get("default_branch") or "main"
            target_branch = branch or default_branch

            zip_res = session.get(
                f"https://api.github.com/repos/{owner}/{repo}/zipball/{target_branch}",
                headers=headers,
                timeout=25,
            )
            if zip_res.status_code == 404:
                raise HTTPException(status_code=404, detail=f"Branch '{target_branch}' not found in '{owner}/{repo}'.")
            if zip_res.status_code == 403:
                direct = session.get(
                    f"https://github.com/{owner}/{repo}/archive/refs/heads/{target_branch}.zip",
                    headers={"User-Agent": "BugFalse/9.0"},
                    timeout=25,
                )
                if direct.ok and getattr(direct, "content", None) and zipfile.is_zipfile(io.BytesIO(direct.content)):
                    zip_res = direct
                else:
                    raise HTTPException(status_code=429, detail="GitHub API rate limit exceeded while downloading archive.")

        if zip_res.ok and getattr(zip_res, "content", None) and zipfile.is_zipfile(io.BytesIO(zip_res.content)):
            imported_files: dict[str, str] = {}
            total_bytes = 0
            skipped_count = 0
            with zipfile.ZipFile(io.BytesIO(zip_res.content)) as zf:
                entries = []
                for info in zf.infolist():
                    if info.is_dir() or "/" not in info.filename:
                        continue
                    rel_path = _clean_repo_path(info.filename.split("/", 1)[1])
                    if not rel_path:
                        continue
                    if subpath and not (rel_path == subpath or rel_path.startswith(subpath + "/")):
                        continue
                    if info.file_size > MAX_FILE_BYTES or not _is_supported_file(rel_path):
                        continue
                    entries.append((rel_path, info))

                if not entries:
                    raise HTTPException(status_code=404, detail="No supported source files found in the repository.")

                entries.sort(key=lambda item: _sort_key(item[0]))
                for rel_path, info in entries:
                    if len(imported_files) >= MAX_IMPORT_FILES or total_bytes + info.file_size > MAX_TOTAL_BYTES:
                        skipped_count += 1
                        continue
                    raw_bytes = zf.read(info.filename)
                    if b"\x00" in raw_bytes[:1024]:
                        skipped_count += 1
                        continue
                    imported_files[rel_path] = raw_bytes.decode("utf-8", errors="replace")
                    total_bytes += len(raw_bytes)

            if not imported_files:
                raise HTTPException(status_code=422, detail="Could not decode text source files from repository.")

            return {
                "owner": owner,
                "repo": repo,
                "branch": target_branch,
                "repo_url": f"https://github.com/{owner}/{repo}",
                "files": imported_files,
                "imported_count": len(imported_files),
                "skipped_count": skipped_count,
                "truncated": skipped_count > 0,
            }

        tree_res = session.get(
            f"https://api.github.com/repos/{owner}/{repo}/git/trees/{target_branch}?recursive=1",
            headers=headers,
            timeout=20,
        )
        if not tree_res.ok:
            raise HTTPException(status_code=tree_res.status_code, detail="Failed to fetch repository tree from GitHub.")

        entries = tree_res.json().get("tree", [])
        candidates = [
            item for item in entries
            if item.get("type") == "blob"
            and int(item.get("size") or 0) <= MAX_FILE_BYTES
            and (not subpath or item.get("path", "") == subpath or item.get("path", "").startswith(subpath + "/"))
            and _is_supported_file(item.get("path", ""))
        ]
        if not candidates:
            raise HTTPException(status_code=404, detail="No supported source files found.")

        candidates.sort(key=lambda x: _sort_key(x["path"]))
        selected = candidates[:MAX_IMPORT_FILES]
        imported_files = {}
        total_bytes = 0
        skipped_count = max(0, len(candidates) - len(selected))

        for item in selected:
            path = item["path"]
            size = int(item.get("size") or 0)
            if total_bytes + size > MAX_TOTAL_BYTES or not item.get("url"):
                skipped_count += 1
                continue
            blob_res = session.get(item["url"], headers=headers, timeout=15)
            if not blob_res.ok:
                skipped_count += 1
                continue
            blob_json = blob_res.json()
            if blob_json.get("encoding") == "base64" and blob_json.get("content"):
                raw_bytes = base64.b64decode(blob_json["content"])
                if b"\x00" in raw_bytes[:1024]:
                    skipped_count += 1
                    continue
                imported_files[path] = raw_bytes.decode("utf-8", errors="replace")
                total_bytes += len(raw_bytes)

        return {
            "owner": owner,
            "repo": repo,
            "branch": target_branch,
            "repo_url": f"https://github.com/{owner}/{repo}",
            "files": imported_files,
            "imported_count": len(imported_files),
            "skipped_count": skipped_count,
            "truncated": skipped_count > 0,
        }
    except HTTPException:
        raise
    except requests.RequestException as exc:
        logger.warning("GitHub import error for %s/%s: %s", owner, repo, exc)
        raise HTTPException(status_code=502, detail="Unable to reach GitHub API.")


PROTECTED_CORPUS_REPOS = {"arjun939201/telvel", "telvel"}


class GitHubPushRequest(BaseModel):
    repo_url: str = Field(..., min_length=3, max_length=500)
    branch: str = Field(default="main", min_length=1, max_length=120)
    commit_message: str = Field(default="Update files from BugFalse", min_length=1, max_length=300)
    token: str = Field(..., min_length=6, max_length=400)
    files: dict[str, str] = Field(..., min_length=1)
    allow_protected_push: bool = False


def _clean_repo_path(path: str) -> str:
    rel = path.strip().lstrip("/").replace("\\", "/")
    parts = [p for p in rel.split("/") if p and p not in {".", ".."}]
    return "/".join(parts)


@router.post("/push")
def push_github_files(payload: GitHubPushRequest):
    try:
        owner, repo, url_branch, _ = parse_github_url(payload.repo_url)
    except ValueError as exc:
        raise HTTPException(status_code=422, detail=str(exc))

    slug = f"{owner}/{repo}".lower()
    if not payload.allow_protected_push and (slug in PROTECTED_CORPUS_REPOS or repo.lower() in PROTECTED_CORPUS_REPOS):
        raise HTTPException(
            status_code=403,
            detail=f"Blocked push to protected corpus repository '{owner}/{repo}'. Pass allow_protected_push=true to override.",
        )

    branch = (payload.branch or url_branch or "main").strip()
    token = payload.token.strip()
    auth_scheme = "Bearer" if token.startswith("github_pat_") else "token"
    headers = {
        "Accept": "application/vnd.github+json",
        "Authorization": f"{auth_scheme} {token}",
        "X-GitHub-Api-Version": "2022-11-28",
        "User-Agent": "BugFalse/9.1",
    }

    session = requests.Session()
    updated_paths: list[str] = []

    try:
        for raw_path, content in payload.files.items():
            clean_path = _clean_repo_path(raw_path)
            if not clean_path:
                continue

            # Ensure target branch exists if user entered a new branch name
            if updated_paths == []:
                br_res = session.get(f"https://api.github.com/repos/{owner}/{repo}/branches/{branch}", headers=headers, timeout=15)
                if br_res.status_code == 404:
                    repo_info = session.get(f"https://api.github.com/repos/{owner}/{repo}", headers=headers, timeout=15)
                    def_br = repo_info.json().get("default_branch", "main") if repo_info.ok else "main"
                    ref_res = session.get(f"https://api.github.com/repos/{owner}/{repo}/git/ref/heads/{def_br}", headers=headers, timeout=15)
                    sha_head = ref_res.json().get("object", {}).get("sha") if ref_res.ok else None
                    if sha_head:
                        session.post(
                            f"https://api.github.com/repos/{owner}/{repo}/git/refs",
                            headers=headers,
                            json={"ref": f"refs/heads/{branch}", "sha": sha_head},
                            timeout=15,
                        )

            get_url = f"https://api.github.com/repos/{owner}/{repo}/contents/{clean_path}"
            existing = session.get(get_url, headers=headers, params={"ref": branch}, timeout=15)
            sha = None
            if existing.status_code == 200 and isinstance(existing.json(), dict):
                sha = existing.json().get("sha")
            elif existing.status_code not in (404, 422) and not existing.ok:
                raise HTTPException(status_code=existing.status_code, detail=f"Failed checking {clean_path} on GitHub.")

            encoded = base64.b64encode(content.encode("utf-8")).decode("ascii")
            put_body: dict[str, object] = {
                "message": payload.commit_message.strip(),
                "content": encoded,
                "branch": branch,
            }
            if sha:
                put_body["sha"] = sha

            put_res = session.put(get_url, headers=headers, json=put_body, timeout=20)
            if put_res.status_code in (401, 403):
                gh_msg = ""
                try:
                    gh_msg = put_res.json().get("message", "")
                except Exception:
                    gh_msg = put_res.text[:160]
                needed = put_res.headers.get("X-Accepted-GitHub-Permissions") or put_res.headers.get("X-Accepted-OAuth-Scopes") or ""
                extra = f" ({gh_msg}" + (f" — required: {needed}" if needed else "") + ")" if gh_msg else ""
                raise HTTPException(
                    status_code=put_res.status_code,
                    detail=f"GitHub rejected push ({put_res.status_code}){extra}. Check token user ({owner}), repository access, and Contents: Read & write.",
                )
            if not put_res.ok:
                detail = put_res.json().get("message") if put_res.content else f"GitHub push failed ({put_res.status_code})"
                raise HTTPException(status_code=502, detail=f"{clean_path}: {detail}")

            updated_paths.append(clean_path)

        if not updated_paths:
            raise HTTPException(status_code=422, detail="No valid file paths provided to push.")

        return {
            "ok": True,
            "owner": owner,
            "repo": repo,
            "branch": branch,
            "commit_message": payload.commit_message.strip(),
            "pushed_count": len(updated_paths),
            "files": updated_paths,
        }
    except HTTPException:
        raise
    except requests.RequestException as exc:
        logger.warning("GitHub push failed for %s/%s: %s", owner, repo, exc)
        raise HTTPException(status_code=502, detail="Network error while pushing to GitHub.")
