import json
import os
import tempfile
import threading
from datetime import datetime, timezone

BASE_DIR = os.path.dirname(os.path.abspath(__file__))
HISTORY_FILE = os.path.join(BASE_DIR, "chat_history.json")
MAX_HISTORY_MESSAGES = 200
_HISTORY_LOCK = threading.Lock()


def _ensure_history_file() -> None:
    if not os.path.exists(HISTORY_FILE):
        with open(HISTORY_FILE, "w", encoding="utf-8") as f:
            json.dump([], f, indent=2)


def load_history() -> list[dict]:
    with _HISTORY_LOCK:
        _ensure_history_file()
        try:
            with open(HISTORY_FILE, "r", encoding="utf-8") as f:
                data = json.load(f)
            return data if isinstance(data, list) else []
        except (json.JSONDecodeError, OSError):
            return []


def save_history(messages: list[dict]) -> None:
    trimmed = messages[-MAX_HISTORY_MESSAGES:]
    with _HISTORY_LOCK:
        fd, tmp_path = tempfile.mkstemp(dir=BASE_DIR, prefix=".chat_history_", suffix=".tmp")
        try:
            with os.fdopen(fd, "w", encoding="utf-8") as f:
                json.dump(trimmed, f, indent=2)
            os.replace(tmp_path, HISTORY_FILE)
        except Exception:
            if os.path.exists(tmp_path):
                os.remove(tmp_path)
            raise


def append_message(role: str, text: str) -> list[dict]:
    messages = load_history()
    messages.append({
        "role": role,
        "text": text,
        "timestamp": datetime.now(timezone.utc).isoformat().replace("+00:00", "Z"),
    })
    save_history(messages)
    return load_history()


def clear_history() -> list[dict]:
    save_history([])
    return []
