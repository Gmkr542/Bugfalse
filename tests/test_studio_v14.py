from routes.debug import pre_llm_deterministic_gate, filter_protected_paths
from routes.export_zip import build_export_manifest_payload
import json


def test_pre_llm_gate_detects_syntax_and_secrets():
    findings = pre_llm_deterministic_gate({
        "bad.py": "def broken(:\n    pass",
        "cfg.py": "KEY = 'sk-test-secret'",
        "ok.py": "X = 1\n",
    })
    kinds = {f["kind"] for f in findings}
    assert "python-syntax" in kinds
    assert "potential-secret" in kinds


def test_filter_protected_paths_skips_readme():
    res = filter_protected_paths(["README.md", "src/app.py", "static/js/app.js"])
    assert res["skipped"] == ["README.md"]
    assert res["allowed"] == ["src/app.py", "static/js/app.js"]


def test_export_manifest_payload():
    raw = build_export_manifest_payload(["b.js", "a.py"], version="14.0.0")
    data = json.loads(raw)
    assert data["files"] == ["a.py", "b.js"]
    assert data["count"] == 2
    assert data["version"] == "14.0.0"
