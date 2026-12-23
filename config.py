import os

# ─────────────────────────────────────────────
#  GROQ  (free tier — https://console.groq.com)
# ─────────────────────────────────────────────
# Set GROQ_TOKEN or GROQ_API_KEY in your environment or .env file — never hardcode keys here.
GROQ_API_KEY = os.getenv("GROQ_API_KEY", "").strip()
GROQ_TOKEN = os.getenv("GROQ_TOKEN", "").strip() or GROQ_API_KEY
GROQ_URL = os.getenv("GROQ_URL", "https://api.groq.com/openai/v1/chat/completions").strip()
GROQ_MODEL = os.getenv("GROQ_MODEL", "").strip()
GROQ_VERIFY_SSL = os.getenv("GROQ_VERIFY_SSL", "true").strip().lower() not in ("0", "false", "no")

# ─────────────────────────────────────────────
#  GEMINI  (optional — https://aistudio.google.com)
# ─────────────────────────────────────────────
# Set GEMINI_API_KEY in your environment — never hardcode keys here.
GEMINI_API_KEY = os.getenv("GEMINI_API_KEY", "").strip()
GEMINI_URL = os.getenv(
    "GEMINI_URL",
    "https://generativelanguage.googleapis.com/v1beta/models/gemini-2.5-flash:generateContent",
).strip()
