# BugFalse Studio — v14 Complete Release

- **Bundle:** `Bugfalse-main-v14.zip`
- **Primary bundle:** `templates/index.html`, `static/css/styles.css`, `static/js/app.js`
- **Quarantined legacy:** `_quarantine_legacy/` (`frontend.js`, `frontend-inline.js`, `static/app.js`, `static/js/chatbot.js`, `static/styles.css`, `static/js/css/styles.css`)

## Included in v14
- Stage 1–4 baseline + syntax-clean `init()` + null-safe modals + per-point History Undo
- IndexedDB-first hydration (`hydrateProjectFirst`), multi-step checkpoints (`pushFileCheckpoint`, `revertFileToCheckpoint`), storage quota report
- Provider 429/skip telemetry (`recordProviderTelemetry`), DOM overlap/asset scanner (`scanHtmlForAlerts`, `buildAlertsReportWithScan`), alert resolution (`resolveAlertItem`)
- Protected corpus push guard (`guardGithubPushTarget`), pre-LLM deterministic gate (`pre_llm_deterministic_gate`), protected-path filter (`filter_protected_paths`)
- Export manifest helper (`build_export_manifest_payload`) & pytest smoke suite (`tests/test_studio_v14.py`) + CI gate
