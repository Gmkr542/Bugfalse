# BugFalse Studio — Cumulative Project Stages (1–4)

- **Bundle:** `bugfalse-studio-stages-1-4.zip`
- **Primary files:** `templates/index.html`, `static/css/styles.css`, `static/js/app.js`
- **Quarantined legacy candidates:** `static/app.js`, `static/js/chatbot.js`, `frontend.js`, `frontend-inline.js`, `static/styles.css`

## Stage 1 (Baseline)
- Clean first-scene header (`BugFalse` + AI status), with tool menus and path switcher revealed once a project loads
- Overview & Architecture as default post-load view with no AI Terminal; terminal restricted to Code Editor
- Left-nav History & Alerts replacing standalone Diff Viewer, deduplicated project list, Changed file dropdown, click-to-open sub-notifications, Web View & Code Editor tabs (PREVIOUS / UPDATED in History; CURRENT / PROPOSED in Alerts)
- Explicit-only ZIP export modal, load-time auto-fix scoped away from README.md, local undo/revert/discard handling

## Stage 2 (Persistence & Telemetry)
- IndexedDB backing (`BugFalseStorage`) alongside `localStorage` metadata
- Explicit per-file 429/skip reporting guidance

## Stage 3 (Protected Transforms & Manifests)
- Protected-region transform prompt helper (`buildProtectedTransformPrompt`)
- Change manifest helper (`buildChangesManifest`) for auditable exports

## Stage 4 (Single-Bundle Hygiene & Smoke Checks)
- Consolidated stage manifest (`BF_STUDIO_STAGES`) and smoke check helper (`runStudioSmokeChecks`)
