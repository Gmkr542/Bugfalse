(() => {
  'use strict';

  const $ = (id) => document.getElementById(id);
  const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));

  const LANGS = {
    py:'python', js:'javascript', mjs:'javascript', cjs:'javascript', jsx:'javascript',
    ts:'typescript', tsx:'typescript', html:'html', htm:'html', css:'css', scss:'css',
    json:'json', md:'markdown', yaml:'yaml', yml:'yaml', sql:'sql', sh:'shell',
    java:'java', c:'c', cpp:'cpp', h:'cpp', cs:'csharp', go:'go', rs:'rust',
    php:'php', rb:'ruby', swift:'swift', kt:'kotlin', xml:'xml', svg:'xml'
  };
  const WEB_LANGS = new Set(['html', 'css', 'javascript', 'typescript']);
  const PROJECTS_STORAGE_KEY = 'bf-saved-projects-v1';

  const SAMPLE_CODE = `def calculate_total(items):
    total = 0
    for item in items:
        if item is None:
            continue
        total += item.price
    return total

print(calculate_total([]))
`;

  const TERMINAL_COMMANDS = [
    { cmd: '/autopilot', desc: '[Hands-Free Studio] Fix Bugs -> Design UI -> Optimize -> ZIP' },
    { cmd: '/suggest', desc: '[Hands-Free Studio] Analyze & propose contextual upgrade dialog' },
    { cmd: '/create ', desc: '[Creator] Generate full project from idea + auto-polish' },
    { cmd: '/design', desc: '[Designer] World-Class UI/UX & responsive design transformation' },
    { cmd: '/optimize', desc: '[Optimizer] Performance, caching & code optimization' },
    { cmd: '/transform', desc: '[Project] World-Class Transformation across entire project' },
    { cmd: '/project-improve', desc: '[Project] Improve code quality & structure across project' },
    { cmd: '/project-fix', desc: '[Project] Fix cross-file bugs & imports across project' },
    { cmd: '/generate ', desc: '[Project] Generate a complete project from an idea prompt' },
    { cmd: '/project-update ', desc: '[Project] Apply custom update across all project files' },
    { cmd: '/fix', desc: '[File] Auto-fix bugs in the active file' },
    { cmd: '/improve', desc: '[File] Improve readability & structure of active file' },
    { cmd: '/update ', desc: '[File] Update active file (e.g. /update add logging)' },
    { cmd: '/run', desc: 'Execute the active file' },
    { cmd: '/import ', desc: 'Import a GitHub repo (e.g. /import owner/repo)' },
    { cmd: '/explain', desc: 'Explain what the active file does' },
    { cmd: '/clear', desc: 'Clear terminal history' },
  ];

  const state = {
    projectId: 'default',
    projectName: 'workspace',
    files: new Map(),
    active: null,
    editor: null,
    monaco: null,
    theme: localStorage.getItem('bf-theme') || 'dark',
    handsFree: localStorage.getItem('bf-handsfree') !== '0',
    autoFix: localStorage.getItem('bf-autofix') !== '0',
    autoImprove: localStorage.getItem('bf-autoimprove') === '1',
    autoFetch: localStorage.getItem('bf-autofetch') !== '0',
    livePreview: localStorage.getItem('bf-livepreview') !== '0',
    minimap: localStorage.getItem('bf-minimap') !== '0',
    studioRole: localStorage.getItem('bf-studiorole') || 'autopilot',
    studioView: 'architecture',
    diffMode: 'visual',
    archOverviewData: null,
    pendingSuggestion: null,
    pendingAlerts: [],
    selectedAlertId: null,
    userInitiatedZip: false,
    lastAutoCheckedHash: new Map(),
    liveAutoFixTimer: null,
    localBatchTimer: null,
    aiAvailable: false,
    previousCode: null,
    previousRepoSnapshot: null,
    lastRepo: null,
    fileFilter: '',
    collapsedFolders: new Set(),
    termHistory: [],
    termHistoryIdx: -1,
    suppressChange: false,
    busyAi: false,
    previewTimer: null,
    contextTimer: null,
    saveTimer: null,
  };

  const current = () => (state.active ? state.files.get(state.active) : null);
  const langFor = (name) => LANGS[(name.split('.').pop() || '').toLowerCase()] || 'plaintext';
  const sanitizeArchiveName = (raw) => String(raw || 'bugfalse-project').trim().replace(/[^A-Za-z0-9._-]+/g, '-').replace(/^-+|-+$/g, '') || 'bugfalse-project';

  const isWebWorkspace = () => {
    const f = current();
    if (!f) return false;
    const lower = f.name.toLowerCase();
    if (lower.startsWith('templates/') && (lower.endsWith('.html') || lower.endsWith('.htm'))) return false;
    if (f.language === 'html') return true;
    return WEB_LANGS.has(f.language) && [...state.files.values()].some((x) => x.language === 'html' && !x.name.toLowerCase().startsWith('templates/'));
  };

  function logTerminal(text, kind = 'sys') {
    const log = $('terminalLog');
    const row = document.createElement('div');
    row.className = `t-entry ${kind}`;
    row.textContent = text;
    log.appendChild(row);
    log.scrollTop = log.scrollHeight;
  }

  function showTerminal(forceEditor = false) {
    if (forceEditor && state.files.size > 0 && state.studioView !== 'editor') {
      setStudioView('editor');
    }
    if (state.studioView === 'editor') {
      $('aiTerminalDrawer').classList.remove('hidden');
      requestAnimationFrame(() => state.editor?.layout());
    }
  }

  // ── Multi-Project Local Registry ──
  function readSavedProjects() {
    try {
      const raw = localStorage.getItem(PROJECTS_STORAGE_KEY);
      const parsed = raw ? JSON.parse(raw) : {};
      return parsed && typeof parsed === 'object' ? parsed : {};
    } catch {
      return {};
    }
  }

  function persistCurrentProject(immediate = false) {
    const doSave = () => {
      try {
        const store = readSavedProjects();
        const filesObj = {};
        const originalsObj = {};
        const changedAreas = [];
        state.files.forEach((f) => {
          filesObj[f.name] = f.content;
          originalsObj[f.name] = f.original ?? f.content;
          if (f.dirty || (f.original !== undefined && f.content !== f.original)) {
            changedAreas.push({
              path: f.name,
              language: f.language,
              reason: f.changeReason || 'Updated',
              updatedAt: f.updatedAt || new Date().toISOString(),
            });
          }
        });
        const prevProj = store[state.projectId] || {};
        store[state.projectId] = {
          id: state.projectId,
          name: state.projectName,
          lastRepo: state.lastRepo,
          active: state.active,
          files: filesObj,
          originals: originalsObj,
          changedAreas,
          notifications: Array.isArray(prevProj.notifications) ? prevProj.notifications : [],
          updatedAt: new Date().toISOString(),
        };
        localStorage.setItem(PROJECTS_STORAGE_KEY, JSON.stringify(store));
        if (store[state.projectId]) { BugFalseStorage.saveProjectSnapshot(store[state.projectId]); }
        renderRecentProjectsStrip();
      } catch {
        // Ignore quota limits for oversized repos
      }
    };
    clearTimeout(state.saveTimer);
    if (immediate) doSave();
    else state.saveTimer = setTimeout(doSave, 300);
  }

  async function loadSavedProject(projectId) {
    const store = readSavedProjects();
    let proj = store[projectId];
    if (typeof hydrateProjectFirst === 'function') {
      const hydrated = await hydrateProjectFirst(projectId, proj);
      if (hydrated?.record) proj = hydrated.record;
    }
    if (!proj) return;
    state.projectId = proj.id;
    state.projectName = proj.name || 'project';
    state.lastRepo = proj.lastRepo || null;
    state.previousCode = null;
    state.previousRepoSnapshot = null;
    $('undoAiBtn').classList.add('hidden');
    state.files.clear();

    const originalsMap = proj.originals || {};
    const changedMeta = new Map((proj.changedAreas || []).map((c) => [c.path, c]));
    const entries = Object.entries(proj.files || {});
    entries.forEach(([path, content]) => {
      const origVal = Object.prototype.hasOwnProperty.call(originalsMap, path) ? originalsMap[path] : content;
      const meta = changedMeta.get(path);
      state.files.set(path, {
        name: path,
        content: String(content ?? ''),
        original: String(origVal ?? ''),
        language: langFor(path),
        dirty: String(content ?? '') !== String(origVal ?? ''),
        changeReason: meta?.reason || '',
        updatedAt: meta?.updatedAt || proj.updatedAt || '',
      });
    });
    if (entries.length) {
      const nextActive = proj.active && state.files.has(proj.active) ? proj.active : entries[0][0];
      activateFile(nextActive);
      setStudioView('architecture');
    } else {
      state.active = null;
      if (state.editor) {
        state.suppressChange = true;
        state.editor.setValue('');
        state.suppressChange = false;
      }
      renderTabsAndFiles();
      updateLayoutState();
    }
  }

  function startNewProject(name, initialFiles = null, repoMeta = null) {
    const cleanName = (name || '').trim() || `project-${Object.keys(readSavedProjects()).length + 1}`;
    state.projectId = `proj_${Date.now()}`;
    state.projectName = cleanName;
    state.lastRepo = repoMeta;
    state.previousCode = null;
    state.previousRepoSnapshot = null;
    $('undoAiBtn').classList.add('hidden');
    state.files.clear();

    state.archOverviewData = null;
    if (initialFiles && Object.keys(initialFiles).length) {
      const entries = Object.entries(initialFiles);
      entries.forEach(([path, content]) => openFile(path, content, false));
      activateFile(entries[0][0]);
      setStudioView('architecture');
    } else {
      state.active = null;
      if (state.editor) {
        state.suppressChange = true;
        state.editor.setValue('');
        state.suppressChange = false;
      }
      renderTabsAndFiles();
      updateLayoutState();
      setStudioView('editor');
    }
    updateDiffBadgeCount();
    persistCurrentProject();
  }

  // ── Hands-Free Autonomous Debugger, Contextual Suggester & Studio Pipeline ──
  function updateHandsFreeUi() {
    const btn = $('handsFreeBtn') || document.querySelector('[data-cmd="toggle-handsfree"]');
    const lbl = $('handsFreeLabel');
    const chk = $('toggleHandsFree');
    if (btn) {
      btn.classList.toggle('active', state.handsFree);
      btn.setAttribute('aria-pressed', state.handsFree ? 'true' : 'false');
    }
    if (lbl) lbl.textContent = state.handsFree ? 'Hands-Free: ON' : 'Hands-Free: OFF';
    if (chk) chk.checked = state.handsFree;
  }

  function toggleHandsFree(forceVal = null) {
    state.handsFree = forceVal !== null ? Boolean(forceVal) : !state.handsFree;
    localStorage.setItem('bf-handsfree', state.handsFree ? '1' : '0');
    updateHandsFreeUi();
    showTerminal();
    logTerminal(
      state.handsFree
        ? 'Hands-Free Studio ON: Repos and pasted/edited code will auto-fix bugs and surface contextual upgrade dialogs.'
        : 'Hands-Free Studio OFF: Manual mode active.',
      'sys'
    );
  }

  function showSuggestionDialog({ title, tags = [], summary, bullets = [], proceedLabel = 'Approve', onProceed }) {
    const candidates = [...state.files.values()].filter((f) => f.dirty || /html|css|js/i.test(f.name));
    const firstFile = candidates[0] || [...state.files.values()][0];
    const focusText = (bullets && bullets.length)
      ? bullets.slice(0, 2).join(' · ')
      : (firstFile ? `Targeted edits in ${firstFile.name} (layout, selectors & error guards)` : 'Targeted file adjustments');

    const alertItem = {
      id: `alert_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`,
      projectId: state.projectId,
      projectLabel: state.lastRepo?.label || state.projectName || 'Project',
      title: firstFile ? `${firstFile.name} — Approval Needed` : (title || 'Approval Needed'),
      changeFocus: focusText,
      tags,
      proceedLabel: proceedLabel || 'Approve',
      targetPath: firstFile ? firstFile.name : '',
      beforeText: firstFile ? (firstFile.original ?? firstFile.content) : '',
      afterText: firstFile ? firstFile.content : '',
      onProceed,
      createdAt: new Date().toISOString(),
    };
    state.pendingAlerts = [alertItem, ...state.pendingAlerts.slice(0, 14)];
    state.selectedAlertId = alertItem.id;
    updateDiffBadgeCount();
    if (state.studioView === 'history') renderHistoryView();
    logTerminal(`🔔 Approval alert for ${alertItem.projectLabel}: ${alertItem.changeFocus}`, 'sys');
  }

  async function triggerHandsFreeRepoOnboarding(sourceLabel = 'repository') {
    if (!state.handsFree || !state.files.size) return;
    logTerminal(`⚡ Auto-scanning ${sourceLabel} (${state.files.size} files) for bugs & broken imports...`, 'ai');

    setPhoneManagerProgress(true, 'Auto-fixing project bugs on load...', 45);
    await runRepoAction('fix', `Automatically audit and fix cross-file syntax errors, broken imports, and runtime edge cases in code/style files (skip README.md and keep existing UI copy/labels) for ${sourceLabel}.`, { stayOnCurrentView: true, changeReason: 'Auto-Fix on Repo Load' });
    persistCurrentProject(true);
    setPhoneManagerProgress(false, 'Auto-Fix Saved', 100);

    // Step 2: Analyze project contextually & propose tailored upgrade dialog box
    await proposeContextualProjectUpgrade(sourceLabel);
  }

  async function proposeContextualProjectUpgrade(contextLabel = 'project') {
    if (!state.files.size) return;
    syncEditor();
    const filesPayload = {};
    state.files.forEach((f) => { filesPayload[f.name] = f.content; });
    const repoLabel = state.lastRepo?.label || state.projectName || contextLabel;

    try {
      const res = await fetch('/debug/repo', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          files: filesPayload,
          mode: 'overview',
          repo_name: repoLabel,
          apiKey: (localStorage.getItem('bf-groq-key') || '').trim() || undefined,
          geminiKey: (localStorage.getItem('bf-gemini-key') || '').trim() || undefined,
        }),
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok || data.error) return;

      const hasWeb = [...state.files.values()].some((f) => ['html', 'css', 'javascript'].includes(f.language));
      const role = state.studioRole || 'autopilot';
      const recs = Array.isArray(data.recommendations) && data.recommendations.length
        ? data.recommendations.slice(0, 5)
        : [
            hasWeb
              ? 'Elevate UI/UX with a cohesive responsive design system, accessible semantics, and client-side validation'
              : 'Refactor modules for cleaner separation of concerns, type safety, and input validation',
            'Harden async error handling, edge-case guards, and performance optimization',
          ];

      const actionMode = role === 'optimizer' || role === 'improver' ? 'improve' : 'transform';
      const roleTitle = {
        autopilot: 'Hands-Free Studio: Recommended Project Transformation',
        creator: 'Creator Studio: Expand & Polish Project',
        designer: 'Designer Studio: World-Class UI/UX Upgrade',
        fixer: 'Fixer Studio: Deep Reliability Hardening',
        improver: 'Improver Studio: Architecture & Code Refactor',
        optimizer: 'Optimizer Studio: Performance & Efficiency Upgrade',
      }[role] || 'Hands-Free Studio Suggestion';

      showSuggestionDialog({
        title: roleTitle,
        tags: [repoLabel, hasWeb ? 'Full-Stack / Web UI' : 'Codebase', `${state.files.size} files`],
        summary: data.summary || `Contextual analysis complete for ${repoLabel}. Proceed with the recommended transformation?`,
        bullets: recs,
        proceedLabel: role === 'autopilot' ? 'Proceed: Transform & Optimize' : 'Proceed & Apply Upgrade',
        onProceed: async () => {
          const customFocus = recs.join('; ');
          await runRepoAction(actionMode, `Apply these contextual improvements: ${customFocus}`);
          persistCurrentProject(true);
        },
      });
    } catch {
      // Ignore silent suggestion fetch errors
    }
  }

  function scheduleLiveHandsFreeCheck(isLargePaste = false) {
    clearTimeout(state.liveAutoFixTimer);
    if (!state.handsFree || !state.autoFix) return;
    const f = current();
    if (!f || !f.content.trim()) return;

    const delay = isLargePaste ? 650 : 2200;
    state.liveAutoFixTimer = setTimeout(async () => {
      const activeFile = current();
      if (!activeFile || state.busyAi) return;
      syncEditor();
      const snapshot = activeFile.content;
      if (!snapshot.trim() || state.lastAutoCheckedHash.get(activeFile.name) === snapshot) return;
      state.lastAutoCheckedHash.set(activeFile.name, snapshot);

      try {
        const res = await fetch('/debug/', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            code: snapshot,
            filename: activeFile.name,
            language: activeFile.language,
            mode: 'analyze',
            apiKey: (localStorage.getItem('bf-groq-key') || '').trim() || undefined,
            geminiKey: (localStorage.getItem('bf-gemini-key') || '').trim() || undefined,
          }),
        });
        const data = await res.json().catch(() => ({}));
        if (!res.ok || data.error) return;

        const errors = (data.issues || []).filter((i) => (i.severity || '').toLowerCase() === 'error');
        if (errors.length > 0) {
          showTerminal();
          logTerminal(`⚡ Hands-Free Auto-Fix detected ${errors.length} error(s) in ${activeFile.name} — repairing automatically...`, 'ai');
          await runAiAction('fix', `Fix these detected errors automatically:
${errors.map((e) => `Line ${e.line || '?'}: ${e.message}`).join('\n')}`);
          const updated = current();
          if (updated) state.lastAutoCheckedHash.set(updated.name, updated.content);
        } else if (isLargePaste && data.improvements?.length) {
          // On large paste with clean syntax, offer a logical improvement confirmation dialog
          showSuggestionDialog({
            title: `Contextual Improvements for ${activeFile.name}`,
            tags: [activeFile.language.toUpperCase(), 'Pasted Code'],
            summary: data.analysis || `Detected ${data.improvements.length} contextual improvement(s) for ${activeFile.name}.`,
            bullets: data.improvements.slice(0, 5).map((x) => (typeof x === 'string' ? x : JSON.stringify(x))),
            proceedLabel: 'Proceed & Improve File',
            onProceed: async () => {
              await runAiAction('improve', `Apply these improvements: ${data.improvements.slice(0, 4).join('; ')}`);
            },
          });
        }
      } catch {
        // Silent background check
      }
    }, delay);
  }

  async function runHandsFreeAutopilot(customGoal = '') {
    if (!state.files.size) {
      const idea = customGoal || 'Build a modern, responsive, production-ready web application with clean architecture and error handling';
      logTerminal(`⚡ Generating project from "${idea}"...`, 'ai');
      startNewProject('studio-autopilot-app');
      await runRepoAction('generate', idea);
      if (state.files.size) {
        await runRepoAction('transform', 'Apply world-class UI/UX polish, accessibility, validation, and performance optimization.', { changeReason: 'UI/UX Polish' });
      }
      persistCurrentProject(true);
      return;
    }

    logTerminal('⚡ Running Full Polish: Step 1/3 (Fix Issues) → Step 2/3 (UI/UX Polish) → Step 3/3 (Optimize Code)...', 'ai');
    setPhoneManagerProgress(true, '1/3 Fixing issues...', 25);
    await runRepoAction('fix', customGoal || 'Fix cross-file bugs, broken imports, syntax errors, and edge cases.', { stayOnCurrentView: true, changeReason: 'Auto-Fix' });
    setPhoneManagerProgress(true, '2/3 Applying UI & design polish...', 62);
    await runRepoAction('transform', customGoal || 'Elevate UI/UX polish, responsive design, modularity, and error handling.', { stayOnCurrentView: true, changeReason: 'UI & Design Polish' });
    setPhoneManagerProgress(true, '3/3 Optimizing code...', 90);
    await runRepoAction('improve', 'Optimize runtime performance, remove dead code, and strengthen structure.', { stayOnCurrentView: true, changeReason: 'Code Optimization' });
    setPhoneManagerProgress(false, 'All changes saved', 100);
    persistCurrentProject(true);
    if (state.studioView === 'architecture') renderArchitectureView();
  }

  // ── Multi-Tab Studio Workspace Views (Overview & Architecture / Web View / Code Editor / History) ──
  function setStudioView(viewName) {
    const allowed = new Set(['architecture', 'webview', 'editor', 'history']);
    const next = allowed.has(viewName) ? viewName : 'architecture';
    state.studioView = next;

    const hasProject = state.files.size > 0;
    $('studioTabsBar')?.classList.toggle('hidden', !hasProject);
    $('tabsStrip')?.classList.toggle('hidden', !(hasProject && next === 'editor' && state.files.size > 1));

    document.querySelectorAll('.studio-tab[data-studio-view]').forEach((btn) => {
      const isMatch = btn.dataset.studioView === next;
      btn.classList.toggle('active', isMatch);
      btn.setAttribute('aria-selected', isMatch ? 'true' : 'false');
    });

    if (!hasProject) {
      $('architectureView')?.classList.add('hidden');
      $('webViewPane')?.classList.add('hidden');
      $('historyViewPane')?.classList.add('hidden');
      $('editorSplitView')?.classList.remove('hidden');
      $('fileDrawer')?.classList.add('hidden');
      $('aiTerminalDrawer')?.classList.add('hidden');
      return;
    }

    $('architectureView')?.classList.toggle('hidden', next !== 'architecture');
    $('webViewPane')?.classList.toggle('hidden', next !== 'webview');
    $('editorSplitView')?.classList.toggle('hidden', next !== 'editor');
    $('historyViewPane')?.classList.toggle('hidden', next !== 'history');

    // File Explorer and AI Terminal open ONLY in Code Editor view!
    $('fileDrawer')?.classList.toggle('hidden', next !== 'editor');
    $('aiTerminalDrawer')?.classList.toggle('hidden', next !== 'editor');

    if (next === 'architecture') {
      renderArchitectureView();
    } else if (next === 'webview') {
      renderFullWebView();
    } else if (next === 'history') {
      renderHistoryView();
    } else if (next === 'editor') {
      requestAnimationFrame(() => state.editor?.layout());
    }
  }

  function updateDiffBadgeCount() {
    const alertCount = state.pendingAlerts.length;
    const modifiedCount = [...state.files.values()].filter((f) => f.dirty).length;
    const total = alertCount || modifiedCount;
    const badge = $('diffCountBadge');
    if (badge) {
      badge.textContent = String(total);
      badge.classList.toggle('hidden', total === 0);
    }
    const inlineBadge = $('alertsCountInline');
    if (inlineBadge) {
      inlineBadge.textContent = String(alertCount);
      inlineBadge.classList.toggle('hidden', alertCount === 0);
    }
  }

  function setPhoneManagerProgress(active, stepText = '', pct = 0) {
    const wrap = $('cleanProgressWrap');
    const btn = $('cleanRunAllBtn');
    if (wrap) wrap.classList.toggle('hidden', !active);
    if (btn) btn.disabled = Boolean(active);
    if ($('cleanProgressStep') && stepText) $('cleanProgressStep').textContent = stepText;
    if ($('cleanProgressPct')) $('cleanProgressPct').textContent = `${Math.min(100, Math.max(0, Math.round(pct)))}%`;
    if ($('cleanProgressFill')) $('cleanProgressFill').style.width = `${Math.min(100, Math.max(0, pct))}%`;
  }

  function getDeduplicatedProjects() {
    const store = readSavedProjects();
    const byKey = new Map();
    Object.values(store)
      .filter((p) => Object.keys(p.files || {}).length > 0)
      .sort((a, b) => (b.updatedAt || '').localeCompare(a.updatedAt || ''))
      .forEach((p) => {
        const key = (p.lastRepo?.label || p.name || p.id).toLowerCase();
        const existing = byKey.get(key);
        const pChanges = (p.changedAreas || []).length;
        const eChanges = existing ? (existing.changedAreas || []).length : -1;
        if (!existing || pChanges > eChanges) {
          byKey.set(key, p);
        }
      });
    return [...byKey.values()].sort((a, b) => (b.updatedAt || '').localeCompare(a.updatedAt || ''));
  }

  function renderRecentProjectsStrip() {
    const strip = $('recentProjectsStrip');
    if (!strip) return;
    const recent = getDeduplicatedProjects().slice(0, 4);
    if (!recent.length) {
      strip.classList.add('hidden');
      return;
    }
    strip.classList.remove('hidden');
    strip.innerHTML = recent.map((p) => {
      const cnt = Object.keys(p.files || {}).length;
      return `<button type="button" class="clean-recent-chip" data-load-proj="${esc(p.id)}">` +
        `<strong>${esc(p.name)}</strong><span>(${cnt})</span>` +
        `</button>`;
    }).join('');
  }

  function deriveChangeAreaRegion(filePath = '', text = '') {
    const p = String(filePath || '').toLowerCase();
    const s = String(text || '');
    if (p.includes('navbar') || p.includes('header') || /<header|<nav|class=["'][^"']*nav/i.test(s)) return 'Header / Nav';
    if (/search-box|input\[type=["']search/i.test(s)) return 'Search Bar';
    if (/themeToggle|toggleTheme/i.test(s)) return 'Theme Toggle';
    if (/modal|dialog/i.test(s)) return 'Modal / Dialog';
    if (p.endsWith('.css') || p.includes('/css/')) return 'Stylesheet Rules';
    if (p.endsWith('.js') || p.endsWith('.py')) return 'Script Handlers';
    if (p.endsWith('.md')) return 'Documentation';
    if (p.endsWith('.html') || p.endsWith('.htm')) return 'Page Structure';
    return 'Project Area';
  }

  function computeLineSpan(beforeText = '', afterText = '') {
    const a = String(beforeText ?? '').split('\n');
    const b = String(afterText ?? '').split('\n');
    const maxLen = Math.max(a.length, b.length);
    let first = -1;
    let last = -1;
    for (let i = 0; i < maxLen; i++) {
      if ((a[i] ?? '') !== (b[i] ?? '')) {
        if (first === -1) first = i + 1;
        last = i + 1;
      }
    }
    if (first === -1) return '';
    return first === last ? `L${first}` : `L${first}–L${last}`;
  }

  function deriveChangeOutcome(reason = '', beforeText = '', afterText = '', addedCount = 0, removedCount = 0) {
    const r = String(reason || '').toLowerCase();
    const afterStr = String(afterText || '');
    const beforeStr = String(beforeText || '');
    const hasAsyncGuard = /try\s*\{|catch\s*\(|async\s+function|fetchText|highlight\(/.test(afterStr);
    const hasFilterOrNull = /filter\(|if\s*\(!|null|undefined|\?\./.test(afterStr);
    if (r.includes('fix') || r.includes('error')) {
      return hasAsyncGuard
        ? 'Fixed error handling & edge-case guards'
        : 'Fixed syntax/runtime issues';
    }
    if (r.includes('polish') || r.includes('transform') || r.includes('ui')) {
      return 'Improved UI structure, layout & responsiveness';
    }
    if (r.includes('opt') || r.includes('improve')) {
      return hasFilterOrNull
        ? 'Improved filtering, null safety & readability'
        : 'Improved code clarity & structure';
    }
    if (r.includes('sec') || r.includes('audit')) {
      return 'Hardened input validation & security checks';
    }
    if (r.includes('undo') || r.includes('reset')) {
      return 'Reverted changes to prior checkpoint';
    }
    if (addedCount > 0 && removedCount === 0) {
      return 'Added new logic/markup';
    }
    if (removedCount > 0 && addedCount === 0) {
      return 'Removed obsolete lines';
    }
    if (beforeStr !== afterStr && (afterStr.includes('function ') || afterStr.includes('=>'))) {
      return 'Refactored & updated behavior';
    }
    return 'Updated file content';
  }

  function deriveChangeContext(filePath = '', beforeText = '', afterText = '', reason = '') {
    const p = String(filePath || '').toLowerCase();
    const beforeStr = String(beforeText ?? '');
    const afterStr = String(afterText ?? '');
    if (beforeStr === afterStr) {
      return 'no diff detected';
    }
    const beforeLines = new Set(beforeStr.split('\n').map((l) => l.trim()).filter(Boolean));
    const afterLines = new Set(afterStr.split('\n').map((l) => l.trim()).filter(Boolean));
    const addedLines = [...afterLines].filter((l) => !beforeLines.has(l));
    const removedLines = [...beforeLines].filter((l) => !afterLines.has(l));

    const extractTarget = (lines, verb) => {
      for (const line of lines) {
        const btn = line.match(/<button[^>]*>(.*?)<\/button>/i) || line.match(/id=["']([^"']*btn[^"']*)["']/i);
        if (btn) {
          const label = (btn[1] || '').replace(/<[^>]+>/g, '').trim();
          if (label) return `button "${label.slice(0, 24)}" ${verb}`;
        }
        const sec = line.match(/<(section|header|nav|aside|main|footer)[^>]*>/i);
        if (sec) return `section "${sec[1].toLowerCase()}" ${verb}`;
        const cssRule = line.match(/([.#][a-zA-Z0-9_-]+|--[a-zA-Z0-9_-]+)\s*[:{]/);
        if (cssRule) return `style "${cssRule[1]}" ${verb}`;
        const fnMatch = line.match(/(?:function|def|class)\s+([a-zA-Z0-9_]+)/);
        if (fnMatch) return `symbol "${fnMatch[1]}" ${verb}`;
      }
      return '';
    };

    const parts = [];
    const addedTarget = extractTarget(addedLines, 'added');
    const removedTarget = extractTarget(removedLines, 'removed');
    if (addedTarget) parts.push(addedTarget);
    if (removedTarget && removedTarget !== addedTarget) parts.push(removedTarget);

    if (!parts.length) {
      const base = p.split('/').pop() || 'file';
      if (p.endsWith('.css')) parts.push(`style "${base}" changed`);
      else if (p.endsWith('.html') || p.endsWith('.htm')) parts.push(`section "${base}" changed`);
      else if (p.endsWith('.js') || p.endsWith('.py')) parts.push(`handler "${base}" changed`);
      else parts.push(`file "${base}" changed`);
    }

    const region = deriveChangeAreaRegion(filePath, `${beforeStr}\n${afterStr}`);
    const span = computeLineSpan(beforeStr, afterStr);
    const outcome = deriveChangeOutcome(reason, beforeStr, afterStr, addedLines.length, removedLines.length);
    const loc = [region, span].filter(Boolean).join(' · ');
    const deltaTag = `(+${addedLines.length}/-${removedLines.length})`;
    return `${outcome} · ${loc ? loc + ' · ' : ''}${parts.slice(0, 2).join(', ')} ${deltaTag}`;
  }

  function deriveChangeArea(filePath = '') {
    return deriveChangeContext(filePath, '', '');
  }

  function classifyReasonBadge(reason = '') {
    const r = String(reason || 'Edit');
    const low = r.toLowerCase();
    let cls = '';
    if (low.includes('fix')) cls = 'fix';
    else if (low.includes('polish') || low.includes('transform') || low.includes('ui')) cls = 'polish';
    else if (low.includes('opt') || low.includes('improve')) cls = 'opt';
    else if (low.includes('sec') || low.includes('audit')) cls = 'sec';
    else if (low.includes('undo') || low.includes('reset')) cls = 'undo';
    return `<span class="ctx-badge ${cls}">${esc(r)}</span>`;
  }

  const destWinState = {
    open: false,
    action: 'fix',
    tab: 'webview',
    activeFile: null,
    proposedFiles: {},
    beforeFiles: {},
    lastSnapshot: null,
    undoStack: [],
    redoStack: [],
  };

  const ACTION_META = {
    fix: { title: 'Fix Issues', badge: 'FIX', mode: 'fix', reason: 'Auto-Fix' },
    transform: { title: 'UI & Design Polish', badge: 'POLISH', mode: 'transform', reason: 'UI & Design Polish' },
    improve: { title: 'Optimize Code', badge: 'OPTIMIZE', mode: 'improve', reason: 'Optimize Code' },
    security: { title: 'Security Review', badge: 'SECURITY', mode: 'audit', reason: 'Security Review' },
    worldclass: { title: 'World-Class Transform', badge: 'STUDIO', mode: 'transform', reason: 'World-Class Transform' },
  };

  function pushDestUndo() {
    destWinState.undoStack.push(JSON.parse(JSON.stringify(destWinState.proposedFiles || {})));
    if (destWinState.undoStack.length > 20) destWinState.undoStack.shift();
    destWinState.redoStack = [];
  }

  function syncDestinationBodies() {
    if (destWinState.activeFile && $('destCodeTextarea')) {
      const nextVal = $('destCodeTextarea').value;
      if (destWinState.proposedFiles[destWinState.activeFile] !== nextVal) {
        pushDestUndo();
        destWinState.proposedFiles[destWinState.activeFile] = nextVal;
      }
    }
    renderActionDestinationContent();
  }

  function setDestTab(tabName) {
    destWinState.tab = tabName === 'editor' ? 'editor' : 'webview';
    document.querySelectorAll('[data-dest-tab]').forEach((b) => {
      b.classList.toggle('active', b.dataset.destTab === destWinState.tab);
    });
    $('destWebPane')?.classList.toggle('hidden', destWinState.tab !== 'webview');
    $('destEditorPane')?.classList.toggle('hidden', destWinState.tab !== 'editor');
    renderActionDestinationContent();
  }

  function renderActionDestinationContent() {
    const fileKeys = Object.keys(destWinState.proposedFiles || {});
    const allOpts = [...new Set([...fileKeys, ...[...state.files.keys()].slice(0, 12)])];
    const sel = $('destFileSelect');
    if (sel) {
      if (!destWinState.activeFile || !allOpts.includes(destWinState.activeFile)) {
        destWinState.activeFile = allOpts[0] || null;
      }
      sel.innerHTML = allOpts.map((p) => `<option value="${esc(p)}" ${p === destWinState.activeFile ? 'selected' : ''}>${esc(p)}</option>`).join('');
    }
    const curPath = destWinState.activeFile;
    const idx = curPath ? allOpts.indexOf(curPath) : -1;
    if ($('destFileCounter')) $('destFileCounter').textContent = `${idx >= 0 ? idx + 1 : 0} / ${allOpts.length}`;

    const beforeText = curPath ? (destWinState.beforeFiles[curPath] ?? state.files.get(curPath)?.content ?? '') : '';
    const afterText = curPath ? (destWinState.proposedFiles[curPath] ?? beforeText) : '';
    const d = computeLineDiff(beforeText, afterText);
    if ($('actionDestDiffStats')) $('actionDestDiffStats').textContent = `+${d.added} / -${d.removed}`;

    if (destWinState.tab === 'editor') {
      if ($('destCodeTextarea') && $('destCodeTextarea').value !== afterText) {
        $('destCodeTextarea').value = afterText;
      }
      if ($('destDiffBeforePre')) $('destDiffBeforePre').innerHTML = d.origHtml;
      if ($('destDiffAfterPre')) $('destDiffAfterPre').innerHTML = d.modHtml;
    }
    if (destWinState.tab === 'webview' && $('destCurrWebFrame') && $('destPropWebFrame')) {
      const curDict = {};
      state.files.forEach((f) => { curDict[f.name] = f.content; });
      const propDict = { ...curDict, ...(destWinState.proposedFiles || {}) };
      $('destCurrWebFrame').srcdoc = buildCombinedWebHtmlFromDict(curDict, null, false);
      $('destPropWebFrame').srcdoc = buildCombinedWebHtmlFromDict(propDict, null, false);
    }
  }

  function openActionDestinationWindow(actionKey) {
    const meta = ACTION_META[actionKey] || ACTION_META.fix;
    destWinState.open = true;
    destWinState.action = actionKey;
    destWinState.beforeFiles = {};
    destWinState.proposedFiles = {};
    state.files.forEach((f) => {
      destWinState.beforeFiles[f.name] = f.content;
      destWinState.proposedFiles[f.name] = f.content;
    });
    destWinState.activeFile = state.active || [...state.files.keys()][0] || null;

    document.querySelector('#architectureView .arch-shell')?.classList.add('hidden');
    $('actionStageOverlay')?.classList.remove('hidden');
    $('cleanHeroCard')?.classList.remove('hidden');
    $('pmActionCardsGrid')?.classList.remove('hidden');
    $('archMetricsGrid')?.classList.remove('hidden');
    $('actionDestinationWindow')?.classList.remove('hidden');

    if ($('actionDestTitle')) $('actionDestTitle').textContent = meta.title;
    if ($('actionDestBadge')) $('actionDestBadge').textContent = meta.badge;
    if ($('actionDestTelemetry')) $('actionDestTelemetry').textContent = 'Ready';
    if ($('actionDestLog')) $('actionDestLog').textContent = `Opened ${meta.title}. Enter an optional prompt and click Run / Re-Run.`;
    setDestTab('webview');
  }

  function closeActionDestinationWindow() {
    destWinState.open = false;
    $('actionStageOverlay')?.classList.add('hidden');
    document.querySelector('#architectureView .arch-shell')?.classList.remove('hidden');
  }

  async function runActionDestinationJob() {
    const meta = ACTION_META[destWinState.action] || ACTION_META.fix;
    const promptVal = ($('actionDestPromptInput')?.value || '').trim();
    const instruction = destWinState.action === 'security'
      ? (promptVal || 'Audit exposed secrets, unsafe DOM injection, path traversal, and missing input validation.')
      : (promptVal || (destWinState.action === 'worldclass' ? 'Perform a comprehensive world-class UI, architecture, and reliability transformation.' : ''));

    if ($('actionDestTelemetry')) $('actionDestTelemetry').textContent = 'Running...';
    if ($('actionDestLog')) $('actionDestLog').textContent = `Running ${meta.title} (${meta.mode})...`;

    syncEditor();
    const filesPayload = {};
    state.files.forEach((f) => { filesPayload[f.name] = f.content; });

    try {
      const res = await fetch('/debug/repo', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          files: filesPayload,
          mode: meta.mode,
          instruction: instruction || null,
          repo_name: state.lastRepo?.label || state.projectName || 'Workspace Project',
          apiKey: (localStorage.getItem('bf-groq-key') || '').trim() || undefined,
          geminiKey: (localStorage.getItem('bf-gemini-key') || '').trim() || undefined,
        }),
      });
      const data = await res.json().catch(() => ({}));
      const updates = data.updated_files && typeof data.updated_files === 'object' ? data.updated_files : {};
      destWinState.proposedFiles = { ...filesPayload, ...updates };
      destWinState.activeFile = Object.keys(updates)[0] || destWinState.activeFile;

      const skipInfo = Array.isArray(data.skipped_files) && data.skipped_files.length
        ? ` | Skipped: ${data.skipped_files.join(', ')}`
        : '';
      const rlInfo = data.rate_limited ? ` | 429: ${data.rate_limited}` : '';
      if ($('actionDestTelemetry')) {
        const hasIssue = Boolean((data.skipped_files && data.skipped_files.length) || data.rate_limited);
        $('actionDestTelemetry').classList.toggle('hidden', !hasIssue);
        if (hasIssue) $('actionDestTelemetry').textContent = `${skipInfo}${rlInfo}`.replace(/^ \| /, '');
      }
      if ($('actionDestLog')) {
        $('actionDestLog').textContent =
          `${data.summary || 'Completed.'}
Updated files: ${Object.keys(updates).length}${skipInfo}${rlInfo}`;
      }
      if ($('actionDestTelemetry')) {
        $('actionDestTelemetry').classList.remove('hidden');
        $('actionDestTelemetry').textContent = `Updated ${Object.keys(updates).length}${skipInfo}${rlInfo}`;
      }
      renderActionDestinationContent();
    } catch (err) {
      if ($('actionDestTelemetry')) $('actionDestTelemetry').textContent = 'Error';
      if ($('actionDestLog')) $('actionDestLog').textContent = err?.message || String(err);
    }
  }

  function applyActionDestinationChanges() {
    const meta = ACTION_META[destWinState.action] || ACTION_META.fix;
    if (destWinState.activeFile && $('destCodeTextarea')) {
      destWinState.proposedFiles[destWinState.activeFile] = $('destCodeTextarea').value;
    }
    const snap = new Map();
    state.files.forEach((f, k) => snap.set(k, f.content));
    destWinState.lastSnapshot = snap;

    const nowIso = new Date().toISOString();
    const applied = [];
    Object.entries(destWinState.proposedFiles || {}).forEach(([path, newContent]) => {
      const f = state.files.get(path);
      if (f && f.content !== newContent) {
        if (typeof pushFileCheckpoint === 'function') pushFileCheckpoint(f, meta.reason);
        f.content = newContent;
        f.dirty = f.content !== f.original;
        f.changeReason = meta.reason;
        f.updatedAt = nowIso;
        applied.push(path);
        if (state.active === path && state.editor) {
          state.suppressChange = true;
          state.editor.setValue(newContent);
          state.suppressChange = false;
        }
      }
    });
    if (applied.length) {
      recordProjectNotifications(applied.map((p) => ({ path: p, reason: meta.reason, detail: `${meta.reason} applied from destination window` })), meta.mode);
      persistCurrentProject(true);
      renderTabsAndFiles();
      $('actionDestUndoBtn')?.classList.remove('hidden');
      if ($('actionDestLog')) $('actionDestLog').textContent = `Applied ${applied.length} file(s): ${applied.join(', ')}`;
      closeActionDestinationWindow();
      setStudioView('webview');
    } else if ($('actionDestLog')) {
      $('actionDestLog').textContent = 'No changed files to apply.';
    }
  }

  function setWorkGenerator(status, stepText, appendLine = '', isRunning = false) {
    const win = $('workGeneratorWindow');
    const badge = $('workGenStatusBadge');
    const stepEl = $('workGenStepLabel');
    const logEl = $('workGenLog');
    if (win) win.classList.toggle('running', Boolean(isRunning));
    if (badge) badge.textContent = status || (isRunning ? 'Running' : 'Idle');
    if (stepEl && stepText) stepEl.textContent = stepText;
    if (logEl && appendLine) {
      if (logEl.textContent.startsWith('No active job.')) logEl.textContent = '';
      const ts = new Date().toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', second: '2-digit' });
      logEl.textContent = (logEl.textContent ? logEl.textContent + '\n' : '') + `[${ts}] ${appendLine}`;
      logEl.scrollTop = logEl.scrollHeight;
    }
  }

  function renderArchitectureView() {
    if (!state.files.size) return;
    const allFiles = [...state.files.values()];
    const modifiedFiles = allFiles.filter((f) => f.dirty);
    const folders = new Set(allFiles.map((f) => folderOf(f.name)));
    const langs = new Map();
    allFiles.forEach((f) => langs.set(f.language, (langs.get(f.language) || 0) + 1));
    const topLangs = [...langs.entries()]
      .filter(([l]) => l !== 'plaintext')
      .sort((a, b) => b[1] - a[1])
      .slice(0, 3)
      .map(([l]) => l.toUpperCase())
      .join(' · ') || 'TEXT';

    if ($('cleanStatePill')) {
      $('cleanStatePill').textContent = modifiedFiles.length
        ? `${modifiedFiles.length} file${modifiedFiles.length === 1 ? '' : 's'} saved`
        : 'Ready';
    }
    if ($('cleanStackPill')) $('cleanStackPill').textContent = topLangs;
    if ($('cleanFixTag')) $('cleanFixTag').textContent = modifiedFiles.length ? `${modifiedFiles.length} saved` : 'Auto';
    if ($('cleanOptTag')) $('cleanOptTag').textContent = modifiedFiles.length ? 'Saved' : 'Clean';

    $('archProjectTitle').textContent = state.lastRepo?.label || state.projectName || 'Workspace Project';
    if (state.archOverviewData?.summary) {
      $('archProjectSummary').textContent = state.archOverviewData.summary;
    } else {
      $('archProjectSummary').textContent =
        `${allFiles.length} files across ${folders.size} folders. Switch between Overview, Web View, Code Editor, and History above.`;
    }

    $('archMetricsGrid').innerHTML = [
      { label: 'Files', val: allFiles.length },
      { label: 'Folders', val: folders.size },
      { label: 'Changed Areas', val: modifiedFiles.length },
      { label: 'Stack', val: topLangs },
    ].map((m) =>
      `<div class="arch-metric-card"><div class="m-label">${esc(m.label)}</div><div class="m-val">${esc(m.val)}</div></div>`
    ).join('');

    const entryNames = new Set(['index.html', 'app.py', 'main.py', 'index.js', 'server.js', 'package.json', 'requirements.txt', 'readme.md']);
    let entryFiles = allFiles.filter((f) => entryNames.has(f.name.split('/').pop().toLowerCase()));
    if (!entryFiles.length) entryFiles = allFiles.slice(0, 5);
    const archItems = entryFiles.map((f) =>
      `<div class="arch-list-item">` +
      `<span><strong>${esc(f.name)}</strong> <small style="color:var(--faint)">(${esc(f.language)})</small></span>` +
      `<button type="button" class="btn small" data-open-in-editor="${esc(f.name)}">Open</button>` +
      `</div>`
    );
    if (state.archOverviewData?.architecture?.length) {
      archItems.push(...state.archOverviewData.architecture.map((line) => `<div class="arch-list-item"><span>• ${esc(line)}</span></div>`));
    }

    $('archEntryList').innerHTML = archItems.length
      ? archItems.join('')
      : '<div class="arch-list-item"><span>Click "Refresh Overview" to analyze entry points and architecture.</span></div>';

    const dirFilter = ($('archFolderFilterInput')?.value || '').trim().toLowerCase();
    const filteredArchFiles = dirFilter ? allFiles.filter((f) => f.name.toLowerCase().includes(dirFilter)) : allFiles;
    const grouped = new Map();
    filteredArchFiles.sort((a, b) => a.name.localeCompare(b.name)).forEach((f) => {
      const dir = folderOf(f.name);
      if (!grouped.has(dir)) grouped.set(dir, []);
      grouped.get(dir).push(f);
    });

    $('archFolderStats').textContent = `${folders.size} folders • ${allFiles.length} files`;
    $('archTreeMap').innerHTML = [...grouped.entries()]
      .sort((a, b) => a[0].localeCompare(b[0]))
      .map(([dir, list]) =>
        `<div class="pm-folder-group">` +
        `<div class="pm-folder-group-head"><span>${esc(dir)}</span><span>${list.length}</span></div>` +
        `<div class="pm-folder-files">` +
        list.map((f) =>
          `<button type="button" class="pm-file-pill ${f.dirty ? 'modified' : ''}" data-open-in-editor="${esc(f.name)}" title="${esc(f.name)}">` +
          `${esc(f.name.split('/').pop())}${f.dirty ? ' •' : ''}` +
          `</button>`
        ).join('') +
        `</div></div>`
      ).join('');
  }

  function buildCombinedWebHtmlFromDict(filesDict, originalsDict = null, useOriginal = false) {
    const entries = Object.entries(filesDict || {});
    const htmlEntries = entries.filter(([name]) => /\.(html|htm)$/i.test(name) && !name.toLowerCase().startsWith('templates/'));
    const entry = htmlEntries.find(([name]) => name.toLowerCase() === 'index.html') || htmlEntries[0];
    if (!entry) {
      return `<div style="font-family:system-ui;padding:24px;color:#222"><h3>No static HTML entry point found</h3><p>Switch to <strong>Code Editor + Diff Split</strong> to inspect source files.</p></div>`;
    }
    const pick = (name, curContent) => {
      if (useOriginal && originalsDict && Object.prototype.hasOwnProperty.call(originalsDict, name)) {
        return originalsDict[name];
      }
      return curContent;
    };
    let html = pick(entry[0], entry[1]);
    const css = entries.filter(([name]) => /\.(css|scss)$/i.test(name)).map(([n, c]) => `<style>${pick(n, c)}</style>`).join('\n');
    const js = entries.filter(([name]) => /\.(js|mjs|cjs)$/i.test(name)).map(([n, c]) => `<script>${pick(n, c).replace(/<\/script/gi, '<\/script')}</script>`).join('\n');
    html = /<\/head>/i.test(html) ? html.replace(/<\/head>/i, `${css}</head>`) : `${css}${html}`;
    html = /<\/body>/i.test(html) ? html.replace(/<\/body>/i, `${js}</body>`) : `${html}${js}`;
    return html;
  }

  function buildCombinedWebHtml(useOriginal = false) {
    const filesDict = {};
    const originalsDict = {};
    state.files.forEach((f) => {
      filesDict[f.name] = f.content;
      originalsDict[f.name] = f.original ?? f.content;
    });
    return buildCombinedWebHtmlFromDict(filesDict, originalsDict, useOriginal);
  }

  function renderFullWebView() {
    if (state.studioView !== 'webview') return;
    const frame = $('fullWebPreviewFrame');
    if (!frame) return;
    const htmlFiles = [...state.files.values()].filter((x) => x.language === 'html' && !x.name.toLowerCase().startsWith('templates/'));
    const entryHtml = htmlFiles.find((x) => x.name.toLowerCase() === 'index.html') || htmlFiles[0];
    if ($('webViewEntryLabel')) {
      $('webViewEntryLabel').textContent = entryHtml ? entryHtml.name : 'No index.html';
    }
    frame.srcdoc = buildCombinedWebHtml(false);
  }

  function computeLineDiff(origText, modText) {
    const a = String(origText ?? '').split('\n');
    const b = String(modText ?? '').split('\n');
    const maxLen = Math.max(a.length, b.length);
    const origRows = [];
    const modRows = [];
    let added = 0;
    let removed = 0;

    for (let i = 0; i < maxLen; i++) {
      const lA = a[i];
      const lB = b[i];
      if (lA === lB) {
        origRows.push(`<div class="diff-line"><span class="ln">${i + 1}</span><span>${esc(lA ?? '')}</span></div>`);
        modRows.push(`<div class="diff-line"><span class="ln">${i + 1}</span><span>${esc(lB ?? '')}</span></div>`);
      } else {
        if (lA !== undefined) {
          removed += 1;
          origRows.push(`<div class="diff-line del"><span class="ln">${i + 1}</span><span>- ${esc(lA)}</span></div>`);
        } else {
          origRows.push(`<div class="diff-line"><span class="ln"></span><span></span></div>`);
        }
        if (lB !== undefined) {
          added += 1;
          modRows.push(`<div class="diff-line add"><span class="ln">${i + 1}</span><span>+ ${esc(lB)}</span></div>`);
        } else {
          modRows.push(`<div class="diff-line"><span class="ln"></span><span></span></div>`);
        }
      }
    }
    return { origHtml: origRows.join(''), modHtml: modRows.join(''), added, removed };
  }

  // ── History View State & Renderer (Projects -> Changed Areas -> Web View / Code Editor + Diff Split) ──
  const historyUiState = {
    selectedProjectId: null,
    selectedFilePath: null,
    section: 'history', // 'history' | 'alerts'
    subView: 'split', // 'split' (Diff Viewer) | 'webview'
    alertSubView: 'split', // 'split' (Diff Viewer) | 'webview'
  };

  function setHistorySection(sec) {
    historyUiState.section = sec === 'alerts' ? 'alerts' : 'history';
    const isAlerts = historyUiState.section === 'alerts';
    $('histNavHistoryBtn')?.classList.toggle('active', !isAlerts);
    $('histNavAlertsBtn')?.classList.toggle('active', isAlerts);
    $('historySectionPane')?.classList.toggle('hidden', isAlerts);
    $('alertsSectionPane')?.classList.toggle('hidden', !isAlerts);
    $('histProjectsDrawer')?.classList.toggle('hidden', isAlerts);
    $('alertProjectsDrawer')?.classList.toggle('hidden', !isAlerts);
    if (isAlerts) {
      renderAlertsSection();
    } else {
      setHistorySubView(historyUiState.subView);
    }
  }

  function setAlertSubView(sub) {
    historyUiState.alertSubView = sub === 'webview' ? 'webview' : 'split';
    $('alertSubWebBtn')?.classList.toggle('active', historyUiState.alertSubView === 'webview');
    $('alertSubSplitBtn')?.classList.toggle('active', historyUiState.alertSubView === 'split');
    $('alertsWebSubPane')?.classList.toggle('hidden', historyUiState.alertSubView !== 'webview');
    $('alertsSplitSubPane')?.classList.toggle('hidden', historyUiState.alertSubView !== 'split');
  }

  function renderAlertsSection() {
    const listEl = $('alertsCardsList');
    const totalEl = $('alertsTotalLabel');
    const headingEl = $('alertsProjHeading');
    if (!listEl) return;

    const projects = getDeduplicatedProjects();
    const selectedProj = projects.find((p) => p.id === historyUiState.selectedProjectId) || projects[0];
    const projLabel = selectedProj?.lastRepo?.label || selectedProj?.name || state.projectName;
    if (headingEl) headingEl.textContent = `${projLabel} — Alerts`;

    const alerts = (state.pendingAlerts || []).filter((a) => !selectedProj || a.projectId === selectedProj.id || a.projectLabel === projLabel);
    const listToShow = alerts.length ? alerts : (state.pendingAlerts || []);
    if (totalEl) {
      totalEl.textContent = listToShow.length ? `${listToShow.length} pending` : '';
      totalEl.classList.toggle('hidden', listToShow.length === 0);
    }

    setAlertSubView(historyUiState.alertSubView);

    if (!listToShow.length) {
      listEl.innerHTML = '<span class="term-sub">No pending alerts</span>';
      if ($('alertInspectTitle')) $('alertInspectTitle').textContent = 'CURRENT';
      if ($('alertDiffBeforePre')) $('alertDiffBeforePre').innerHTML = '<div class="alert-empty-state">No pending changes to review.</div>';
      if ($('alertDiffAfterPre')) $('alertDiffAfterPre').innerHTML = '<div class="alert-empty-state">All alerts resolved.</div>';
      if ($('alertCurrWebFrame')) $('alertCurrWebFrame').srcdoc = '<body style="font-family:system-ui;background:#0e1217;color:#929baa;display:grid;place-items:center;height:100vh;margin:0">No pending alerts</body>';
      if ($('alertPropWebFrame')) $('alertPropWebFrame').srcdoc = '<body style="font-family:system-ui;background:#0e1217;color:#929baa;display:grid;place-items:center;height:100vh;margin:0">No proposed changes</body>';
      if ($('alertApproveBtn')) $('alertApproveBtn').disabled = true;
      if ($('alertDismissBtn')) $('alertDismissBtn').disabled = true;
      return;
    }

    const activeAlert = listToShow.find((a) => a.id === state.selectedAlertId) || listToShow[0];
    state.selectedAlertId = activeAlert.id;

    listEl.innerHTML = listToShow.map((a) => {
      const tagBadge = (a.tags && a.tags[0]) ? classifyReasonBadge(a.tags[0]) : classifyReasonBadge('Review');
      return `<button type="button" class="hist-area-pill ${a.id === activeAlert.id ? 'active' : ''}" data-inspect-alert="${esc(a.id)}">` +
        `${tagBadge}<span>${esc(a.targetPath || a.title)}</span>` +
        `</button>`;
    }).join('');

    if ($('alertInspectTitle')) $('alertInspectTitle').textContent = `CURRENT — ${activeAlert.targetPath || activeAlert.title}`;
    if ($('alertInspectSummary')) $('alertInspectSummary').textContent = activeAlert.changeFocus || 'Review proposed change diff.';

    const filesObj = selectedProj?.files || {};
    const originalsObj = selectedProj?.originals || {};
    const proposedObj = { ...filesObj };
    if (activeAlert.targetPath && activeAlert.afterText !== undefined) {
      proposedObj[activeAlert.targetPath] = activeAlert.afterText;
    }
    if (historyUiState.alertSubView === 'webview' && $('alertCurrWebFrame') && $('alertPropWebFrame')) {
      $('alertCurrWebFrame').srcdoc = buildCombinedWebHtmlFromDict(filesObj, originalsObj, false);
      $('alertPropWebFrame').srcdoc = buildCombinedWebHtmlFromDict(proposedObj, originalsObj, false);
    }

    const diff = computeLineDiff(activeAlert.beforeText || '', activeAlert.afterText || '');
    if ($('alertDiffBeforePre')) $('alertDiffBeforePre').innerHTML = diff.origHtml;
    if ($('alertDiffAfterPre')) $('alertDiffAfterPre').innerHTML = diff.modHtml;
    if ($('alertApproveBtn')) $('alertApproveBtn').disabled = false;
    if ($('alertDismissBtn')) $('alertDismissBtn').disabled = false;
  }

  function setHistorySubView(sub) {
    historyUiState.subView = sub === 'webview' ? 'webview' : 'split';
    $('histSubWebBtn')?.classList.toggle('active', historyUiState.subView === 'webview');
    $('histSubSplitBtn')?.classList.toggle('active', historyUiState.subView === 'split');
    if (historyUiState.section !== 'alerts') {
      $('historyWebSubPane')?.classList.toggle('hidden', historyUiState.subView !== 'webview');
      $('historySplitSubPane')?.classList.toggle('hidden', historyUiState.subView !== 'split');
      if (historyUiState.subView === 'webview') {
        const store = readSavedProjects();
        const proj = store[historyUiState.selectedProjectId] || store[state.projectId];
        if (proj && $('histOrigWebFrame') && $('histModWebFrame')) {
          $('histOrigWebFrame').srcdoc = buildCombinedWebHtmlFromDict(proj.files || {}, proj.originals || {}, true);
          $('histModWebFrame').srcdoc = buildCombinedWebHtmlFromDict(proj.files || {}, proj.originals || {}, false);
        }
      }
    }
  }

  function recordProjectNotifications(entries, kind = 'update') {
    if (!entries || !entries.length) return;
    try {
      const store = readSavedProjects();
      const proj = store[state.projectId];
      if (!proj) return;
      const existing = Array.isArray(proj.notifications) ? proj.notifications : [];
      const nowIso = new Date().toISOString();
      const added = entries.map((e, idx) => ({
        id: `notif_${Date.now()}_${idx}_${Math.random().toString(36).slice(2, 6)}`,
        path: e.path,
        reason: e.reason || kind,
        detail: e.detail || `${e.reason || kind} applied to ${e.path}`,
        timestamp: nowIso,
      }));
      proj.notifications = [...added, ...existing].slice(0, 120);
      proj.updatedAt = nowIso;
      store[state.projectId] = proj;
      localStorage.setItem(PROJECTS_STORAGE_KEY, JSON.stringify(store));
      if (state.studioView === 'history' && historyUiState.selectedProjectId === state.projectId) {
        renderHistorySubNotifications(proj);
      }
    } catch {
      // Ignore storage quota errors
    }
  }

  function renderHistorySubNotifications(proj) {
    const badge = $('histNotifyCountBadge');
    const listEl = $('histSubNotifyList');
    const titleEl = $('histSubNotifyTitle');
    const notifs = Array.isArray(proj?.notifications) ? proj.notifications : [];
    if (badge) {
      badge.textContent = String(notifs.length);
      badge.classList.toggle('hidden', notifs.length === 0);
    }
    if (titleEl) {
      titleEl.textContent = 'Undo & Inspect';
    }
    if ($('railNotifyCountBadge')) {
      $('railNotifyCountBadge').textContent = String(notifs.length);
      $('railNotifyCountBadge').classList.toggle('hidden', notifs.length === 0);
    }
    if (!listEl) return;
    if (!notifs.length) {
      listEl.innerHTML = '<div class="t-entry sys">No individual update notifications recorded yet.</div>';
      return;
    }
    listEl.innerHTML = notifs.map((n) => {
      const timeStr = n.timestamp ? new Date(n.timestamp).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', second: '2-digit' }) : '';
      const liveF = state.files.get(n.path);
      const cpCount = Array.isArray(liveF?.checkpoints) ? liveF.checkpoints.length : 0;
      const statsTag = n.diffStats ? `<span class="ctx-badge">${esc(n.diffStats)}</span>` : '';
      const cpTag = cpCount ? `<span class="ctx-badge">${cpCount} cp</span>` : '';
      return `<div class="hist-subnotify-item">` +
        `<div style="display:flex;align-items:center;gap:6px;flex-wrap:wrap">${classifyReasonBadge(n.reason || 'Edit')}<strong>${esc(n.path)}</strong>${statsTag}${cpTag}<span>${esc(n.detail || '')}</span></div>` +
        `<div style="display:flex;align-items:center;gap:8px">` +
        `<span class="meta">${esc(timeStr)}</span>` +
        `<button type="button" class="btn small" data-hist-notify-file="${esc(n.path)}">Inspect</button>` +
        `<button type="button" class="btn small" data-hist-undo-notif="${esc(n.id || '')}" data-hist-undo-file="${esc(n.path)}">Undo</button>` +
        `</div></div>`;
    }).join('');
  }


  function restoreHistoryPoint(targetPath, notifId = '', forceBaseline = false) {
    try {
      const store = readSavedProjects();
      const projId = historyUiState.selectedProjectId || state.projectId;
      const proj = store[projId];
      if (!proj) return;
      const path = targetPath || historyUiState.selectedFilePath || state.active;
      if (!path) return;
      const liveFile = state.projectId === projId && state.files && state.files.has(path) ? state.files.get(path) : null;
      if (!forceBaseline && liveFile && typeof revertFileToCheckpoint === 'function' && Array.isArray(liveFile.checkpoints) && liveFile.checkpoints.length) {
        if (revertFileToCheckpoint(liveFile)) {
          if (state.active === path && state.editor) {
            state.suppressChange = true;
            state.editor.setValue(liveFile.content);
            state.suppressChange = false;
          }
          renderTabsAndFiles();
          persistCurrentProject(true);
          renderHistoryView();
          logTerminal(`Reverted ${path} to previous checkpoint (${liveFile.checkpoints.length} saved).`, 'ok');
          return;
        }
      }
      const prevContent =
        (proj.originals && Object.prototype.hasOwnProperty.call(proj.originals, path))
          ? proj.originals[path]
          : (liveFile ? liveFile.original : null);
      if (prevContent === null || prevContent === undefined) {
        logTerminal(`No baseline snapshot found for ${path}.`, 'sys');
        return;
      }
      if (proj.files && Object.prototype.hasOwnProperty.call(proj.files, path)) {
        proj.files[path] = prevContent;
      }
      if (Array.isArray(proj.changedAreas)) {
        proj.changedAreas = proj.changedAreas.filter((c) => c.path !== path);
      }
      if (Array.isArray(proj.notifications)) {
        proj.notifications = [
          {
            id: `undo_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`,
            path,
            reason: 'Undo Point',
            detail: `Restored ${path} to previous state${notifId ? ' from history point' : ''}`,
            timestamp: new Date().toISOString(),
          },
          ...proj.notifications,
        ].slice(0, 120);
      }
      proj.updatedAt = new Date().toISOString();
      store[projId] = proj;
      localStorage.setItem(PROJECTS_STORAGE_KEY, JSON.stringify(store));
      if (typeof BugFalseStorage !== 'undefined') {
        BugFalseStorage.saveProjectSnapshot(proj);
      }
      if (state.projectId === projId && state.files && state.files.has(path)) {
        const f = state.files.get(path);
        f.content = prevContent;
        f.dirty = false;
        if (state.active === path && state.editor) {
          state.suppressChange = true;
          state.editor.setValue(prevContent);
          state.suppressChange = false;
        }
        renderTabsAndFiles();
      }
      renderHistoryView();
      logTerminal(`Restored ${path} to previous state.`, 'ok');
    } catch (err) {
      console.warn('[BugFalse undo point]', err);
    }
  }

  const drawerState = {
    histInfoOpen: false,
    alertInfoOpen: false,
    selectedAlertProjId: null,
  };

  function openHistoryBatchInfo(proj) {
    if (!proj) return;
    drawerState.histInfoOpen = true;
    const panel = $('histInfoDestinationPage');
    if (!panel) return;
    panel.classList.remove('hidden');
    if ($('histInfoTitle')) $('histInfoTitle').textContent = proj.lastRepo?.label || proj.name || 'Project';
    const areas = Array.isArray(proj.changedAreas) ? proj.changedAreas : [];
    const filesObj = proj.files || {};
    const origObj = proj.originals || {};
    const ctxLabels = [...new Set(areas.map((a) => deriveChangeContext(a.path, origObj[a.path] || '', filesObj[a.path] || '', a.reason || '')).filter(Boolean))];
    if ($('histInfoCenterHeading')) {
      $('histInfoCenterHeading').textContent = ctxLabels.length
        ? ctxLabels.slice(0, 2).join(' · ')
        : 'Style of x, size of x, etc changed';
    }
  }

  function openAlertBatchInfo(proj, alertsForProj) {
    drawerState.alertInfoOpen = true;
    const panel = $('alertInfoDestinationPage');
    if (!panel) return;
    panel.classList.remove('hidden');
    const label = proj?.lastRepo?.label || proj?.name || state.projectName || 'Project';
    if ($('alertInfoTitle')) $('alertInfoTitle').textContent = `${label} — Pending Alerts`;
    const list = alertsForProj || [];
    const hasPending = list.length > 0;
    if ($('alertInfoApproveBtn')) $('alertInfoApproveBtn').disabled = !hasPending;
    if ($('alertInfoDismissBtn')) $('alertInfoDismissBtn').disabled = !hasPending;
  }

  function renderHistoryView() {
    persistCurrentProject(true);
    const projects = getDeduplicatedProjects();

    if ($('historyProjectCount')) $('historyProjectCount').textContent = String(projects.length);

    if (!projects.length) {
      if ($('historyProjectList')) $('historyProjectList').innerHTML = '<div class="t-entry sys" style="padding:10px">No project history yet.</div>';
      return;
    }

    if (!historyUiState.selectedProjectId || !projects.some((p) => p.id === historyUiState.selectedProjectId)) {
      historyUiState.selectedProjectId = projects.find((p) => p.id === state.projectId)?.id || projects[0].id;
    }

    const selectedProj = projects.find((p) => p.id === historyUiState.selectedProjectId) || projects[0];
    const listHtml = projects.map((p) => {
      const chCount = (p.changedAreas || []).length;
      const fCount = Object.keys(p.files || {}).length;
      const nCount = (p.notifications || []).length;
      const isCurrent = p.id === selectedProj.id;
      return `<button type="button" class="proj-batch-card ${isCurrent ? 'active' : ''}" data-hist-proj="${esc(p.id)}" data-open-hist-info="${esc(p.id)}">` +
        `<div class="proj-batch-top"><strong>${esc(p.name)}</strong><span class="term-sub">${fCount}f</span></div>` +
        `<div class="proj-batch-badges"><span class="ctx-badge opt">${chCount} chg</span><span class="ctx-badge">${nCount} log</span></div>` +
        `</button>`;
    }).join('');
    $('historyProjectList').innerHTML = listHtml;
    const panel = $('historySubNotificationsPanel');
    const activeCard = $('historyProjectList')?.querySelector('.proj-batch-card.active');
    if (panel && activeCard && activeCard.parentElement === $('historyProjectList')) {
      activeCard.insertAdjacentElement('afterend', panel);
    }

    if ($('alertProjectCount')) $('alertProjectCount').textContent = String(projects.length);
    if ($('alertProjectList')) {
      $('alertProjectList').innerHTML = projects.map((p) => {
        const pAlerts = (state.pendingAlerts || []).filter((a) => a.projectId === p.id || a.projectLabel === (p.lastRepo?.label || p.name));
        const isSel = (drawerState.selectedAlertProjId || selectedProj.id) === p.id;
        return `<button type="button" class="proj-batch-card ${isSel ? 'active' : ''}" data-alert-proj="${esc(p.id)}">` +
          `<div class="proj-batch-top"><strong>${esc(p.name)}</strong><span class="ctx-badge sec">${pAlerts.length}</span></div>` +
          `<div class="proj-batch-badges"><span class="term-sub">${esc(p.lastRepo?.label || 'Local')}</span></div>` +
          `</button>`;
      }).join('');
    }

    if ($('historySelectedProjTitle')) {
      $('historySelectedProjTitle').textContent = selectedProj.lastRepo?.label || selectedProj.name;
    }
    renderHistorySubNotifications(selectedProj);

    const filesObj = selectedProj.files || {};
    const originalsObj = selectedProj.originals || {};
    const allPaths = Object.keys(filesObj).sort((a, b) => a.localeCompare(b));
    const changedAreas = (selectedProj.changedAreas && selectedProj.changedAreas.length)
      ? selectedProj.changedAreas
      : allPaths.filter((p) => originalsObj[p] !== undefined && filesObj[p] !== originalsObj[p]).map((p) => ({ path: p, reason: 'Modified' }));

    if ($('historyChangesBar')) {
      $('historyChangesBar').classList.toggle('hidden', changedAreas.length === 0);
    }

    const selEl = $('historyChangedSelect');
    if (changedAreas.length) {
      if (!historyUiState.selectedFilePath || !changedAreas.some((c) => c.path === historyUiState.selectedFilePath)) {
        historyUiState.selectedFilePath = changedAreas[0].path;
      }
      if (selEl) {
        selEl.innerHTML = changedAreas.map((item) =>
          `<option value="${esc(item.path)}" ${item.path === historyUiState.selectedFilePath ? 'selected' : ''}>` +
          `${esc(item.path)} (${esc(item.reason || 'Updated')})` +
          `</option>`
        ).join('');
      }
    } else {
      historyUiState.selectedFilePath = allPaths[0] || null;
      if (selEl) {
        selEl.innerHTML = allPaths.map((p) =>
          `<option value="${esc(p)}" ${p === historyUiState.selectedFilePath ? 'selected' : ''}>${esc(p)}</option>`
        ).join('');
      }
    }

    setHistorySection(historyUiState.section);

    if (historyUiState.subView === 'webview' && $('histOrigWebFrame') && $('histModWebFrame')) {
      $('histOrigWebFrame').srcdoc = buildCombinedWebHtmlFromDict(filesObj, originalsObj, true);
      $('histModWebFrame').srcdoc = buildCombinedWebHtmlFromDict(filesObj, originalsObj, false);
    }

    const targetPath = historyUiState.selectedFilePath;
    if (targetPath && Object.prototype.hasOwnProperty.call(filesObj, targetPath)) {
      const curCode = filesObj[targetPath] ?? '';
      const origCode = Object.prototype.hasOwnProperty.call(originalsObj, targetPath) ? originalsObj[targetPath] : curCode;
      if ($('histEditorFileLabel')) $('histEditorFileLabel').textContent = `SOURCE — ${targetPath}`;
      if ($('histDiffHeaderLabel')) $('histDiffHeaderLabel').textContent = `DIFF VIEWER — ${targetPath}`;

      const diff = computeLineDiff(origCode, curCode);
      if ($('diffOriginalPre')) { $('diffOriginalPre').innerHTML = diff.origHtml; $('diffOriginalPre').scrollTop = 0; }
      if ($('diffModifiedPre')) { $('diffModifiedPre').innerHTML = diff.modHtml; $('diffModifiedPre').scrollTop = 0; }
      if ($('histDiffStatsBadge')) $('histDiffStatsBadge').textContent = `+${diff.added} / -${diff.removed} lines`;
      const activeArea = changedAreas.find((c) => c.path === targetPath); const ctxLabel = deriveChangeContext(targetPath, origCode, curCode, activeArea?.reason || '');
      if ($('histContextPath')) $('histContextPath').textContent = targetPath;
      if ($('histContextBadge')) {
        $('histContextBadge').textContent = ctxLabel;
      }
    }
  }

  function openDownloadZipModal(explicitUserClick = false) {
    if (!explicitUserClick && !state.userInitiatedZip) return;
    state.userInitiatedZip = false;
    if (!state.files.size) {
      showTerminal();
      logTerminal('No project files open to export as ZIP.', 'err');
      return;
    }
    syncEditor();
    const allFiles = [...state.files.values()];
    const modifiedFiles = allFiles.filter((f) => f.dirty);

    const summaryEl = $('zipScopeSummary');
    const listEl = $('zipModifiedList');
    const updBtn = $('downloadUpdatedZipBtn');
    const allBtn = $('downloadCompleteZipBtn');

    if (summaryEl) {
      summaryEl.textContent = `${allFiles.length} total file(s) in project • ${modifiedFiles.length} updated/modified file(s).`;
    }
    if (listEl) {
      if (modifiedFiles.length) {
        listEl.innerHTML = modifiedFiles
          .map((f) => `<div style="color:var(--good)">✔ ${esc(f.name)}</div>`)
          .join('');
      } else {
        listEl.innerHTML = '<div>No modified files detected yet (all files match original state).</div>';
      }
    }
    if (updBtn) {
      updBtn.textContent = `Download Updated Files Only ZIP (${modifiedFiles.length})`;
      updBtn.disabled = modifiedFiles.length === 0;
      updBtn.style.opacity = modifiedFiles.length === 0 ? '0.5' : '1';
    }
    if (allBtn) {
      allBtn.textContent = `Download Complete Project ZIP (${allFiles.length})`;
    }
    $('downloadZipModal').classList.remove('hidden');
  }

  // ── GitHub-Style Downloadable ZIP Generator ──
  async function downloadProjectZip(onlyModified = false) {
    if (!state.files.size) {
      showTerminal();
      logTerminal('No project files open to export as ZIP.', 'err');
      return;
    }
    syncEditor();

    const files = {};
    const onlyPaths = [];
    state.files.forEach((f) => {
      files[f.name] = f.content;
      if (!onlyModified || f.dirty) onlyPaths.push(f.name);
    });

    if (!onlyPaths.length) {
      showTerminal();
      logTerminal('No modified files to export. Use "Download Project ZIP" for the full project.', 'sys');
      return;
    }

    const baseName = state.lastRepo
      ? `${state.lastRepo.label.replace(/[/@]+/g, '-')}`
      : sanitizeArchiveName(state.projectName);
    const archiveSlug = onlyModified ? `${baseName}-updates` : baseName;

    showTerminal();
    logTerminal(`Packaging ${onlyPaths.length} file(s) into ${archiveSlug}.zip...`, 'sys');

    try {
      const res = await fetch('/export/zip', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          project_name: archiveSlug,
          files,
          only_paths: onlyModified ? onlyPaths : null,
          wrap_in_root_folder: true,
          include_manifest: Boolean(onlyModified),
        }),
      });
      if (!res.ok) {
        const errData = await res.json().catch(() => ({}));
        throw new Error(errData.detail || `Export failed (${res.status})`);
      }
      const blob = await res.blob();
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url;
      a.download = `${archiveSlug}.zip`;
      a.click();
      setTimeout(() => URL.revokeObjectURL(url), 1000);
      logTerminal(`Downloaded ${archiveSlug}.zip (${onlyPaths.length} files).`, 'ai');
    } catch (err) {
      // Fallback to client-side JSZip if backend route is unreachable
      if (typeof JSZip !== 'undefined') {
        const zip = new JSZip();
        const root = zip.folder(archiveSlug);
        onlyPaths.forEach((p) => root.file(p, files[p]));
        const blob = await zip.generateAsync({ type: 'blob' });
        const url = URL.createObjectURL(blob);
        const a = document.createElement('a');
        a.href = url;
        a.download = `${archiveSlug}.zip`;
        a.click();
        setTimeout(() => URL.revokeObjectURL(url), 1000);
        logTerminal(`Downloaded ${archiveSlug}.zip (${onlyPaths.length} files).`, 'ai');
      } else {
        logTerminal(`ZIP Export Error: ${err?.message || String(err)}`, 'err');
      }
    }
  }

  // ── Top-Right AI Availability Status Check ──
  async function refreshAiAvailability() {
    const badge = $('aiAvailabilityBadge');
    const label = $('aiAvailabilityText');
    if (!badge || !label) return;
    const userKey = (localStorage.getItem('bf-groq-key') || localStorage.getItem('bf-gemini-key') || '').trim();

    if (userKey) {
      state.aiAvailable = true;
      badge.className = 'ai-status-pill available';
      label.textContent = 'AI Available';
      return;
    }

    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), 5000);
    try {
      const res = await fetch('/ready', { signal: ctrl.signal, cache: 'no-store' });
      const data = await res.json().catch(() => ({}));
      state.aiAvailable = Boolean(res.ok && data.ai_configured);
    } catch {
      state.aiAvailable = false;
    } finally {
      clearTimeout(timer);
    }

    if (state.aiAvailable) {
      badge.className = 'ai-status-pill available';
      label.textContent = 'AI Available';
    } else {
      badge.className = 'ai-status-pill unavailable';
      label.textContent = 'AI Unavailable';
    }
  }

  // ── Auto-Fetch Diagnostics / Context when editing ──
  function scheduleAutoFetchContext() {
    clearTimeout(state.contextTimer);
    if (!state.autoFetch || !current()) return;
    state.contextTimer = setTimeout(async () => {
      const f = current();
      if (!f) return;
      $('terminalSubStatus').textContent = `Synced: ${f.name} (${f.language})`;
      try {
        await fetch('/runtime/detect', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ filename: f.name, files: { [f.name]: f.content.slice(0, 50000) } }),
        });
      } catch {
        // Silent background context sync
      }
    }, 900);
  }

  function folderOf(path) {
    const idx = path.lastIndexOf('/');
    return idx === -1 ? '/' : path.slice(0, idx);
  }

  function buildFileTreeNodes(files) {
    const root = { folders: new Map(), files: [] };
    files.forEach((f) => {
      const parts = f.name.split('/');
      let node = root;
      let acc = '';
      for (let i = 0; i < parts.length - 1; i++) {
        const seg = parts[i];
        acc = acc ? `${acc}/${seg}` : seg;
        if (!node.folders.has(seg)) {
          node.folders.set(seg, { name: seg, path: acc, folders: new Map(), files: [] });
        }
        node = node.folders.get(seg);
      }
      node.files.push(f);
    });
    return root;
  }

  function countNodeFiles(node) {
    let total = node.files.length;
    node.folders.forEach((child) => { total += countNodeFiles(child); });
    return total;
  }

  function renderTreeHtml(node, depth = 0, forceExpand = false) {
    let html = '';
    const sortedFolders = [...node.folders.values()].sort((a, b) => a.name.localeCompare(b.name));
    sortedFolders.forEach((folder) => {
      const collapsed = !forceExpand && state.collapsedFolders.has(folder.path);
      const pad = 8 + depth * 12;
      html +=
        `<div class="tree-folder" data-folder-toggle="${esc(folder.path)}" style="padding-left:${pad}px" title="${esc(folder.path)}">` +
        `<span class="twisty">${collapsed ? '▸' : '▾'}</span>` +
        `<span class="f-name">${esc(folder.name)}</span>` +
        `<span class="f-count">${countNodeFiles(folder)}</span>` +
        `</div>`;
      if (!collapsed) {
        html += renderTreeHtml(folder, depth + 1, forceExpand);
      }
    });

    const sortedFiles = [...node.files].sort((a, b) => a.name.localeCompare(b.name));
    sortedFiles.forEach((f) => {
      const pad = 10 + depth * 12;
      const baseName = f.name.split('/').pop();
      const ext = (baseName.includes('.') ? baseName.split('.').pop() : 'txt').slice(0, 4).toUpperCase();
      html +=
        `<div class="file-item ${f.name === state.active ? 'active' : ''}" data-file-item="${esc(f.name)}" style="padding-left:${pad}px" title="${esc(f.name)}">` +
        `<span class="ext-tag">${esc(ext)}</span>` +
        `<span>${esc(baseName)}${f.dirty ? ' •' : ''}</span>` +
        `</div>`;
    });
    return html;
  }

  function renderTabsAndFiles() {
    const count = state.files.size;
    $('tabsStrip').classList.toggle('hidden', !(state.studioView === 'editor' && count > 1));
    $('tabsStrip').innerHTML = [...state.files.values()].map((f) =>
      `<button class="code-tab ${f.name === state.active ? 'active' : ''}" data-tab="${esc(f.name)}" type="button">` +
      `<span>${esc(f.name.split('/').pop())}${f.dirty ? ' •' : ''}</span>` +
      `<span class="x" data-close-tab="${esc(f.name)}">×</span>` +
      `</button>`
    ).join('');

    const qFilter = (state.fileFilter || '').trim().toLowerCase();
    const visibleFiles = [...state.files.values()].filter((f) => !qFilter || f.name.toLowerCase().includes(qFilter));
    const treeRoot = buildFileTreeNodes(visibleFiles);
    $('fileList').innerHTML = visibleFiles.length
      ? renderTreeHtml(treeRoot, 0, Boolean(qFilter))
      : '<div class="t-entry sys" style="padding:10px">No files match filter.</div>';

    const repoBadge = $('repoScopeBadge');
    const projBtn = $('projectNavBtn');
    if (state.lastRepo) {
      repoBadge.textContent = `${state.lastRepo.label} (${state.files.size})`;
      repoBadge.classList.remove('hidden');
      projBtn?.classList.add('has-repo');
    } else if (state.files.size > 0) {
      repoBadge.textContent = `${state.projectName} (${state.files.size})`;
      repoBadge.classList.remove('hidden');
      projBtn?.classList.add('has-repo');
    } else {
      repoBadge.classList.add('hidden');
      projBtn?.classList.remove('has-repo');
    }

    const cur = current();
    $('activeFolderLabel').textContent = cur ? folderOf(cur.name) : '/';
    $('activeFileLabel').textContent = cur ? `${cur.name.split('/').pop()}${cur.dirty ? ' •' : ''}` : 'No file';
    const hasAnyFiles = state.files.size > 0;
    $('navToolMenus')?.classList.toggle('hidden', !hasAnyFiles);
    $('pathSwitcherWrap')?.classList.toggle('hidden', !hasAnyFiles);
    const isEmptyLaunch = !cur;
    $('emptyOverlay').classList.toggle('hidden', !isEmptyLaunch);
    document.body.classList.toggle('empty-launch', isEmptyLaunch && state.files.size === 0);
    updateDiffBadgeCount();
  }

  function openFolderNavDropdown(anchorBtn) {
    const menu = $('folderNavMenu');
    const wasHidden = menu.classList.contains('hidden');
    document.querySelectorAll('.menu-dropdown').forEach((m) => m.classList.add('hidden'));
    document.querySelectorAll('.nav-btn, .path-pill').forEach((b) => b.classList.remove('open'));
    if (!wasHidden) return;

    const folderCounts = new Map();
    state.files.forEach((f) => {
      const dir = folderOf(f.name);
      folderCounts.set(dir, (folderCounts.get(dir) || 0) + 1);
    });
    if (!folderCounts.size) folderCounts.set('/', 0);

    const activeDir = current() ? folderOf(current().name) : '/';
    menu.innerHTML = [...folderCounts.entries()]
      .sort((a, b) => a[0].localeCompare(b[0]))
      .map(([dir, cnt]) =>
        `<button type="button" class="${dir === activeDir ? 'current' : ''}" data-pick-folder="${esc(dir)}" role="menuitem">` +
        `<span>${esc(dir)}</span><span class="dd-meta">${cnt} file${cnt === 1 ? '' : 's'}</span>` +
        `</button>`
      )
      .join('');

    const r = anchorBtn.getBoundingClientRect();
    menu.style.left = `${r.left}px`;
    menu.classList.remove('hidden');
    anchorBtn.classList.add('open');
  }

  function openFileNavDropdown(anchorBtn) {
    const menu = $('fileNavMenu');
    const wasHidden = menu.classList.contains('hidden');
    document.querySelectorAll('.menu-dropdown').forEach((m) => m.classList.add('hidden'));
    document.querySelectorAll('.nav-btn, .path-pill').forEach((b) => b.classList.remove('open'));
    if (!wasHidden) return;

    if (!state.files.size) {
      menu.innerHTML = '<button type="button" data-cmd="new-project" role="menuitem"><span>+ New Project...</span></button>' +
        '<button type="button" data-cmd="github-import" role="menuitem"><span>Import GitHub Repo...</span></button>';
    } else {
      const activeDir = current() ? folderOf(current().name) : null;
      const all = [...state.files.values()].sort((a, b) => {
        const aInDir = folderOf(a.name) === activeDir ? 0 : 1;
        const bInDir = folderOf(b.name) === activeDir ? 0 : 1;
        return aInDir - bInDir || a.name.localeCompare(b.name);
      });
      menu.innerHTML = all.map((f) =>
        `<button type="button" class="${f.name === state.active ? 'current' : ''}" data-pick-file="${esc(f.name)}" role="menuitem">` +
        `<span>${esc(f.name)}${f.dirty ? ' •' : ''}</span><span class="dd-meta">${esc(f.language)}</span>` +
        `</button>`
      ).join('');
    }

    const r = anchorBtn.getBoundingClientRect();
    menu.style.left = `${r.left}px`;
    menu.classList.remove('hidden');
    anchorBtn.classList.add('open');
  }

  function refreshPreview() {
    if (!isWebWorkspace()) return;
    const active = current();
    let html = active.language === 'html' ? active.content : '';
    if (!html) {
      const htmlFile = [...state.files.values()].find((x) => x.language === 'html');
      html = htmlFile ? htmlFile.content : `<pre>${esc(active.content)}</pre>`;
    }
    const css = [...state.files.values()].filter((x) => x.language === 'css').map((x) => `<style>${x.content}</style>`).join('\n');
    const js = [...state.files.values()].filter((x) => x.language === 'javascript').map((x) => `<script>${x.content.replace(/<\/script/gi, '<\/script')}</script>`).join('\n');
    html = /<\/head>/i.test(html) ? html.replace(/<\/head>/i, `${css}</head>`) : `${css}${html}`;
    html = /<\/body>/i.test(html) ? html.replace(/<\/body>/i, `${js}</body>`) : `${html}${js}`;
    $('previewFrame').srcdoc = html;
  }

  function updateLayoutState() {
    const web = isWebWorkspace();
    $('previewPane').classList.toggle('hidden', !web);
    if (web) refreshPreview();
    requestAnimationFrame(() => state.editor?.layout());
  }

  function openFile(name, content = '', activate = true) {
    const existing = state.files.get(name);
    const fileObj = {
      name,
      content: String(content ?? ''),
      original: existing ? existing.original : String(content ?? ''),
      language: langFor(name),
      dirty: false,
    };
    fileObj.dirty = fileObj.content !== fileObj.original;
    state.files.set(name, fileObj);
    if (state.files.size > 1 && state.studioView === 'editor') $('fileDrawer').classList.remove('hidden');
    if (activate) {
      activateFile(name);
      if (state.files.size === 1) setStudioView('editor');
    } else {
      renderTabsAndFiles();
    }
    persistCurrentProject();
  }

  function activateFile(name) {
    const f = state.files.get(name);
    if (!f) return;
    state.active = name;
    if (state.editor && state.monaco) {
      state.suppressChange = true;
      state.editor.setValue(f.content);
      state.monaco.editor.setModelLanguage(state.editor.getModel(), f.language);
      state.suppressChange = false;
      state.editor.focus();
    }
    renderEditorDiffSplit(f);
    renderTabsAndFiles();
    updateLayoutState();
    scheduleAutoFetchContext();
    persistCurrentProject();
  }

  function closeFile(name) {
    if (!state.files.has(name)) return;
    const wasActive = state.active === name;
    state.files.delete(name);
    if (wasActive) {
      const next = state.files.keys().next().value;
      if (next) activateFile(next);
      else {
        state.active = null;
        if (state.editor) {
          state.suppressChange = true;
          state.editor.setValue('');
          state.suppressChange = false;
        }
        renderTabsAndFiles();
        updateLayoutState();
      }
    } else {
      renderTabsAndFiles();
    }
    persistCurrentProject();
  }

  function renderEditorDiffSplit(fileObj) {
    const f = fileObj || current();
    if (!f) return;
    const d = computeLineDiff(f.original ?? f.content, f.content);
    if ($('editorDiffBeforePre')) $('editorDiffBeforePre').innerHTML = d.origHtml;
    if ($('editorDiffAfterPre')) $('editorDiffAfterPre').innerHTML = d.modHtml;
    if ($('editorDiffBeforePre') && $('editorDiffAfterPre')) {
      $('editorDiffBeforePre').scrollTop = 0;
      $('editorDiffAfterPre').scrollTop = 0;
    }
  }

  function syncEditor() {
    const f = current();
    if (!f || !state.editor) return;
    const val = state.editor.getValue();
    if (val !== f.content) {
      if (typeof pushFileCheckpoint === 'function') pushFileCheckpoint(f, 'edit');
      f.content = val;
      f.dirty = val !== f.original;
      renderEditorDiffSplit(f);
      renderTabsAndFiles();
      persistCurrentProject();
    }
  }

  // ── GitHub Repository Import ──
  async function importGithubRepo(repoUrl, branch = '', subpath = '', modalStatus = null) {
    const cleaned = (repoUrl || '').trim();
    if (!cleaned) {
      if (modalStatus) {
        modalStatus.textContent = 'Enter a GitHub URL or owner/repo.';
        modalStatus.className = 'modal-msg err';
      }
      return;
    }

    showTerminal();
    logTerminal(`Fetching GitHub repository: ${cleaned}...`, 'sys');
    if (modalStatus) {
      modalStatus.textContent = 'Fetching repository files...';
      modalStatus.className = 'modal-msg';
    }

    try {
      const res = await fetch('/github/import', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ repo_url: cleaned, branch: branch || null, subpath: subpath || null }),
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(data.detail || `GitHub import failed (${res.status})`);

      const entries = Object.entries(data.files || {});
      if (!entries.length) throw new Error('No supported source files found.');

      const repoMeta = {
        label: `${data.owner}/${data.repo}@${data.branch || 'main'}`,
        url: data.repo_url || `https://github.com/${data.owner}/${data.repo}`,
        branch: data.branch || 'main',
      };
      startNewProject(data.repo, data.files, repoMeta);

      logTerminal(`Loaded ${data.imported_count} files from ${data.owner}/${data.repo}@${data.branch}.`, 'ai');
      if (modalStatus) {
        modalStatus.textContent = `Loaded ${data.imported_count} files.`;
        modalStatus.className = 'modal-msg ok';
      }
      $('githubModal').classList.add('hidden');
      if (state.handsFree) {
        await triggerHandsFreeRepoOnboarding(`${data.owner}/${data.repo}@${data.branch}`);
      }
    } catch (err) {
      const msg = err?.message || String(err);
      logTerminal(`GitHub Error: ${msg}`, 'err');
      if (modalStatus) {
        modalStatus.textContent = msg;
        modalStatus.className = 'modal-msg err';
      }
    }
  }

  // ── Single-File AI Actions: Fix, Improve, Update ──
  async function runAiAction(mode, instruction = '') {
    const f = current();
    showTerminal();
    if (!f) {
      logTerminal('Open or create a file first before running single-file AI actions.', 'err');
      return;
    }
    if (state.busyAi) return;

    syncEditor();
    const beforeCode = f.content;
    state.busyAi = true;
    $('terminalSubStatus').textContent = `AI running (${mode})...`;
    logTerminal(`> AI ${mode}${instruction ? `: ${instruction}` : ''} [${f.name}]`, 'user');

    try {
      const res = await fetch('/debug/', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          code: beforeCode,
          filename: f.name,
          language: f.language,
          mode,
          instruction: instruction || null,
          apiKey: (localStorage.getItem('bf-groq-key') || '').trim() || undefined,
          geminiKey: (localStorage.getItem('bf-gemini-key') || '').trim() || undefined,
        }),
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(data.detail || `AI request failed (${res.status})`);

      if (data.error) {
        const detail = [data.error, data.hint].filter(Boolean).join(' — ');
        logTerminal(`AI Error: ${detail}`, 'err');
        if (data.issues?.length) {
          data.issues.forEach((iss) => logTerminal(`• Line ${iss.line || '?'}: ${iss.message}`, 'err'));
        }
        return;
      }

      const revised = typeof data.fixed_code === 'string' ? data.fixed_code : '';
      if (revised.trim() && revised.trim() !== beforeCode.trim()) {
        state.previousCode = { name: f.name, content: beforeCode };
        state.previousRepoSnapshot = null;
        f.content = revised;
        f.dirty = revised !== f.original;
        if (state.editor) {
          state.suppressChange = true;
          state.editor.setValue(revised);
          state.suppressChange = false;
        }
        renderTabsAndFiles();
        refreshPreview();
        persistCurrentProject();
        $('undoAiBtn').classList.remove('hidden');
        logTerminal(`✔ Applied AI ${mode} to ${f.name}.\n${data.analysis || ''}`, 'ai');
      } else {
        logTerminal(`✔ AI ${mode}: ${data.analysis || 'No changes required.'}`, 'ai');
      }

      if (data.issues?.length) {
        data.issues.forEach((iss) => logTerminal(`  - [${iss.severity || 'issue'}] Ln ${iss.line || '-'}: ${iss.message}`, 'sys'));
      }
      if (data.improvements?.length) {
        data.improvements.forEach((imp) => logTerminal(`  * ${typeof imp === 'string' ? imp : JSON.stringify(imp)}`, 'sys'));
      }
    } catch (err) {
      logTerminal(`AI Error: ${err?.message || String(err)}`, 'err');
    } finally {
      state.busyAi = false;
      setWorkGenerator('Done', 'Completed', `Finished ${mode} run.`, false);
      $('terminalSubStatus').textContent = 'Ready';
    }
  }

  // ── Whole-Project AI Actions: Generate, Transform, Improve, Fix, Overview, Audit, Update ──
  async function runRepoAction(mode = 'overview', instruction = '', opts = {}) {
    showTerminal();
    if (mode !== 'generate' && !state.files.size) {
      logTerminal('Create a new project or import files/GitHub repo first.', 'err');
      return;
    }
    if (state.busyAi) return;

    syncEditor();
    const filesPayload = {};
    state.files.forEach((f) => { filesPayload[f.name] = f.content; });
    const repoLabel = state.lastRepo?.label || state.projectName || `Project (${state.files.size} files)`;
    let effectiveMode = mode;
    let effectiveInstruction = instruction || '';
    if (mode === 'security') {
      effectiveMode = 'audit';
      effectiveInstruction = effectiveInstruction || 'Audit exposed secrets, unsafe innerHTML/eval usage, path traversal, and missing input validation.';
    }

    state.busyAi = true;
    setWorkGenerator(mode.toUpperCase(), 'Starting...', `Queued ${mode} across ${state.files.size} file(s).`, true);
    $('terminalSubStatus').textContent = `Project AI (${mode})...`;
    logTerminal(`> Project AI [${mode}]${instruction ? ': ' + instruction : ''}`, 'user');

    try {
      const res = await fetch('/debug/repo', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          files: filesPayload,
          mode: effectiveMode,
          instruction: effectiveInstruction || null,
          repo_name: repoLabel,
          apiKey: (localStorage.getItem('bf-groq-key') || '').trim() || undefined,
          geminiKey: (localStorage.getItem('bf-gemini-key') || '').trim() || undefined,
        }),
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(data.detail || `Project AI failed (${res.status})`);
      if (data.error) {
        logTerminal(`Project AI Error: ${data.error}`, 'err');
        return;
      }

      setWorkGenerator(mode.toUpperCase(), 'Analyzing output...', data.summary || 'Completed.', true);
      logTerminal(`Project Summary (${repoLabel}):\n${data.summary || 'Completed.'}`, 'ai');
      if (mode === 'overview') {
        state.archOverviewData = data;
        if (state.studioView === 'architecture') renderArchitectureView();
      }

      if (data.architecture?.length) {
        logTerminal('Architecture & Entry Points:\n' + data.architecture.map((x) => `  • ${x}`).join('\n'), 'sys');
      }
      if (data.issues?.length) {
        logTerminal(
          'Project Findings:\n' +
            data.issues.map((iss) => `  - [${iss.severity || 'issue'}] ${iss.file || 'project'}${iss.line ? ':' + iss.line : ''} — ${iss.message || ''}`).join('\n'),
          'err'
        );
      }
      if (data.recommendations?.length) {
        logTerminal('Recommendations:\n' + data.recommendations.map((r) => `  * ${r}`).join('\n'), 'sys');
      }
      if (data.notes?.length) {
        logTerminal('Notes:\n' + data.notes.map((n) => `  • ${n}`).join('\n'), 'sys');
      }
      if (Array.isArray(data.skipped_files) && data.skipped_files.length) {
        const skipMsg = `Skipped (${data.skipped_files.length}): ${data.skipped_files.join(', ')}` + (data.rate_limited ? ` | 429 rate-limited: ${data.rate_limited}` : '');
        setWorkGenerator(mode.toUpperCase(), 'Partial / Skipped files', skipMsg, true);
        logTerminal(skipMsg, 'sys');
      }

      const updates = data.updated_files && typeof data.updated_files === 'object' ? Object.entries(data.updated_files) : [];
      if (updates.length) {
        const snapshot = new Map();
        state.files.forEach((f, k) => snapshot.set(k, f.content));
        state.previousRepoSnapshot = snapshot;
        state.previousCode = null;

        const reasonLabel = opts.changeReason || ({
          fix: 'Auto-Fix',
          transform: 'UI & Design Polish',
          improve: 'Optimize Code',
          security: 'Security Review',
          update: 'Project Update',
          generate: 'Generated',
        }[mode] || 'Updated');
        const nowIso = new Date().toISOString();

        updates.forEach(([path, newContent]) => {
          const existing = state.files.get(path);
          if (existing) {
            existing.content = newContent;
            existing.dirty = newContent !== existing.original;
            existing.changeReason = reasonLabel;
            existing.updatedAt = nowIso;
            if (state.active === path && state.editor) {
              state.suppressChange = true;
              state.editor.setValue(newContent);
              state.suppressChange = false;
            }
          } else {
            state.files.set(path, {
              name: path,
              content: newContent,
              original: mode === 'generate' ? newContent : '',
              language: langFor(path),
              dirty: mode !== 'generate',
              changeReason: reasonLabel,
              updatedAt: nowIso,
            });
          }
        });

        if (!state.active || !state.files.has(state.active)) {
          activateFile(updates[0][0]);
        }
        renderTabsAndFiles();
        refreshPreview();
        if (state.studioView === 'webview') renderFullWebView();
        if (state.studioView === 'architecture') renderArchitectureView();
        if (state.studioView === 'history') renderHistoryView();
        recordProjectNotifications(
          updates.map(([path]) => ({
            path,
            reason: reasonLabel,
            detail: `${reasonLabel} on ${path}`,
          })),
          mode
        );
        persistCurrentProject(true);
        $('undoAiBtn').classList.remove('hidden');
        if (!opts.stayOnCurrentView && state.studioView !== 'architecture') {
          setStudioView('history');
        }
        logTerminal(
          `Updated ${updates.length} project file(s):\n` +
            updates.map(([p]) => `  ✔ ${p}`).join('\n') +
            `\nUse 'Undo AI Edit' to revert, Project -> Download Project ZIP, or Commit & Push to GitHub.`,
          'ai'
        );
      } else if (['update', 'transform', 'improve', 'fix', 'generate'].includes(mode)) {
        logTerminal('No file changes were returned for that action.', 'sys');
      }
    } catch (err) {
      logTerminal(`Project AI Error: ${err?.message || String(err)}`, 'err');
    } finally {
      state.busyAi = false;
      $('terminalSubStatus').textContent = 'Ready';
    }
  }

  // ── Run Active File ──
  async function runActiveFile() {
    const f = current();
    showTerminal();
    if (!f) {
      logTerminal('No file open to run.', 'err');
      return;
    }
    syncEditor();
    if (isWebWorkspace()) {
      refreshPreview();
      logTerminal(`Refreshed live preview for ${f.name}.`, 'sys');
      return;
    }

    logTerminal(`> Run ${f.name}`, 'user');
    try {
      const res = await fetch('/execute/', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ filename: f.name, code: f.content }),
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(data.detail || `Execution failed (${res.status})`);

      if (data.stdout) logTerminal(data.stdout, 'sys');
      if (data.stderr) logTerminal(data.stderr, data.ok ? 'sys' : 'err');
      logTerminal(`Finished (exit code ${data.exit_code}, ${data.duration_ms ?? 0} ms)`, data.ok ? 'ai' : 'err');

      if (!data.ok && state.autoFix) {
        logTerminal('Auto-Fix is ON — sending runtime error to AI...', 'ai');
        await runAiAction('fix', `Fix this execution error:\n${data.stderr || ''}`);
      }
    } catch (err) {
      logTerminal(err?.message || String(err), 'err');
    }
  }

  // ── AI Terminal Input & Auto-Suggestions ──
  function updateAutocomplete(val) {
    const box = $('autocompleteBox');
    const q = val.trim().toLowerCase();
    if (!q.startsWith('/')) {
      box.classList.add('hidden');
      return;
    }
    const matches = TERMINAL_COMMANDS.filter((c) => c.cmd.startsWith(q));
    if (!matches.length) {
      box.classList.add('hidden');
      return;
    }
    box.innerHTML = matches.map((m) =>
      `<button type="button" class="ac-item" data-ac="${esc(m.cmd)}"><span>${esc(m.cmd)}</span><small>${esc(m.desc)}</small></button>`
    ).join('');
    box.classList.remove('hidden');
  }

  async function handleTerminalCommand(raw) {
    const text = raw.trim();
    if (!text) return;
    $('autocompleteBox').classList.add('hidden');

    if (text === '/clear') {
      $('terminalLog').innerHTML = '';
      return;
    }
    if (text === '/autopilot' || text.startsWith('/autopilot ')) {
      return runHandsFreeAutopilot(text.slice(10).trim());
    }
    if (text === '/suggest') {
      return proposeContextualProjectUpgrade();
    }
    if (text.startsWith('/create ')) {
      const idea = text.slice(8).trim();
      startNewProject('ai-created-project');
      await runRepoAction('generate', idea);
      if (state.handsFree && state.files.size) await proposeContextualProjectUpgrade('generated project');
      return;
    }
    if (text === '/design' || text.startsWith('/design ')) {
      return runRepoAction('transform', text.slice(7).trim());
    }
    if (text === '/optimize' || text.startsWith('/optimize ')) {
      return runRepoAction('improve', `Optimize performance, resource usage, and modularity: ${text.slice(9).trim()}`);
    }
    if (text === '/transform') return runRepoAction('transform');
    if (text === '/project-improve') return runRepoAction('improve');
    if (text === '/project-fix') return runRepoAction('fix');
    if (text.startsWith('/generate ')) {
      const idea = text.slice(10).trim();
      startNewProject('ai-generated-app');
      return runRepoAction('generate', idea);
    }
    if (text.startsWith('/project-update ')) return runRepoAction('update', text.slice(16).trim());
    if (text === '/fix') return runAiAction('fix');
    if (text === '/improve') return runAiAction('improve');
    if (text === '/analyze') return runAiAction('analyze');
    if (text === '/security') return runAiAction('security');
    if (text === '/tests') return runAiAction('tests');
    if (text === '/run') return runActiveFile();
    if (text.startsWith('/update ')) return runAiAction('update', text.slice(8).trim());
    if (text.startsWith('/import ')) return importGithubRepo(text.slice(8).trim());
    if (/^(https?:\/\/)?(www\.)?github\.com\/[\w.-]+\/[\w.-]+/i.test(text)) {
      return importGithubRepo(text);
    }

    const promptText = text === '/explain' ? 'Explain what this code does clearly.' : text;
    logTerminal(`> ${promptText}`, 'user');
    const f = current();
    syncEditor();

    try {
      const res = await fetch('/chatbot/', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          message: promptText,
          code: f ? f.content : '',
          filename: f ? f.name : '',
          language: f ? f.language : '',
          apiKey: (localStorage.getItem('bf-groq-key') || '').trim() || undefined,
          geminiKey: (localStorage.getItem('bf-gemini-key') || '').trim() || undefined,
        }),
      });
      const data = await res.json().catch(() => ({}));
      logTerminal(data.reply || data.detail || 'No response from AI.', 'ai');
    } catch (err) {
      logTerminal(`AI Error: ${err?.message || String(err)}`, 'err');
    }
  }

  function createFallbackEditor() {
    const host = $('monaco');
    if (!host || host.querySelector('textarea')) return;
    const ta = document.createElement('textarea');
    ta.spellcheck = false;
    ta.style.cssText = 'width:100%;height:100%;border:0;outline:none;resize:none;padding:16px;background:var(--bg);color:var(--text);font:14px/1.6 var(--mono);tab-size:4;';
    host.appendChild(ta);
    state.editor = {
      getValue: () => ta.value,
      setValue: (v) => { ta.value = String(v ?? ''); },
      focus: () => ta.focus(),
      layout: () => {},
      getModel: () => null,
      updateOptions: () => {},
    };
    ta.addEventListener('input', (ev) => {
      if (state.suppressChange || !state.active) return;
      const isLargePaste = ev?.inputType === 'insertFromPaste' || (ev?.data && ev.data.length > 120);
      syncEditor();
      scheduleAutoFetchContext();
      scheduleLiveHandsFreeCheck(Boolean(isLargePaste));
      if (state.livePreview && isWebWorkspace()) {
        clearTimeout(state.previewTimer);
        state.previewTimer = setTimeout(refreshPreview, 400);
      }
    });
  }

  function initMonaco(retries = 20) {
    if (typeof window.require !== 'function') {
      if (retries > 0) {
        setTimeout(() => initMonaco(retries - 1), 150);
      } else {
        createFallbackEditor();
      }
      return;
    }
    try {
      window.require.config({ paths: { vs: 'https://cdn.jsdelivr.net/npm/monaco-editor@0.52.2/min/vs' } });
      window.require(['vs/editor/editor.main'], () => {
        state.monaco = window.monaco;
        const activeBeforeLoad = current();
        $('monaco').innerHTML = '';
        state.editor = window.monaco.editor.create($('monaco'), {
          value: activeBeforeLoad ? activeBeforeLoad.content : '',
          language: activeBeforeLoad ? activeBeforeLoad.language : 'plaintext',
          theme: state.theme === 'light' ? 'vs' : 'vs-dark',
          automaticLayout: true,
          fontSize: 14,
          lineHeight: 22,
          fontFamily: 'JetBrains Mono, SFMono-Regular, Consolas, monospace',
          minimap: { enabled: state.minimap },
          scrollBeyondLastLine: false,
          smoothScrolling: true,
          tabSize: 4,
        });

        state.editor.onDidChangeModelContent((ev) => {
          if (state.suppressChange || !state.active) return;
          const insertedLen = (ev?.changes || []).reduce((acc, c) => acc + (c.text ? c.text.length : 0), 0);
          const isLargePaste = insertedLen > 120;
          syncEditor();
          scheduleAutoFetchContext();
          scheduleLiveHandsFreeCheck(isLargePaste);
          if (state.livePreview && isWebWorkspace()) {
            clearTimeout(state.previewTimer);
            state.previewTimer = setTimeout(refreshPreview, 400);
          }
        });
      }, () => createFallbackEditor());
    } catch {
      createFallbackEditor();
    }
  }


  function openNewProjectModal(focusPrompt = false) {
    const modal = $('newProjectModal');
    if (!modal) return;
    if ($('newProjectNameInput')) $('newProjectNameInput').value = '';
    if ($('newProjectPromptInput')) $('newProjectPromptInput').value = '';
    modal.classList.remove('hidden');
    const target = focusPrompt ? $('newProjectPromptInput') : $('newProjectNameInput');
    target?.focus();
  }

  function openGithubImportModal() {
    const modal = $('githubModal');
    if (!modal) return;
    if ($('githubStatusMsg')) {
      $('githubStatusMsg').textContent = '';
      $('githubStatusMsg').className = 'modal-msg';
    }
    modal.classList.remove('hidden');
    $('githubUrlInput')?.focus();
  }

  function openSwitchProjectModal() {
    const listEl = $('savedProjectsList');
    const store = readSavedProjects();
    const projects = Object.values(store).sort((a, b) => (b.updatedAt || '').localeCompare(a.updatedAt || ''));
    if (!projects.length) {
      listEl.innerHTML = '<div class="t-entry sys">No saved projects yet. Use Project -> New Project or Import Project.</div>';
    } else {
      listEl.innerHTML = projects.map((p) => {
        const count = Object.keys(p.files || {}).length;
        const activeTag = p.id === state.projectId ? ' (current)' : '';
        return `<button type="button" class="btn" style="justify-content:space-between;width:100%" data-load-proj="${esc(p.id)}">` +
          `<span><strong>${esc(p.name)}</strong>${activeTag}</span>` +
          `<span style="color:var(--muted)">${count} file${count === 1 ? '' : 's'}</span>` +
          `</button>`;
      }).join('');
    }
    $('switchProjectModal').classList.remove('hidden');
  }

  function init() {
    try {

    document.body.classList.toggle('light', state.theme === 'light');
    updateHandsFreeUi();
    renderRecentProjectsStrip();
    refreshAiAvailability();

    if ($('folderNavBtn')) {
      $('folderNavBtn').onclick = (e) => { e.stopPropagation(); openFolderNavDropdown($('folderNavBtn')); };
    }
    if ($('fileNavBtn')) {
      $('fileNavBtn').onclick = (e) => { e.stopPropagation(); openFileNavDropdown($('fileNavBtn')); };
    }
    if ($('drawerCollapseAllBtn')) {
      $('drawerCollapseAllBtn').onclick = () => {
        if (state.collapsedFolders.size) {
          state.collapsedFolders.clear();
        } else {
          state.files.forEach((f) => {
            const parts = f.name.split('/');
            let acc = '';
            for (let i = 0; i < parts.length - 1; i++) {
              acc = acc ? `${acc}/${parts[i]}` : parts[i];
              state.collapsedFolders.add(acc);
            }
          });
        }
        renderTabsAndFiles();
      };
    }

    // Top Nav Dropdowns (File, View, Run, AI, Project)
    document.querySelectorAll('.nav-btn[data-menu]').forEach((btn) => {
      btn.onclick = (e) => {
        e.stopPropagation();
        const menu = $(btn.dataset.menu);
        const wasHidden = menu.classList.contains('hidden');
        document.querySelectorAll('.menu-dropdown').forEach((m) => m.classList.add('hidden'));
        document.querySelectorAll('.nav-btn, .path-pill').forEach((b) => b.classList.remove('open'));
        if (wasHidden) {
          const r = btn.getBoundingClientRect();
          menu.style.left = `${r.left}px`;
          menu.classList.remove('hidden');
          btn.classList.add('open');
        }
      };
    });
    document.addEventListener('click', () => {
      document.querySelectorAll('.menu-dropdown').forEach((m) => m.classList.add('hidden'));
      document.querySelectorAll('.nav-btn, .path-pill').forEach((b) => b.classList.remove('open'));
    });

    // Global Command Delegation
    document.addEventListener('click', async (e) => {
      const cmd = e.target.closest('[data-cmd]')?.dataset.cmd;
      if (cmd) {
        if (cmd === 'run-autopilot') await runHandsFreeAutopilot();
        if (cmd === 'suggest-now') await proposeContextualProjectUpgrade();
        if (cmd === 'toggle-handsfree') toggleHandsFree();
        if (cmd === 'new-project' || cmd === 'new-project-ai') {
          $('newProjectNameInput').value = '';
          $('newProjectPromptInput').value = '';
          $('newProjectModal').classList.remove('hidden');
          (cmd === 'new-project-ai' ? $('newProjectPromptInput') : $('newProjectNameInput')).focus();
        }
        if (cmd === 'switch-project') openSwitchProjectModal();
        if (cmd === 'new-file') { $('newFileModal').classList.remove('hidden'); $('newFileInput').focus(); }
        if (cmd === 'new-folder') { $('newFolderModal').classList.remove('hidden'); $('newFolderInput').focus(); }
        if (cmd === 'load-sample') openFile('main.py', SAMPLE_CODE);
        if (cmd === 'open-files') $('fileInput').click();
        if (cmd === 'open-folder') $('folderInput').click();
        if (cmd === 'github-import') { openGithubImportModal(); }
        if (cmd === 'github-push') {
          $('pushStatusMsg').textContent = '';
          if (state.lastRepo) { $('pushRepoInput').value = state.lastRepo.url; $('pushBranchInput').value = state.lastRepo.branch; }
          $('pushScopeInput').value = $('pushAllFilesToggle')?.checked ? 'All project files' : (current()?.name || 'Active file');
          $('githubPushModal').classList.remove('hidden');
        }
        if (cmd === 'save-file') {
          const f = current();
          if (f) {
            syncEditor();
            f.original = f.content;
            f.dirty = false;
            renderTabsAndFiles();
            persistCurrentProject();
            if (state.autoImprove) await runAiAction('improve');
          }
        }
        if (cmd === 'find-file') { $('fileDrawer').classList.remove('hidden'); $('fileFilterInput')?.focus(); requestAnimationFrame(() => state.editor?.layout()); }
        if (cmd === 'rename-file') {
          const f = current();
          if (f) { $('renameFileInput').value = f.name; $('renameModal').classList.remove('hidden'); $('renameFileInput').focus(); }
        }
        if (cmd === 'download-zip') openDownloadZipModal(true);
        if (cmd === 'download-updates-zip') openDownloadZipModal(true);
        if (cmd === 'close-file' && current()) closeFile(current().name);
        if (cmd === 'toggle-files') { $('fileDrawer').classList.toggle('hidden'); requestAnimationFrame(() => state.editor?.layout()); }
        if (cmd === 'toggle-terminal') { $('aiTerminalDrawer').classList.toggle('hidden'); requestAnimationFrame(() => state.editor?.layout()); }
        if (cmd === 'toggle-preview') { $('previewPane').classList.toggle('hidden'); requestAnimationFrame(() => state.editor?.layout()); }
        if (cmd === 'toggle-minimap') {
          state.minimap = !state.minimap;
          localStorage.setItem('bf-minimap', state.minimap ? '1' : '0');
          state.editor?.updateOptions({ minimap: { enabled: state.minimap } });
        }
        if (cmd === 'toggle-theme') {
          state.theme = state.theme === 'dark' ? 'light' : 'dark';
          localStorage.setItem('bf-theme', state.theme);
          document.body.classList.toggle('light', state.theme === 'light');
          state.monaco?.editor.setTheme(state.theme === 'light' ? 'vs' : 'vs-dark');
        }
        if (cmd === 'run-code') runActiveFile();
        if (cmd === 'clear-terminal') $('terminalLog').innerHTML = '';
        if (cmd === 'open-terminal') { showTerminal(true); $('terminalInput').focus(); }
        if (cmd === 'open-settings') {
          if ($('storageQuotaInfo') && typeof getStorageQuotaReport === 'function') {
            const q = getStorageQuotaReport();
            $('storageQuotaInfo').textContent = `Local cache: ~${q.localStorageApproxKB} KB • IndexedDB: ${q.indexedDbEnabled ? 'Active' : 'Unavailable'}`;
          }
          $('settingsModal').classList.remove('hidden');
        }
      }

      const loadProjId = e.target.closest('[data-load-proj]')?.dataset.loadProj;
      if (loadProjId) {
        loadSavedProject(loadProjId);
        $('switchProjectModal').classList.add('hidden');
      }

      const repoAiMode = e.target.closest('[data-repo-ai]')?.dataset.repoAi;
      if (repoAiMode) {
        if (repoAiMode === 'update') {
          $('repoUpdateModal').classList.remove('hidden');
          $('repoUpdateInput').focus();
        } else {
          runRepoAction(repoAiMode);
        }
      }

      const aiMode = e.target.closest('[data-ai]')?.dataset.ai;
      if (aiMode) {
        if (aiMode === 'update') {
          $('updateModal').classList.remove('hidden');
          $('updateInstructionInput').focus();
        } else {
          runAiAction(aiMode);
        }
      }

      const tab = e.target.closest('[data-tab]');
      if (tab && !e.target.closest('[data-close-tab]')) activateFile(tab.dataset.tab);

      const closeTab = e.target.closest('[data-close-tab]');
      if (closeTab) { e.stopPropagation(); closeFile(closeTab.dataset.closeTab); }

      const folderToggle = e.target.closest('[data-folder-toggle]');
      if (folderToggle) {
        const dirPath = folderToggle.dataset.folderToggle;
        if (state.collapsedFolders.has(dirPath)) state.collapsedFolders.delete(dirPath);
        else state.collapsedFolders.add(dirPath);
        renderTabsAndFiles();
      }

      const pickFolder = e.target.closest('[data-pick-folder]');
      if (pickFolder) {
        const targetDir = pickFolder.dataset.pickFolder;
        state.collapsedFolders.delete(targetDir);
        $('fileDrawer').classList.remove('hidden');
        const firstInDir = [...state.files.values()]
          .filter((f) => folderOf(f.name) === targetDir)
          .sort((a, b) => a.name.localeCompare(b.name))[0];
        if (firstInDir) activateFile(firstInDir.name);
        else renderTabsAndFiles();
      }

      const pickFile = e.target.closest('[data-pick-file]');
      if (pickFile) {
        activateFile(pickFile.dataset.pickFile);
        setStudioView('editor');
      }

      const fileItem = e.target.closest('[data-file-item]');
      if (fileItem) activateFile(fileItem.dataset.fileItem);

      const openActWin = e.target.closest('[data-open-action-win]')?.dataset.openActionWin;
      if (openActWin) {
        openActionDestinationWindow(openActWin);
        return;
      }
      const destAct = e.target.closest('[data-dest-action]')?.dataset.destAction;
      if (destAct) {
        $('destActionMenu')?.classList.add('hidden');
        openActionDestinationWindow(destAct);
        runActionDestinationJob();
        return;
      }
      const destStack = e.target.closest('[data-dest-stack]')?.dataset.destStack;
      if (destStack) {
        $('destActionMenu')?.classList.add('hidden');
        if (destStack === 'undo' && destWinState.undoStack.length) {
          destWinState.redoStack.push(JSON.parse(JSON.stringify(destWinState.proposedFiles || {})));
          destWinState.proposedFiles = destWinState.undoStack.pop();
          renderActionDestinationContent();
        } else if (destStack === 'redo' && destWinState.redoStack.length) {
          destWinState.undoStack.push(JSON.parse(JSON.stringify(destWinState.proposedFiles || {})));
          destWinState.proposedFiles = destWinState.redoStack.pop();
          renderActionDestinationContent();
        } else if (destStack === 'reset') {
          pushDestUndo();
          destWinState.proposedFiles = { ...(destWinState.beforeFiles || {}) };
          renderActionDestinationContent();
        } else if (destStack === 'git-revert') {
          const p = destWinState.activeFile || state.active || 'README.md';
          try { navigator.clipboard?.writeText(`git checkout -- ${p}`); } catch {}
          logTerminal(`Copied rollback command: git checkout -- ${p}`, 'sys');
        }
        return;
      }
      const destTab = e.target.closest('[data-dest-tab]')?.dataset.destTab;
      if (destTab) {
        setDestTab(destTab);
        return;
      }
      const destPreset = e.target.closest('[data-dest-preset]')?.dataset.destPreset;
      if (destPreset && $('actionDestPromptInput')) {
        const cur = $('actionDestPromptInput').value.trim();
        $('actionDestPromptInput').value = cur ? `${cur} ${destPreset}` : destPreset;
        return;
      }
      const studioViewBtn = e.target.closest('[data-studio-view]');
      if (studioViewBtn) {
        setStudioView(studioViewBtn.dataset.studioView);
      }

      const openInEditor = e.target.closest('[data-open-in-editor]');
      if (openInEditor) {
        activateFile(openInEditor.dataset.openInEditor);
        setStudioView('editor');
      }

      const undoBtn = e.target.closest('[data-hist-undo-notif]');
      if (undoBtn) {
        restoreHistoryPoint(undoBtn.dataset.histUndoFile || '', undoBtn.dataset.histUndoNotif || '');
        return;
      }
      const histNotifFile = e.target.closest('[data-hist-notify-file]')?.dataset.histNotifyFile;
      if (histNotifFile) {
        historyUiState.selectedFilePath = histNotifFile;
        setHistorySection('history');
        setHistorySubView('split');
        renderHistoryView();
      }

      const histProjBtn = e.target.closest('[data-hist-proj]');
      if (histProjBtn) {
        historyUiState.selectedProjectId = histProjBtn.dataset.histProj;
        historyUiState.selectedFilePath = null;
        renderHistoryView();
        const store = readSavedProjects();
        const proj = store[historyUiState.selectedProjectId];
        $('histProjectsDrawer')?.classList.remove('collapsed');
        openHistoryBatchInfo(proj);
        if (proj) renderHistorySubNotifications(proj);
        const subPanel = $('historySubNotificationsPanel');
        if (subPanel) {
          subPanel.classList.remove('hidden', 'collapsed');
          $('toggleHistSubNotifyBtn')?.setAttribute('aria-expanded', 'true');
          const tw = $('toggleHistSubNotifyBtn')?.querySelector('.twisty');
          if (tw) tw.textContent = '▾';
          subPanel.scrollIntoView({ block: 'nearest' });
        }
      }
      const alertProjBtn = e.target.closest('[data-alert-proj]');
      if (alertProjBtn) {
        const pid = alertProjBtn.dataset.alertProj;
        drawerState.selectedAlertProjId = pid;
        historyUiState.selectedProjectId = pid;
        renderAlertsSection();
        const store = readSavedProjects();
        const proj = store[pid];
        const pAlerts = (state.pendingAlerts || []).filter((a) => a.projectId === pid || a.projectLabel === (proj?.lastRepo?.label || proj?.name));
        openAlertBatchInfo(proj, pAlerts);
      }

      const histFileBtn = e.target.closest('[data-hist-file]');
      if (histFileBtn) {
        historyUiState.selectedFilePath = histFileBtn.dataset.histFile;
        renderHistoryView();
      }

      const histSecBtn = e.target.closest('[data-hist-section]');
      if (histSecBtn) {
        setHistorySection(histSecBtn.dataset.histSection);
      }

      const histSubBtn = e.target.closest('[data-hist-subview]');
      if (histSubBtn) {
        setHistorySection('history');
        setHistorySubView(histSubBtn.dataset.histSubview);
      }

      const alertSubBtn = e.target.closest('[data-alert-subview]');
      if (alertSubBtn) {
        setHistorySection('alerts');
        setAlertSubView(alertSubBtn.dataset.alertSubview);
      }

      const inspectAlertId = e.target.closest('[data-inspect-alert]')?.dataset.inspectAlert;
      if (inspectAlertId) {
        state.selectedAlertId = inspectAlertId;
        setHistorySection('alerts');
      }

      const approveAlertId = e.target.closest('[data-approve-alert]')?.dataset.approveAlert;
      if (approveAlertId) {
        const target = state.pendingAlerts.find((a) => a.id === approveAlertId);
        state.pendingAlerts = state.pendingAlerts.filter((a) => a.id !== approveAlertId);
        updateDiffBadgeCount();
        renderAlertsSection();
        if (typeof target?.onProceed === 'function') await target.onProceed();
      }

      const vpBtn = e.target.closest('[data-viewport]');
      if (vpBtn) {
        document.querySelectorAll('.webview-viewports .vp-btn').forEach((b) => b.classList.remove('active'));
        vpBtn.classList.add('active');
        const frame = $('fullWebPreviewFrame');
        if (frame) frame.style.width = vpBtn.dataset.viewport;
      }

      const closeModal = e.target.closest('[data-close]');
      if (closeModal) $(closeModal.dataset.close)?.classList.add('hidden');

      const suggest = e.target.closest('[data-suggest]');
      if (suggest) {
        const val = suggest.dataset.suggest;
        if (val.endsWith(' ')) {
          $('terminalInput').value = val;
          $('terminalInput').focus();
        } else {
          handleTerminalCommand(val);
        }
      }

      const ac = e.target.closest('[data-ac]');
      if (ac) {
        const val = ac.dataset.ac;
        $('autocompleteBox').classList.add('hidden');
        if (val.endsWith(' ')) {
          $('terminalInput').value = val;
          $('terminalInput').focus();
        } else {
          $('terminalInput').value = '';
          handleTerminalCommand(val);
        }
      }
    });

    // Empty Overlay & Drawer Buttons
    
    if ($('toggleHandsFree')) {
      $('toggleHandsFree').checked = state.handsFree;
      $('toggleHandsFree').onchange = (e) => toggleHandsFree(e.target.checked);
    }
    if ($('dismissSuggestionBtn')) {
      $('dismissSuggestionBtn').onclick = () => {
        state.pendingSuggestion = null;
        $('suggestionConfirmModal').classList.add('hidden');
      };
    }
    if ($('proceedSuggestionBtn')) {
      $('proceedSuggestionBtn').onclick = async () => {
        const fn = state.pendingSuggestion;
        state.pendingSuggestion = null;
        $('suggestionConfirmModal').classList.add('hidden');
        if (typeof fn === 'function') await fn();
      };
    }
    if ($('startNewProjectBtn')) $('startNewProjectBtn').onclick = () => openNewProjectModal(true);
    $('startImportBtn').onclick = () => $('fileInput').click();
    if ($('startGithubBtn')) $('startGithubBtn').onclick = () => openGithubImportModal();
    $('drawerNewBtn').onclick = () => { $('newFileModal').classList.remove('hidden'); $('newFileInput').focus(); };
    $('drawerZipBtn').onclick = () => openDownloadZipModal(true);
    if ($('studioQuickTransformBtn')) $('studioQuickTransformBtn').onclick = () => runRepoAction('transform');
    if ($('studioQuickZipBtn')) $('studioQuickZipBtn').onclick = () => openDownloadZipModal(true);
    if ($('refreshArchBtn')) $('refreshArchBtn').onclick = () => runRepoAction('overview');
    if ($('backToPmBtn')) $('backToPmBtn').onclick = () => closeActionDestinationWindow();
    if ($('webViewBackBtn')) $('webViewBackBtn').onclick = () => setStudioView('architecture');
    if ($('editorBackBtn')) $('editorBackBtn').onclick = () => setStudioView('architecture');
    if ($('toggleEditorDiffBtn')) {
      $('toggleEditorDiffBtn').onclick = () => {
        const pane = $('editorDiffSplitPane');
        if (!pane) return;
        const hidden = pane.classList.toggle('hidden');
        $('toggleEditorDiffBtn').classList.toggle('active', !hidden);
        renderEditorDiffSplit();
        requestAnimationFrame(() => state.editor?.layout());
      };
    }
    if ($('actionDestRunBtn')) $('actionDestRunBtn').onclick = () => runActionDestinationJob();
    if ($('actionDestApplyBtn')) $('actionDestApplyBtn').onclick = () => applyActionDestinationChanges();
    if ($('actionDestUndoBtn')) {
      $('actionDestUndoBtn').onclick = () => {
        if (!destWinState.lastSnapshot) return;
        destWinState.lastSnapshot.forEach((oldVal, k) => {
          const f = state.files.get(k);
          if (f) {
            f.content = oldVal;
            f.dirty = f.content !== f.original;
          }
        });
        destWinState.lastSnapshot = null;
        $('actionDestUndoBtn')?.classList.add('hidden');
        persistCurrentProject(true);
        renderTabsAndFiles();
        if ($('actionDestLog')) $('actionDestLog').textContent = 'Reverted last applied destination changes.';
      };
    }
    if ($('destActionMenuBtn')) {
      $('destActionMenuBtn').onclick = (e) => {
        e.stopPropagation();
        $('destActionMenu')?.classList.toggle('hidden');
      };
    }
    if ($('destCodeTextarea')) {
      $('destCodeTextarea').oninput = () => syncDestinationBodies();
    }
    if ($('destPrevFileBtn') || $('destNextFileBtn')) {
      const stepFile = (delta) => {
        const keys = [...new Set([...Object.keys(destWinState.proposedFiles || {}), ...[...state.files.keys()].slice(0, 12)])];
        if (!keys.length) return;
        const i = Math.max(0, keys.indexOf(destWinState.activeFile));
        destWinState.activeFile = keys[(i + delta + keys.length) % keys.length];
        renderActionDestinationContent();
      };
      if ($('destPrevFileBtn')) $('destPrevFileBtn').onclick = () => stepFile(-1);
      if ($('destNextFileBtn')) $('destNextFileBtn').onclick = () => stepFile(1);
    }
    if ($('destFileSelect')) {
      $('destFileSelect').onchange = (e) => {
        destWinState.activeFile = e.target.value || null;
        renderActionDestinationContent();
      };
    }
    if ($('clearWorkGenBtn')) {
      $('clearWorkGenBtn').onclick = () => {
        const logEl = $('workGenLog');
        if (logEl) logEl.textContent = 'No active job. Click Fix Issues, UI & Design Polish, Optimize Code, or Security Review to watch live progress.';
        setWorkGenerator('Idle', 'Ready', '', false);
      };
    }
    if ($('refreshWebViewBtn')) $('refreshWebViewBtn').onclick = () => renderFullWebView();
    const stepHunk = (containerId, dir) => {
      const pre = $(containerId);
      if (!pre) return;
      const lines = [...pre.querySelectorAll('.diff-line.add, .diff-line.del')];
      if (!lines.length) return;
      const curIdx = lines.findIndex((el) => el.classList.contains('hunk-focus'));
      lines.forEach((el) => el.classList.remove('hunk-focus'));
      const nextIdx = curIdx === -1 ? (dir > 0 ? 0 : lines.length - 1) : (curIdx + dir + lines.length) % lines.length;
      const target = lines[nextIdx];
      target.classList.add('hunk-focus');
      target.scrollIntoView({ block: 'center' });
    };
    if ($('histPrevHunkBtn')) $('histPrevHunkBtn').onclick = () => stepHunk('diffModifiedPre', -1);
    if ($('histNextHunkBtn')) $('histNextHunkBtn').onclick = () => stepHunk('diffModifiedPre', 1);
    if ($('alertPrevHunkBtn')) $('alertPrevHunkBtn').onclick = () => stepHunk('alertDiffAfterPre', -1);
    if ($('alertNextHunkBtn')) $('alertNextHunkBtn').onclick = () => stepHunk('alertDiffAfterPre', 1);
    if ($('histChangesOnlyBtn')) {
      $('histChangesOnlyBtn').onclick = () => {
        const active = $('historyViewPane')?.classList.toggle('changes-only-hist');
        $('histChangesOnlyBtn').classList.toggle('active', Boolean(active));
      };
    }
    if ($('alertChangesOnlyBtn')) {
      $('alertChangesOnlyBtn').onclick = () => {
        const active = $('historyViewPane')?.classList.toggle('changes-only-alert');
        $('alertChangesOnlyBtn').classList.toggle('active', Boolean(active));
      };
    }
    const syncScrollPair = (aId, bId) => {
      const a = $(aId), b = $(bId);
      if (!a || !b) return;
      let lock = false;
      a.addEventListener('scroll', () => {
        if (lock) return; lock = true; b.scrollTop = a.scrollTop; requestAnimationFrame(() => { lock = false; });
      });
      b.addEventListener('scroll', () => {
        if (lock) return; lock = true; a.scrollTop = b.scrollTop; requestAnimationFrame(() => { lock = false; });
      });
    };
    syncScrollPair('diffOriginalPre', 'diffModifiedPre');
    syncScrollPair('alertDiffBeforePre', 'alertDiffAfterPre');
    if ($('historyChangedSelect')) {
      $('historyChangedSelect').onchange = (e) => {
        historyUiState.selectedFilePath = e.target.value || null;
        renderHistoryView();
      };
    }
    if ($('historySelectedProjTitleBtn')) {
      $('historySelectedProjTitleBtn').onclick = null;
    }
    if ($('toggleHistSubNotifyBtn')) {
      $('toggleHistSubNotifyBtn').onclick = () => {
        const panel = $('historySubNotificationsPanel');
        if (!panel) return;
        const collapsed = panel.classList.toggle('collapsed');
        $('toggleHistSubNotifyBtn').setAttribute('aria-expanded', String(!collapsed));
        const tw = $('toggleHistSubNotifyBtn').querySelector('.twisty');
        if (tw) tw.textContent = collapsed ? '▸' : '▾';
      };
    }
    if ($('closeHistSubNotifyBtn')) {
      $('closeHistSubNotifyBtn').onclick = () => {
        $('historySubNotificationsPanel')?.classList.add('hidden');
      };
    }
    if ($('histCopyGitRevertBtn')) {
      $('histCopyGitRevertBtn').onclick = async () => {
        const path = historyUiState.selectedFilePath || state.active || 'README.md';
        const cmd = `git checkout -- ${path}`;
        try { await navigator.clipboard?.writeText(cmd); } catch {}
        logTerminal(`Copied rollback command: ${cmd}`, 'sys');
      };
    }
    if ($('archFolderFilterInput')) {
      $('archFolderFilterInput').oninput = () => renderArchitectureView();
    }
    if ($('histUndoPointBtn')) {
      $('histUndoPointBtn').onclick = () => {
        const selected = $('historyChangedSelect')?.value || historyUiState.selectedFilePath || '';
        restoreHistoryPoint(selected, '', false);
      };
    }
    if ($('histResetBaselineBtn')) {
      $('histResetBaselineBtn').onclick = () => {
        const selected = $('historyChangedSelect')?.value || historyUiState.selectedFilePath || '';
        restoreHistoryPoint(selected, '', true);
      };
    }
    if ($('forgetGhTokenBtn')) {
      $('forgetGhTokenBtn').onclick = () => {
        localStorage.removeItem('bf-gh-token');
        if ($('pushTokenInput')) $('pushTokenInput').value = '';
        if ($('rememberTokenToggle')) $('rememberTokenToggle').checked = false;
        if ($('pushStatusMsg')) {
          $('pushStatusMsg').textContent = 'Stored GitHub token removed from browser.';
          $('pushStatusMsg').className = 'modal-msg ok';
        }
      };
    }
    if ($('histDownloadZipBtn')) $('histDownloadZipBtn').onclick = () => openDownloadZipModal(true);
    if ($('alertApproveBtn')) {
      $('alertApproveBtn').onclick = async () => {
        const id = state.selectedAlertId;
        if (!id) return;
        const target = state.pendingAlerts.find((a) => a.id === id);
        if (target && target.targetPath && typeof target.afterText === 'string') {
          const f = state.files.get(target.targetPath);
          if (f) {
            if (typeof pushFileCheckpoint === 'function') pushFileCheckpoint(f, 'Approved Alert');
            f.content = target.afterText;
            f.dirty = f.content !== f.original;
            f.changeReason = 'Approved';
            f.updatedAt = new Date().toISOString();
            if (state.active === target.targetPath && state.editor) {
              state.suppressChange = true;
              state.editor.setValue(f.content);
              state.suppressChange = false;
            }
          }
          recordProjectNotifications([{
            path: target.targetPath,
            reason: 'Approved',
            detail: target.changeFocus || 'Approved alert change',
          }], 'approve');
          persistCurrentProject(true);
          renderTabsAndFiles();
        }
        state.pendingAlerts = state.pendingAlerts.filter((a) => a.id !== id);
        state.selectedAlertId = state.pendingAlerts[0]?.id || null;
        updateDiffBadgeCount();
        renderAlertsSection();
        if (!state.pendingAlerts.length) {
          $('alertInfoDestinationPage')?.classList.add('hidden');
        }
        if (typeof target?.onProceed === 'function') await target.onProceed();
      };
    }
    if ($('alertDismissBtn')) {
      $('alertDismissBtn').onclick = () => {
        const id = state.selectedAlertId;
        if (!id) return;
        state.pendingAlerts = state.pendingAlerts.filter((a) => a.id !== id);
        state.selectedAlertId = state.pendingAlerts[0]?.id || null;
        updateDiffBadgeCount();
        renderAlertsSection();
        if (!state.pendingAlerts.length) {
          $('alertInfoDestinationPage')?.classList.add('hidden');
        }
      };
    }
    if ($('toggleHistProjDrawerBtn')) {
      $('toggleHistProjDrawerBtn').onclick = () => {
        const wrap = $('histProjectsDrawer');
        if (!wrap) return;
        const collapsed = wrap.classList.toggle('collapsed');
        $('toggleHistProjDrawerBtn').setAttribute('aria-expanded', String(!collapsed));
        const tw = $('toggleHistProjDrawerBtn').querySelector('.twisty');
        if (tw) tw.textContent = collapsed ? '▸' : '▾';
      };
    }
    if ($('toggleAlertProjDrawerBtn')) {
      $('toggleAlertProjDrawerBtn').onclick = () => {
        const wrap = $('alertProjectsDrawer');
        if (!wrap) return;
        const collapsed = wrap.classList.toggle('collapsed');
        $('toggleAlertProjDrawerBtn').setAttribute('aria-expanded', String(!collapsed));
        const tw = $('toggleAlertProjDrawerBtn').querySelector('.twisty');
        if (tw) tw.textContent = collapsed ? '▸' : '▾';
      };
    }
    if ($('openHistProjectsDrawerBtn')) {
      $('openHistProjectsDrawerBtn').onclick = () => {
        $('histProjectsDrawer')?.classList.toggle('collapsed');
      };
    }
    if ($('openAlertProjectsDrawerBtn')) {
      $('openAlertProjectsDrawerBtn').onclick = () => {
        $('alertProjectsDrawer')?.classList.toggle('collapsed');
      };
    }
    if ($('closeHistInfoPageBtn')) {
      $('closeHistInfoPageBtn').onclick = () => {
        drawerState.histInfoOpen = false;
        $('histInfoDestinationPage')?.classList.add('hidden');
      };
    }
    if ($('closeAlertInfoPageBtn')) {
      $('closeAlertInfoPageBtn').onclick = () => {
        drawerState.alertInfoOpen = false;
        $('alertInfoDestinationPage')?.classList.add('hidden');
      };
    }
    if ($('alertInfoApproveBtn')) {
      $('alertInfoApproveBtn').onclick = () => $('alertApproveBtn')?.click();
    }
    if ($('alertInfoDismissBtn')) {
      $('alertInfoDismissBtn').onclick = () => $('alertDismissBtn')?.click();
    }
    if ($('histOpenInEditorBtn')) {
      $('histOpenInEditorBtn').onclick = () => {
        if (historyUiState.selectedProjectId && historyUiState.selectedProjectId !== state.projectId) {
          loadSavedProject(historyUiState.selectedProjectId);
        }
        if (historyUiState.selectedFilePath && state.files.has(historyUiState.selectedFilePath)) {
          activateFile(historyUiState.selectedFilePath);
        }
        setStudioView('editor');
      };
    }
    if ($('downloadUpdatedZipBtn')) {
      $('downloadUpdatedZipBtn').onclick = async () => {
        $('downloadZipModal').classList.add('hidden');
        await downloadProjectZip(true);
      };
    }
    if ($('downloadCompleteZipBtn')) {
      $('downloadCompleteZipBtn').onclick = async () => {
        $('downloadZipModal').classList.add('hidden');
        await downloadProjectZip(false);
      };
    }
    if ($('drawerGithubBtn')) $('drawerGithubBtn').onclick = () => openGithubImportModal();
    $('drawerCloseBtn').onclick = () => { $('fileDrawer').classList.add('hidden'); requestAnimationFrame(() => state.editor?.layout()); };
    $('refreshPreviewBtn').onclick = refreshPreview;

    // New Project Modal Buttons
    $('createBlankProjectBtn').onclick = () => {
      const name = $('newProjectNameInput').value.trim() || 'new-project';
      $('newProjectModal').classList.add('hidden');
      startNewProject(name, { 'main.py': SAMPLE_CODE });
    };
    $('generateAiProjectBtn').onclick = async () => {
      const name = $('newProjectNameInput').value.trim() || 'ai-project';
      const prompt = $('newProjectPromptInput').value.trim();
      $('newProjectModal').classList.add('hidden');
      startNewProject(name);
      await runRepoAction('generate', prompt);
      if (state.handsFree && state.files.size) {
        await proposeContextualProjectUpgrade(name);
      }
    };

    // Terminal Controls
    if ($('collapseTermBtn')) {
      $('collapseTermBtn').onclick = () => {
        const drawer = $('aiTerminalDrawer');
        const minimized = drawer.classList.toggle('minimized');
        $('collapseTermBtn').textContent = minimized ? '▴' : '▾';
        requestAnimationFrame(() => state.editor?.layout());
      };
    }
    $('clearTermBtn').onclick = () => { $('terminalLog').innerHTML = ''; };
    $('closeTermBtn').onclick = () => { $('aiTerminalDrawer').classList.add('hidden'); requestAnimationFrame(() => state.editor?.layout()); };
    $('terminalInput').oninput = (e) => updateAutocomplete(e.target.value);
    $('terminalInput').onkeydown = (e) => {
      if (e.key === 'ArrowUp' && state.termHistory.length) {
        e.preventDefault();
        state.termHistoryIdx = state.termHistoryIdx < 0
          ? state.termHistory.length - 1
          : Math.max(0, state.termHistoryIdx - 1);
        $('terminalInput').value = state.termHistory[state.termHistoryIdx];
      } else if (e.key === 'ArrowDown' && state.termHistory.length) {
        e.preventDefault();
        if (state.termHistoryIdx >= state.termHistory.length - 1) {
          state.termHistoryIdx = -1;
          $('terminalInput').value = '';
        } else if (state.termHistoryIdx >= 0) {
          state.termHistoryIdx += 1;
          $('terminalInput').value = state.termHistory[state.termHistoryIdx];
        }
      }
    };
    $('terminalForm').onsubmit = (e) => {
      e.preventDefault();
      const v = $('terminalInput').value;
      if (v.trim()) {
        state.termHistory.push(v.trim());
        state.termHistoryIdx = -1;
      }
      $('terminalInput').value = '';
      handleTerminalCommand(v);
    };
    $('undoAiBtn').onclick = () => {
      if (state.previousRepoSnapshot) {
        for (const key of [...state.files.keys()]) {
          if (!state.previousRepoSnapshot.has(key)) {
            state.files.delete(key);
          }
        }
        state.previousRepoSnapshot.forEach((oldContent, name) => {
          const f = state.files.get(name);
          if (f) {
            f.content = oldContent;
            f.dirty = f.content !== f.original;
            if (state.active === name && state.editor) {
              state.suppressChange = true;
              state.editor.setValue(oldContent);
              state.suppressChange = false;
            }
          }
        });
        renderTabsAndFiles();
        if (state.studioView === 'history') renderHistoryView();
        if (state.studioView === 'architecture') renderArchitectureView();
        if (state.studioView === 'webview') renderFullWebView();
        persistCurrentProject();
        logTerminal('Reverted last whole-project AI update.', 'sys');
        state.previousRepoSnapshot = null;
        $('undoAiBtn').classList.add('hidden');
        return;
      }
      if (!state.previousCode) return;
      const f = state.files.get(state.previousCode.name);
      if (f) {
        f.content = state.previousCode.content;
        f.dirty = f.content !== f.original;
        if (state.active === f.name && state.editor) {
          state.suppressChange = true;
          state.editor.setValue(f.content);
          state.suppressChange = false;
        }
        renderTabsAndFiles();
        persistCurrentProject();
        logTerminal(`Reverted last AI change on ${f.name}.`, 'sys');
      }
      state.previousCode = null;
      $('undoAiBtn').classList.add('hidden');
    };

    // GitHub Push from Web UI
    const savedGhToken = () => (localStorage.getItem('bf-gh-token') || '').trim();
    if ($('pushTokenInput')) $('pushTokenInput').value = savedGhToken();
    if ($('rememberTokenToggle')) $('rememberTokenToggle').checked = Boolean(savedGhToken());

    if ($('confirmPushBtn')) {
      $('confirmPushBtn').onclick = async () => {
        const repoUrl = ($('pushRepoInput').value || state.lastRepo?.url || '').trim();
        const branch = ($('pushBranchInput').value || state.lastRepo?.branch || 'main').trim();
        const message = ($('pushMessageInput').value || 'Update from BugFalse').trim();
        const token = ($('pushTokenInput').value || savedGhToken()).trim();
        const pushAll = Boolean($('pushAllFilesToggle')?.checked);
        const msgEl = $('pushStatusMsg');

        if (!repoUrl || !token) {
          msgEl.textContent = 'Enter both a GitHub repository URL and a Personal Access Token.';
          msgEl.className = 'modal-msg err';
          return;
        }
        if (typeof guardGithubPushTarget === 'function') {
          const guardRes = guardGithubPushTarget(repoUrl, false);
          if (!guardRes.allowed) {
            msgEl.textContent = guardRes.reason;
            msgEl.className = 'modal-msg err';
            showTerminal();
            logTerminal(guardRes.reason, 'err');
            return;
          }
        }
        if ($('rememberTokenToggle')?.checked) localStorage.setItem('bf-gh-token', token);
        else localStorage.removeItem('bf-gh-token');
        syncEditor();

        const filesToPush = {};
        if (pushAll) {
          state.files.forEach((f) => { filesToPush[f.name] = f.content; });
        } else {
          const f = current();
          if (!f) {
            msgEl.textContent = 'No active file open to push.';
            msgEl.className = 'modal-msg err';
            return;
          }
          filesToPush[f.name] = f.content;
        }

        msgEl.textContent = 'Pushing changes to GitHub...';
        msgEl.className = 'modal-msg';
        showTerminal();
        logTerminal(`Pushing ${Object.keys(filesToPush).length} file(s) to ${repoUrl} (${branch})...`, 'sys');

        try {
          const res = await fetch('/github/push', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
              repo_url: repoUrl,
              branch,
              commit_message: message,
              token,
              files: filesToPush,
            }),
          });
          const data = await res.json().catch(() => ({}));
          if (!res.ok) throw new Error(data.detail || `Push failed (${res.status})`);

          Object.keys(filesToPush).forEach((name) => {
            const fileObj = state.files.get(name);
            if (fileObj) {
              fileObj.original = fileObj.content;
              fileObj.dirty = false;
            }
          });
          renderTabsAndFiles();
          persistCurrentProject();
          msgEl.textContent = `Pushed ${data.pushed_count} file(s) to ${data.owner}/${data.repo}@${data.branch}.`;
          msgEl.className = 'modal-msg ok';
          logTerminal(`Pushed ${data.pushed_count} file(s) to ${data.owner}/${data.repo}@${data.branch}: ${message}`, 'ai');
          setTimeout(() => $('githubPushModal').classList.add('hidden'), 650);
        } catch (err) {
          const errText = err?.message || String(err);
          msgEl.textContent = errText;
          msgEl.className = 'modal-msg err';
          logTerminal(`GitHub Push Error: ${errText}`, 'err');
        }
      };
    }

    // Modals
    $('githubFetchBtn').onclick = () => importGithubRepo($('githubUrlInput').value, $('githubBranchInput').value, $('githubSubpathInput').value, $('githubStatusMsg'));
    $('githubUrlInput').onkeydown = (e) => { if (e.key === 'Enter') $('githubFetchBtn').click(); };

    if ($('fileFilterInput')) {
      $('fileFilterInput').oninput = (e) => {
        state.fileFilter = e.target.value;
        renderTabsAndFiles();
      };
    }

    if ($('confirmRepoUpdateBtn')) {
      $('confirmRepoUpdateBtn').onclick = () => {
        const inst = $('repoUpdateInput').value.trim();
        if (!inst) return;
        $('repoUpdateModal').classList.add('hidden');
        $('repoUpdateInput').value = '';
        runRepoAction('update', inst);
      };
    }

    $('confirmUpdateBtn').onclick = () => {
      const inst = $('updateInstructionInput').value.trim();
      if (!inst) return;
      $('updateModal').classList.add('hidden');
      $('updateInstructionInput').value = '';
      runAiAction('update', inst);
    };

    $('createFileBtn').onclick = () => {
      const name = $('newFileInput').value.trim().replace(/^\/+/, '') || 'main.py';
      $('newFileModal').classList.add('hidden');
      openFile(name, '');
    };
    $('newFileInput').onkeydown = (e) => { if (e.key === 'Enter') $('createFileBtn').click(); };

    $('createFolderBtn').onclick = () => {
      const folder = $('newFolderInput').value.trim().replace(/^\/+|\/+$/g, '');
      $('newFolderModal').classList.add('hidden');
      $('newFolderInput').value = '';
      if (!folder) return;
      openFile(`${folder}/README.md`, `# ${folder.split('/').pop()}\n`);
    };
    $('newFolderInput').onkeydown = (e) => { if (e.key === 'Enter') $('createFolderBtn').click(); };

    $('confirmRenameBtn').onclick = () => {
      const f = current();
      const next = $('renameFileInput').value.trim().replace(/^\/+/, '');
      $('renameModal').classList.add('hidden');
      if (!f || !next || next === f.name || state.files.has(next)) return;
      state.files.delete(f.name);
      f.name = next;
      f.language = langFor(next);
      state.files.set(next, f);
      activateFile(next);
    };

    // Settings Toggles
    $('toggleAutoFix').checked = state.autoFix;
    $('toggleAutoFix').onchange = (e) => { state.autoFix = e.target.checked; localStorage.setItem('bf-autofix', state.autoFix ? '1' : '0'); };
    $('toggleAutoImprove').checked = state.autoImprove;
    $('toggleAutoImprove').onchange = (e) => { state.autoImprove = e.target.checked; localStorage.setItem('bf-autoimprove', state.autoImprove ? '1' : '0'); };
    $('toggleAutoFetch').checked = state.autoFetch;
    $('toggleAutoFetch').onchange = (e) => { state.autoFetch = e.target.checked; localStorage.setItem('bf-autofetch', state.autoFetch ? '1' : '0'); };
    $('toggleLivePreview').checked = state.livePreview;
    $('toggleLivePreview').onchange = (e) => { state.livePreview = e.target.checked; localStorage.setItem('bf-livepreview', state.livePreview ? '1' : '0'); };
    $('groqKeyInput').value = localStorage.getItem('bf-groq-key') || '';
    $('groqKeyInput').onchange = (e) => {
      localStorage.setItem('bf-groq-key', e.target.value.trim());
      refreshAiAvailability();
    };
    if ($('geminiKeyInput')) {
      $('geminiKeyInput').value = localStorage.getItem('bf-gemini-key') || '';
      $('geminiKeyInput').onchange = (e) => {
        localStorage.setItem('bf-gemini-key', e.target.value.trim());
        refreshAiAvailability();
      };
    }

    // File Upload & Drag-and-Drop
    const loadFiles = (list) => {
      const items = [...list].filter((f) => f.size <= 3 * 1024 * 1024);
      if (!items.length) return;
      let loaded = 0;
      items.forEach((file) => {
        const r = new FileReader();
        r.onload = () => {
          openFile(file.webkitRelativePath || file.name, r.result || '');
          loaded += 1;
          if (loaded === items.length) {
            setStudioView('architecture');
            if (state.handsFree) {
              clearTimeout(state.localBatchTimer);
              state.localBatchTimer = setTimeout(() => {
                triggerHandsFreeRepoOnboarding(`${items.length} imported file(s)`);
              }, 400);
            }
          }
        };
        r.readAsText(file);
      });
    };
    $('fileInput').onchange = (e) => { loadFiles(e.target.files); e.target.value = ''; };
    $('folderInput').onchange = (e) => { loadFiles(e.target.files); e.target.value = ''; };
    window.addEventListener('dragover', (e) => e.preventDefault());
    window.addEventListener('drop', (e) => { e.preventDefault(); if (e.dataTransfer.files.length) loadFiles(e.dataTransfer.files); });

    // Shortcuts
    document.addEventListener('keydown', (e) => {
      const mod = e.ctrlKey || e.metaKey;
      if (mod && e.key.toLowerCase() === 's') {
        e.preventDefault();
        const f = current();
        if (f) { syncEditor(); f.original = f.content; f.dirty = false; renderTabsAndFiles(); persistCurrentProject(); if (state.autoImprove) runAiAction('improve'); }
      }
      if (mod && e.key === 'Enter') { e.preventDefault(); runActiveFile(); }
      if (mod && e.shiftKey && e.key.toLowerCase() === 'g') {
        e.preventDefault();
        $('pushStatusMsg').textContent = '';
        if (state.lastRepo) { $('pushRepoInput').value = state.lastRepo.url; $('pushBranchInput').value = state.lastRepo.branch; }
        $('githubPushModal').classList.remove('hidden');
      }
      if (mod && e.altKey && e.key.toLowerCase() === 'f') { e.preventDefault(); runAiAction('fix'); }
      if (mod && e.altKey && e.key.toLowerCase() === 'i') { e.preventDefault(); runAiAction('improve'); }
      if (e.key === 'Escape') {
        if ($('destActionMenu') && !$('destActionMenu').classList.contains('hidden')) {
          $('destActionMenu').classList.add('hidden');
          return;
        }
        $('autocompleteBox').classList.add('hidden');
        document.querySelectorAll('.modal:not(.hidden), .menu-dropdown:not(.hidden)').forEach((el) => el.classList.add('hidden'));
      }
    });
      window.__BF_READY__ = true;
    } catch (err) {
      window.__BF_READY__ = false;
      console.warn('[BugFalse init]', err);
      const banner = document.createElement('div');
      banner.style.cssText = 'position:fixed;bottom:12px;right:12px;z-index:9999;background:#7f1d1d;color:#fff;padding:10px 14px;border-radius:8px;font:12px/1.4 system-ui;box-shadow:0 6px 18px rgba(0,0,0,.35)';
      banner.textContent = 'BugFalse UI init warning: ' + (err?.message || String(err));
      document.body?.appendChild(banner);
    }
  }

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', () => { init(); initMonaco(); });
  } else {
    init();
    initMonaco();
  }
})();


// ── BugFalse Studio Stages 1–4 Runtime Enhancements (Single-Bundle) ──
const BF_STUDIO_STAGES = {
  currentStage: 4,
  bundle: 'bugfalse-studio-stages-1-4.zip',
  primaryFiles: ['templates/index.html', 'static/css/styles.css', 'static/js/app.js'],
  quarantinedLegacy: ['static/app.js', 'static/js/chatbot.js', 'frontend.js', 'frontend-inline.js', 'static/styles.css'],
};

const BugFalseStorage = (() => {
  const DB_NAME = 'bugfalse_studio_db';
  const STORE = 'projects';
  let dbPromise = null;


  function openDb() {
    if (typeof indexedDB === 'undefined') return Promise.resolve(null);
    if (dbPromise) return dbPromise;
    dbPromise = new Promise((resolve) => {
      try {
        const req = indexedDB.open(DB_NAME, 1);
        req.onupgradeneeded = () => {
          const db = req.result;
          if (!db.objectStoreNames.contains(STORE)) {
            db.createObjectStore(STORE, { keyPath: 'id' });
          }
        };
        req.onsuccess = () => resolve(req.result);
        req.onerror = () => resolve(null);
      } catch {
        resolve(null);
      }
    });
    return dbPromise;
  }

  async function saveProjectSnapshot(projectRecord) {
    const db = await openDb();
    if (!db) return false;
    return new Promise((resolve) => {
      try {
        const tx = db.transaction(STORE, 'readwrite');
        tx.objectStore(STORE).put(projectRecord);
        tx.oncomplete = () => resolve(true);
        tx.onerror = () => resolve(false);
      } catch {
        resolve(false);
      }
    });
  }

  async function loadProjectSnapshot(id) {
    const db = await openDb();
    if (!db) return null;
    return new Promise((resolve) => {
      try {
        const tx = db.transaction(STORE, 'readonly');
        const req = tx.objectStore(STORE).get(id);
        req.onsuccess = () => resolve(req.result || null);
        req.onerror = () => resolve(null);
      } catch {
        resolve(null);
      }
    });
  }

  return { saveProjectSnapshot, loadProjectSnapshot };
})();

function buildProtectedTransformPrompt(basePrompt = '') {
  const guard = [
    'Preserve existing localization strings, headings, ARIA landmarks, and element IDs.',
    'Do not rewrite README.md unless explicitly requested.',
    'Report per-file 429/rate-limit skips explicitly instead of marking skipped files as upgraded.'
  ].join(' ');
  return basePrompt ? `${basePrompt} ${guard}` : guard;
}

function buildChangesManifest(filesMap) {
  const changes = [];
  if (!filesMap || typeof filesMap.forEach !== 'function') return changes;
  filesMap.forEach((f, path) => {
    if (f && f.dirty) {
      changes.push({
        path,
        language: f.language || 'text',
        reason: f.changeReason || 'Updated',
        updatedAt: f.updatedAt || new Date().toISOString(),
      });
    }
  });
  return changes;
}

function runStudioSmokeChecks() {
  const checks = {
    hasHeader: Boolean(document.querySelector('header')),
    hasStudioTabs: Boolean(document.getElementById('studioTabsBar')),
    hasHistoryPane: Boolean(document.getElementById('historyViewPane')),
    terminalHiddenOnOverview:
      document.getElementById('architectureView')?.classList.contains('hidden') === false
        ? Boolean(document.getElementById('aiTerminalDrawer')?.classList.contains('hidden'))
        : true,
    stage: BF_STUDIO_STAGES.currentStage,
  };
  return checks;
}

// ── Frontend Transformation v9 Helpers ──
const BF_FRONTEND_V9 = {
  version: '10.0.0',
  theme: 'elevated-dark-studio',
  features: ['glass-topbar', 'pill-studio-tabs', 'elevated-cards', 'cache-busted-assets'],
};

// ── BugFalse Studio v13 Audit Completion Module ──
const BF_AUDIT_V13 = {
  version: '13.0.0',
  indexedDbPrimary: true,
  checkpointStackLimit: 12,
  corpusGuardRepos: ['arjun939201/telvel', 'telvel'],
};

function pushFileCheckpoint(fileRecord, label = 'edit') {
  if (!fileRecord) return;
  if (!Array.isArray(fileRecord.checkpoints)) fileRecord.checkpoints = [];
  const snap = {
    id: `cp_${Date.now()}_${fileRecord.checkpoints.length + 1}`,
    label,
    content: fileRecord.content,
    timestamp: new Date().toISOString(),
  };
  const last = fileRecord.checkpoints[fileRecord.checkpoints.length - 1];
  if (!last || last.content !== snap.content) {
    fileRecord.checkpoints.push(snap);
    if (fileRecord.checkpoints.length > BF_AUDIT_V13.checkpointStackLimit) {
      fileRecord.checkpoints = fileRecord.checkpoints.slice(-BF_AUDIT_V13.checkpointStackLimit);
    }
  }
}

async function hydrateProjectRecord(projId, fallbackObj = null) {
  try {
    if (typeof BugFalseStorage !== 'undefined' && BugFalseStorage.loadProjectSnapshot) {
      const idbRec = await BugFalseStorage.loadProjectSnapshot(projId);
      if (idbRec && idbRec.files) return idbRec;
    }
  } catch {
    // Fallback to provided metadata object
  }
  return fallbackObj;
}

function scanHtmlForAlerts(htmlText, filePath = 'index.html') {
  const alerts = [];
  if (!htmlText) return alerts;
  const attrPattern = new RegExp('(?:src|href)=[\"\x27]([^\"\x27]+)[\"\x27]', 'gi');
  const srcMatches = [...htmlText.matchAll(attrPattern)];
  for (const m of srcMatches) {
    const ref = m[1] || '';
    if (ref.startsWith('http') || ref.startsWith('#') || ref.startsWith('data:') || ref.startsWith('mailto:')) continue;
    if (ref.includes('..') || ref.startsWith('/')) {
      alerts.push({
        path: filePath,
        type: 'asset-path',
        severity: 'medium',
        summary: `Check relative asset reference: ${ref}`,
      });
    }
  }
  const fixedMatches = htmlText.match(/position\s*:\s*fixed/gi) || [];
  if (fixedMatches.length > 2) {
    alerts.push({
      path: filePath,
      type: 'dom-overlap-risk',
      severity: 'medium',
      summary: `Multiple fixed-position elements (${fixedMatches.length}) detected; verify no overlap.`,
    });
  }
  return alerts;
}

function isCorpusRepoProtected(repoLabel = '', forceOverride = false) {
  if (forceOverride) return false;
  const norm = String(repoLabel || '').toLowerCase();
  return BF_AUDIT_V13.corpusGuardRepos.some((r) => norm.includes(r));
}

function approveAlertHunk(alertItem, applyFn) {
  if (!alertItem || typeof applyFn !== 'function') return false;
  applyFn(alertItem);
  alertItem.status = 'approved';
  alertItem.resolvedAt = new Date().toISOString();
  return true;
}

function getStorageQuotaReport() {
  let localBytes = 0;
  try {
    for (let i = 0; i < localStorage.length; i++) {
      const k = localStorage.key(i);
      const v = localStorage.getItem(k) || '';
      localBytes += (k.length + v.length) * 2;
    }
  } catch {
    localBytes = 0;
  }
  return {
    localStorageApproxKB: Math.round(localBytes / 1024),
    indexedDbEnabled: typeof indexedDB !== 'undefined',
    version: BF_AUDIT_V13.version,
  };
}


// ── BugFalse Studio v14 — Full Audit Closure, Reforms & Optimizations ──
const BF_STUDIO_V14 = {
  version: '14.0.0',
  autoFixScopeDefault: 'syntax-imports', // 'syntax-imports' | 'code-styles'
  undoModeDefault: 'local', // 'local' | 'git-cli'
  protectedRegions: ['README.md', 'i18n', 'aria-label', 'data-i18n'],
  telemetry: { requests: 0, rateLimited429: 0, skippedFiles: 0, lastProvider: 'none' },
};

function recordProviderTelemetry(provider = 'auto', status = 200, skipped = 0) {
  BF_STUDIO_V14.telemetry.requests += 1;
  BF_STUDIO_V14.telemetry.lastProvider = provider;
  if (Number(status) === 429) BF_STUDIO_V14.telemetry.rateLimited429 += 1;
  if (Number(skipped) > 0) BF_STUDIO_V14.telemetry.skippedFiles += Number(skipped);
  return { ...BF_STUDIO_V14.telemetry };
}

function revertFileToCheckpoint(fileRecord, checkpointId = '') {
  if (!fileRecord || !Array.isArray(fileRecord.checkpoints) || !fileRecord.checkpoints.length) {
    return false;
  }
  const target = checkpointId
    ? fileRecord.checkpoints.find((c) => c.id === checkpointId)
    : fileRecord.checkpoints[fileRecord.checkpoints.length - 1];
  if (!target) return false;
  fileRecord.content = target.content;
  fileRecord.dirty = fileRecord.content !== (fileRecord.original ?? fileRecord.content);
  return true;
}

function buildAlertsReportWithScan(projectRecord, htmlText = '', filePath = 'index.html') {
  const existing = Array.isArray(projectRecord?.alerts) ? projectRecord.alerts : [];
  const scanned = typeof scanHtmlForAlerts === 'function' ? scanHtmlForAlerts(htmlText, filePath) : [];
  const merged = [...existing];
  for (const s of scanned) {
    const dup = merged.some((e) => e.path === s.path && e.type === s.type && e.summary === s.summary);
    if (!dup) {
      merged.push({
        id: `al_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`,
        status: 'pending',
        ...s,
      });
    }
  }
  if (projectRecord) projectRecord.alerts = merged;
  return merged;
}

function resolveAlertItem(projectRecord, alertId, decision = 'approved') {
  if (!projectRecord || !Array.isArray(projectRecord.alerts)) return false;
  const item = projectRecord.alerts.find((a) => a.id === alertId);
  if (!item) return false;
  item.status = decision === 'dismissed' ? 'dismissed' : 'approved';
  item.resolvedAt = new Date().toISOString();
  return true;
}

function guardGithubPushTarget(repoSlug, overrideFlag = false) {
  if (typeof isCorpusRepoProtected === 'function' && isCorpusRepoProtected(repoSlug, overrideFlag)) {
    return {
      allowed: false,
      reason: `Blocked push to protected corpus repository "${repoSlug}". Enable explicit override to proceed.`,
    };
  }
  return { allowed: true, reason: 'OK' };
}

function buildExportBundleManifest(filesMap, includeManifest = true) {
  if (!includeManifest) return null;
  const changes = typeof buildChangesManifest === 'function' ? buildChangesManifest(filesMap) : [];
  return {
    studio: 'BugFalse Studio',
    version: BF_STUDIO_V14.version,
    generatedAt: new Date().toISOString(),
    telemetry: { ...BF_STUDIO_V14.telemetry },
    quota: typeof getStorageQuotaReport === 'function' ? getStorageQuotaReport() : null,
    changedCount: changes.length,
    changes,
  };
}

async function hydrateProjectFirst(projId, fallbackRecord = null) {
  if (typeof hydrateProjectRecord === 'function') {
    const idb = await hydrateProjectRecord(projId, null);
    if (idb && idb.files) {
      return { record: idb, source: 'indexeddb' };
    }
  }
  return { record: fallbackRecord, source: 'local-fallback' };
}
