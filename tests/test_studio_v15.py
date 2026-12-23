import io
import json
import zipfile
from routes.debug import pre_llm_deterministic_gate, filter_protected_paths


def test_debug_blocks_secret_before_llm(client):
    res = client.post(
        "/debug/",
        json={"code": "API_KEY = 'sk-1234567890abcdef'\n", "filename": "secrets.py"},
    )
    assert res.status_code == 200
    body = res.json()
    assert body["provider"] == "pre-llm-gate"
    assert "Blocked before LLM call" in body["error"]


def test_debug_repo_blocks_secret_and_reports_skipped(client):
    res = client.post(
        "/debug/repo",
        json={
            "files": {
                "README.md": "# Title\n",
                "leak.py": "TOKEN = 'ghp_1234567890abcdef'\n",
            },
            "mode": "fix",
        },
    )
    assert res.status_code == 200
    body = res.json()
    assert body["provider"] == "pre-llm-gate"
    assert body["updated_files"] == {}


def test_github_push_blocks_protected_corpus_repo(client):
    res = client.post(
        "/github/push",
        json={
            "repo_url": "https://github.com/arjun939201/telvel",
            "branch": "main",
            "commit_message": "test",
            "token": "ghp_dummy_token_12345",
            "files": {"README.md": "hello"},
        },
    )
    assert res.status_code == 403
    assert "protected corpus repository" in res.json()["detail"]


def test_export_zip_with_manifest_and_env_exclusion(client):
    res = client.post(
        "/export/zip",
        json={
            "project_name": "bugfalse-updates",
            "files": {
                "app.py": "print('ok')\n",
                ".env": "GROQ_API_KEY=secret\n",
            },
            "only_paths": ["app.py", ".env"],
            "include_manifest": True,
        },
    )
    assert res.status_code == 200
    with zipfile.ZipFile(io.BytesIO(res.content), "r") as zf:
        names = set(zf.namelist())
        assert "bugfalse-updates/app.py" in names
        assert "bugfalse-updates/.env" not in names
        assert "bugfalse-updates/changes.json" in names
        manifest = json.loads(zf.read("bugfalse-updates/changes.json").decode("utf-8"))
        assert manifest["version"] == "15.0.0"
