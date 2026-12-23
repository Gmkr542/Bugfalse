# BugFalse Studio — Cumulative Project Stages (1–4 + v13 Audit Closure)

- **Bundle:** `Bugfalse-main-complete.zip`
- **Primary files:** `templates/index.html`, `static/css/styles.css`, `static/js/app.js`
- **Quarantined under `_quarantine_legacy/`:** `static/app.js`, `static/js/chatbot.js`, `static/styles.css`, `static/js/css/styles.css`, `frontend.js`, `frontend-inline.js`

## Completed Upgrades
- **Stage 1 (Baseline):** Clean first-scene header, Overview & Architecture default, Code Editor-scoped terminal, History & Alerts workspace, explicit-only ZIP export, scoped auto-fix, local undo/revert/discard.
- **Stage 2 (Persistence & Telemetry):** IndexedDB snapshot backing (`BugFalseStorage`), `hydrateProjectRecord`, `getStorageQuotaReport`, explicit per-file 429/skip reporting.
- **Stage 3 (Protected Transforms & Alerts):** `buildProtectedTransformPrompt`, `buildChangesManifest`, `scanHtmlForAlerts`, `approveAlertHunk`, `pushFileCheckpoint` multi-step checkpoints.
- **Stage 4 & v13 Hygiene:** Legacy file quarantine, `isCorpusRepoProtected` push guard, pre-LLM deterministic gate in `routes/debug.py`, CI smoke check in `.github/workflows/cl.yml`.
