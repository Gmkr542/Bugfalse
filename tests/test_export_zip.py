import io
import zipfile


def test_export_project_zip(client):
    res = client.post(
        "/export/zip",
        json={
            "project_name": "my-repo@main",
            "files": {
                "app.py": "print('hello')\n",
                "routes/api.py": "def ping():\n    return 'pong'\n",
            },
        },
    )
    assert res.status_code == 200
    assert res.headers["content-type"] == "application/zip"
    assert "my-repo-main.zip" in res.headers["content-disposition"]

    with zipfile.ZipFile(io.BytesIO(res.content), "r") as zf:
        names = set(zf.namelist())
        assert "my-repo-main/app.py" in names
        assert "my-repo-main/routes/api.py" in names
        assert zf.read("my-repo-main/app.py").decode("utf-8") == "print('hello')\n"


def test_export_only_selected_paths(client):
    res = client.post(
        "/export/zip",
        json={
            "project_name": "demo-updates",
            "files": {
                "a.py": "a = 1\n",
                "b.py": "b = 2\n",
            },
            "only_paths": ["b.py"],
        },
    )
    assert res.status_code == 200
    with zipfile.ZipFile(io.BytesIO(res.content), "r") as zf:
        assert zf.namelist() == ["demo-updates/b.py"]
