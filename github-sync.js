(function () {
  'use strict';

  const DEFAULTS = {
    owner: 'zetabosiors',
    repo: 'ml2',          // Cambialo desde el panel si usás un repo privado (ej: 'ml2-data')
    branch: 'main',
    path: 'cupones.json',
    localKey: 'oa_saved_coupons_v1',
    debounceMs: 1200
  };

  const CFG_KEY = 'oa_gh_config_v1';
  const TOKEN_KEY = 'oa_gh_token_v1';
  const META_KEY = 'oa_gh_meta_v1';

  const origSetItem = Storage.prototype.setItem;
  const origGetItem = Storage.prototype.getItem;
  const origRemoveItem = Storage.prototype.removeItem;

  let internalWrite = false;
  let pushTimer = null;
  let isPushing = false;
  let pendingPushRaw = null;
  let pendingReload = false;

  const ui = {
    pill: null,
    dot: null,
    label: null,
    reloadBtn: null,
    backdrop: null,
    msg: null,
    inputs: {}
  };

  function getConfig() {
    try {
      const saved = JSON.parse(origGetItem.call(localStorage, CFG_KEY) || '{}');
      return {
        owner: (saved.owner || DEFAULTS.owner).trim(),
        repo: (saved.repo || DEFAULTS.repo).trim(),
        branch: (saved.branch || DEFAULTS.branch).trim(),
        path: (saved.path || DEFAULTS.path).trim().replace(/^\/+/, '')
      };
    } catch (_) {
      return {
        owner: DEFAULTS.owner,
        repo: DEFAULTS.repo,
        branch: DEFAULTS.branch,
        path: DEFAULTS.path
      };
    }
  }

  function saveConfig(cfg) {
    origSetItem.call(localStorage, CFG_KEY, JSON.stringify(cfg));
  }

  function getToken() {
    return (origGetItem.call(localStorage, TOKEN_KEY) || '').trim();
  }

  function getMeta() {
    try {
      return JSON.parse(origGetItem.call(localStorage, META_KEY) || '{}');
    } catch (_) {
      return {};
    }
  }

  function saveMeta(meta) {
    origSetItem.call(localStorage, META_KEY, JSON.stringify(meta));
  }

  function clearMeta() {
    origRemoveItem.call(localStorage, META_KEY);
  }

  function encodeBase64Utf8(str) {
    const bytes = new TextEncoder().encode(str);
    let bin = '';
    const chunk = 0x8000;
    for (let i = 0; i < bytes.length; i += chunk) {
      bin += String.fromCharCode.apply(null, bytes.subarray(i, i + chunk));
    }
    return btoa(bin);
  }

  function decodeBase64Utf8(b64) {
    const bin = atob(String(b64 || '').replace(/\s/g, ''));
    const bytes = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) {
      bytes[i] = bin.charCodeAt(i);
    }
    return new TextDecoder().decode(bytes);
  }

  function parseArrayJson(raw) {
    if (raw === null || raw === undefined || String(raw).trim() === '') return null;
    const parsed = JSON.parse(raw);
    if (!Array.isArray(parsed)) {
      throw new Error('El contenido no es una lista JSON válida.');
    }
    return parsed;
  }

  function apiUrl(cfg) {
    const cleanPath = cfg.path.split('/').map(encodeURIComponent).join('/');
    return `https://api.github.com/repos/${encodeURIComponent(cfg.owner)}/${encodeURIComponent(cfg.repo)}/contents/${cleanPath}`;
  }

  function apiHeaders(token, isJson) {
    const h = {
      Accept: 'application/vnd.github+json',
      Authorization: `Bearer ${token}`,
      'X-GitHub-Api-Version': '2022-11-28'
    };
    if (isJson) h['Content-Type'] = 'application/json';
    return h;
  }

  async function parseError(res) {
    let detail = '';
    try {
      const data = await res.json();
      detail = data && data.message ? data.message : '';
    } catch (_) {}
    if (res.status === 401) return 'Token inválido o vencido (401).';
    if (res.status === 403) return `Sin permiso o límite excedido (403). ${detail}`.trim();
    if (res.status === 404) return 'No se encontró el repo, la rama o el archivo (404). Revisá los datos y que el token tenga acceso a ese repo.';
    return `Error ${res.status}${detail ? ': ' + detail : ''}`;
  }

  async function ghGet(cfg, token) {
    const url = `${apiUrl(cfg)}?ref=${encodeURIComponent(cfg.branch)}`;
    const res = await fetch(url, {
      method: 'GET',
      headers: apiHeaders(token, false),
      cache: 'no-store'
    });

    if (res.status === 404) {
      // Puede ser que el archivo todavía no exista o que el repo no sea accesible
      const repoRes = await fetch(
        `https://api.github.com/repos/${encodeURIComponent(cfg.owner)}/${encodeURIComponent(cfg.repo)}`,
        { method: 'GET', headers: apiHeaders(token, false), cache: 'no-store' }
      );
      if (!repoRes.ok) {
        throw new Error(await parseError(repoRes));
      }
      return { exists: false, sha: null, items: null, canonical: null };
    }

    if (!res.ok) throw new Error(await parseError(res));

    const data = await res.json();
    const rawText = data.content ? decodeBase64Utf8(data.content) : '[]';
    const items = rawText.trim() === '' ? [] : parseArrayJson(rawText);
    return {
      exists: true,
      sha: data.sha || null,
      items: items,
      canonical: JSON.stringify(items)
    };
  }

  async function ghPut(cfg, token, items, sha) {
    const pretty = JSON.stringify(items, null, 2);
    const body = {
      message: `Actualizar cupones (${items.length})`,
      content: encodeBase64Utf8(pretty),
      branch: cfg.branch
    };
    if (sha) body.sha = sha;

    const res = await fetch(apiUrl(cfg), {
      method: 'PUT',
      headers: apiHeaders(token, true),
      body: JSON.stringify(body)
    });

    if (res.status === 409 || res.status === 422) {
      return { conflict: true, res: res };
    }
    if (!res.ok) throw new Error(await parseError(res));

    const data = await res.json();
    return {
      conflict: false,
      sha: data && data.content ? data.content.sha : null,
      canonical: JSON.stringify(items)
    };
  }

  function writeLocalSafely(items) {
    const raw = JSON.stringify(items);
    internalWrite = true;
    try {
      origSetItem.call(localStorage, DEFAULTS.localKey, raw);
      try {
        window.dispatchEvent(new StorageEvent('storage', {
          key: DEFAULTS.localKey,
          newValue: raw
        }));
      } catch (_) {}
    } finally {
      internalWrite = false;
    }
    return raw;
  }

  function readLocalInfo() {
    const raw = origGetItem.call(localStorage, DEFAULTS.localKey);
    if (!raw || raw.trim() === '') {
      return { raw: null, items: null, canonical: null };
    }
    try {
      const items = parseArrayJson(raw);
      return { raw: raw, items: items, canonical: JSON.stringify(items) };
    } catch (_) {
      return { raw: raw, items: null, canonical: null };
    }
  }

  function setStatus(state, text) {
    const colors = {
      idle: '#9ca3af',
      ok: '#22c55e',
      syncing: '#eab308',
      warn: '#f59e0b',
      error: '#ef4444'
    };
    if (ui.dot) ui.dot.style.background = colors[state] || colors.idle;
    if (ui.label) ui.label.textContent = text;
  }

  function setMsg(text, isError) {
    if (!ui.msg) return;
    ui.msg.textContent = text || '';
    ui.msg.style.color = isError ? '#fca5a5' : '#d1d5db';
  }

  function showReloadBanner(text) {
    pendingReload = true;
    if (ui.reloadBtn) {
      ui.reloadBtn.textContent = text || 'Recargar';
      ui.reloadBtn.style.display = 'inline-flex';
    }
  }

  function hideReloadBanner() {
    pendingReload = false;
    if (ui.reloadBtn) ui.reloadBtn.style.display = 'none';
  }

  async function pushToGithub(rawValue, options) {
    const opts = options || {};
    const token = getToken();
    if (!token) {
      setStatus('idle', 'GitHub (local)');
      return false;
    }

    let items;
    try {
      items = rawValue === null ? [] : (parseArrayJson(rawValue) || []);
    } catch (err) {
      setStatus('error', 'JSON inválido');
      setMsg(err.message, true);
      return false;
    }

    const canonical = JSON.stringify(items);
    const meta = getMeta();
    if (!opts.force && meta.lastSyncedJson === canonical && meta.sha) {
      setStatus('ok', `GitHub (${items.length})`);
      return true;
    }

    if (isPushing) {
      pendingPushRaw = rawValue;
      return true;
    }

    isPushing = true;
    setStatus('syncing', 'Subiendo...');
    const cfg = getConfig();

    try {
      let sha = meta.sha || null;
      if (!sha && !opts.skipPreFetch) {
        const remote = await ghGet(cfg, token);
        sha = remote.sha;
      }

      let result = await ghPut(cfg, token, items, sha);
      if (result.conflict) {
        // Reintenta una vez trayendo el sha más reciente
        const fresh = await ghGet(cfg, token);
        result = await ghPut(cfg, token, items, fresh.sha);
        if (result.conflict) {
          throw new Error('Conflicto al guardar. Probá bajar de GitHub y reintentar.');
        }
      }

      saveMeta({ sha: result.sha, lastSyncedJson: result.canonical });
      hideReloadBanner();
      setStatus('ok', `GitHub (${items.length})`);
      setMsg(`Subido a ${cfg.owner}/${cfg.repo} (${items.length} cupones).`, false);
      return true;
    } catch (err) {
      setStatus('error', 'Error al subir');
      setMsg(err.message, true);
      return false;
    } finally {
      isPushing = false;
      if (pendingPushRaw !== null) {
        const nextRaw = pendingPushRaw;
        pendingPushRaw = null;
        pushToGithub(nextRaw, opts);
      }
    }
  }

  async function pullFromGithub(options) {
    const opts = options || {};
    const token = getToken();
    if (!token) {
      setStatus('idle', 'GitHub (configurar)');
      if (opts.manual) setMsg('Pegá tu token de GitHub para conectar.', true);
      return;
    }

    const cfg = getConfig();
    const meta = getMeta();
    const isFirstSync = !meta.lastSyncedJson;
    setStatus('syncing', 'Sincronizando...');

    try {
      const remote = await ghGet(cfg, token);
      const local = readLocalInfo();

      const localHasItems = Array.isArray(local.items) && local.items.length > 0;
      const remoteItems = remote.items || [];
      const remoteEmpty = !remote.exists || remoteItems.length === 0;

      // Caso 1: primera conexión en PC que ya tenía cupones y GitHub está vacío
      if (isFirstSync && remoteEmpty && localHasItems) {
        saveMeta({ sha: remote.sha, lastSyncedJson: null });
        await pushToGithub(local.raw, { force: true, skipPreFetch: true });
        setMsg(`Primera conexión: se subieron tus ${local.items.length} cupones locales a GitHub.`, false);
        return;
      }

      // Caso 2: tampoco hay nada en ningún lado
      if (remoteEmpty && !localHasItems) {
        if (!remote.exists) {
          saveMeta({ sha: null, lastSyncedJson: '[]' });
          setStatus('ok', 'GitHub (0)');
          setMsg('Conectado. El archivo se creará automáticamente al guardar tu primer cupón.', false);
        } else {
          saveMeta({ sha: remote.sha, lastSyncedJson: remote.canonical });
          setStatus('ok', 'GitHub (0)');
          setMsg('Conectado. La lista está vacía.', false);
        }
        return;
      }

      // Caso 3: ya coinciden
      if (remote.canonical === local.canonical) {
        saveMeta({ sha: remote.sha, lastSyncedJson: remote.canonical });
        hideReloadBanner();
        setStatus('ok', `GitHub (${remoteItems.length})`);
        setMsg(`Sincronizado (${remoteItems.length} cupones).`, false);
        return;
      }

      // Caso 4: botón manual "Bajar de GitHub" o bajada limpia sin cambios locales pendientes
      const canAutoReplace =
        opts.force ||
        !localHasItems ||
        (!isFirstSync && local.canonical === meta.lastSyncedJson);

      if (canAutoReplace) {
        writeLocalSafely(remoteItems);
        saveMeta({ sha: remote.sha, lastSyncedJson: remote.canonical });
        setStatus('ok', `GitHub (${remoteItems.length})`);
        setMsg(`Bajados ${remoteItems.length} cupones desde GitHub.`, false);
        if (opts.reloadOnChange) {
          setTimeout(function () { window.location.reload(); }, 500);
        } else {
          showReloadBanner(`Recargar (${remoteItems.length})`);
        }
        return;
      }

      // Caso 5: ambos tienen cambios distintos → no pisa nada solo
      saveMeta({ sha: remote.sha, lastSyncedJson: meta.lastSyncedJson || null });
      setStatus('warn', 'Revisar sync');
      setMsg(
        `Hay ${local.items ? local.items.length : 0} cupones en este equipo y ${remoteItems.length} en GitHub. Elegí "Bajar" (usar los de GitHub) o "Subir" (reemplazar GitHub).`,
        true
      );
      if (opts.manual) openPanel();
    } catch (err) {
      setStatus('error', 'Error GitHub');
      setMsg(err.message, true);
    }
  }

  function schedulePush(rawValue) {
    if (!getToken()) {
      setStatus('idle', 'GitHub (local)');
      return;
    }
    if (pushTimer) clearTimeout(pushTimer);
    setStatus('syncing', 'Pendiente...');
    pushTimer = setTimeout(function () {
      pushTimer = null;
      pushToGithub(rawValue);
    }, DEFAULTS.debounceMs);
  }

  // Intercepta automáticamente cualquier guardado de oa_saved_coupons_v1
  if (!Storage.prototype.__oaGhWrapped) {
    Storage.prototype.setItem = function (key, value) {
      origSetItem.call(this, key, value);
      try {
        if (this === window.localStorage && key === DEFAULTS.localKey && !internalWrite) {
          schedulePush(String(value));
        }
      } catch (_) {}
    };
    Object.defineProperty(Storage.prototype, '__oaGhWrapped', { value: true });
  }

  function openPanel() {
    const cfg = getConfig();
    ui.inputs.owner.value = cfg.owner;
    ui.inputs.repo.value = cfg.repo;
    ui.inputs.branch.value = cfg.branch;
    ui.inputs.path.value = cfg.path;
    ui.inputs.token.value = '';
    ui.inputs.token.placeholder = getToken()
      ? 'Token guardado (dejá vacío para mantenerlo)'
      : 'Pegá tu Fine-grained token (github_pat_...)';
    ui.backdrop.style.display = 'flex';
  }

  function closePanel() {
    ui.backdrop.style.display = 'none';
  }

  function injectStyles() {
    const style = document.createElement('style');
    style.textContent = `
      #oa-gh-bar {
        position: fixed;
        left: 12px;
        bottom: 120px;
        z-index: 99999;
        display: flex;
        align-items: center;
        gap: 6px;
        font-family: system-ui, -apple-system, sans-serif;
      }
      #oa-gh-pill, #oa-gh-reload {
        display: inline-flex;
        align-items: center;
        gap: 7px;
        height: 36px;
        padding: 0 12px;
        border: 1px solid rgba(255,255,255,0.16);
        border-radius: 999px;
        background: rgba(20, 22, 27, 0.92);
        color: #f3f4f6;
        font-size: 12px;
        font-weight: 600;
        cursor: pointer;
        box-shadow: 0 4px 14px rgba(0,0,0,0.3);
        backdrop-filter: blur(8px);
      }
      #oa-gh-reload {
        display: none;
        background: #2563eb;
        border-color: #3b82f6;
      }
      #oa-gh-dot {
        width: 8px;
        height: 8px;
        border-radius: 50%;
        background: #9ca3af;
        flex-shrink: 0;
      }
      #oa-gh-backdrop {
        position: fixed;
        inset: 0;
        z-index: 100000;
        display: none;
        align-items: center;
        justify-content: center;
        padding: 16px;
        background: rgba(0,0,0,0.65);
        font-family: system-ui, -apple-system, sans-serif;
      }
      #oa-gh-modal {
        width: 100%;
        max-width: 400px;
        background: #181a20;
        color: #f3f4f6;
        border: 1px solid rgba(255,255,255,0.14);
        border-radius: 14px;
        padding: 18px;
        box-sizing: border-box;
        box-shadow: 0 18px 40px rgba(0,0,0,0.5);
      }
      #oa-gh-modal * { box-sizing: border-box; }
      #oa-gh-header {
        display: flex;
        align-items: center;
        justify-content: space-between;
        margin-bottom: 12px;
      }
      #oa-gh-title {
        font-size: 15px;
        font-weight: 700;
      }
      #oa-gh-close {
        background: transparent;
        border: none;
        color: #9ca3af;
        font-size: 20px;
        cursor: pointer;
        padding: 2px 6px;
      }
      .oa-gh-field { margin-bottom: 10px; }
      .oa-gh-field label {
        display: block;
        font-size: 11px;
        color: #9ca3af;
        margin-bottom: 4px;
      }
      .oa-gh-field input {
        width: 100%;
        height: 38px;
        padding: 0 10px;
        border-radius: 8px;
        border: 1px solid rgba(255,255,255,0.16);
        background: #0f1115;
        color: #f9fafb;
        font-size: 13px;
      }
      .oa-gh-row {
        display: grid;
        grid-template-columns: 1fr 1fr;
        gap: 8px;
      }
      .oa-gh-actions {
        display: grid;
        grid-template-columns: 1fr 1fr;
        gap: 8px;
        margin-top: 12px;
      }
      .oa-gh-btn {
        height: 40px;
        border: none;
        border-radius: 8px;
        font-size: 13px;
        font-weight: 600;
        cursor: pointer;
        color: #fff;
        background: #2f3542;
      }
      .oa-gh-btn-primary {
        grid-column: 1 / -1;
        background: #2563eb;
      }
      .oa-gh-btn-danger {
        grid-column: 1 / -1;
        background: transparent;
        border: 1px solid rgba(239,68,68,0.45);
        color: #fca5a5;
        height: 34px;
        font-size: 12px;
      }
      #oa-gh-msg {
        margin-top: 10px;
        font-size: 12px;
        line-height: 1.4;
        min-height: 18px;
        color: #d1d5db;
      }
    `;
    document.head.appendChild(style);
  }

  function el(tag, props, text) {
    const node = document.createElement(tag);
    if (props) {
      Object.keys(props).forEach(function (k) {
        if (k === 'className') node.className = props[k];
        else node.setAttribute(k, props[k]);
      });
    }
    if (text !== undefined) node.textContent = text;
    return node;
  }

  function makeField(labelText, key, type) {
    const wrap = el('div', { className: 'oa-gh-field' });
    const label = el('label', null, labelText);
    const input = el('input', { type: type || 'text', autocomplete: 'off', spellcheck: 'false' });
    ui.inputs[key] = input;
    wrap.appendChild(label);
    wrap.appendChild(input);
    return wrap;
  }

  function buildUI() {
    injectStyles();

    const bar = el('div', { id: 'oa-gh-bar' });
    ui.pill = el('button', { id: 'oa-gh-pill', type: 'button', title: 'Sincronizar cupones con GitHub' });
    ui.dot = el('span', { id: 'oa-gh-dot' });
    ui.label = el('span', null, getToken() ? 'GitHub' : 'GitHub (configurar)');
    ui.pill.appendChild(ui.dot);
    ui.pill.appendChild(ui.label);
    ui.pill.addEventListener('click', openPanel);

    ui.reloadBtn = el('button', { id: 'oa-gh-reload', type: 'button' }, 'Recargar');
    ui.reloadBtn.addEventListener('click', function () {
      window.location.reload();
    });

    bar.appendChild(ui.pill);
    bar.appendChild(ui.reloadBtn);
    document.body.appendChild(bar);

    ui.backdrop = el('div', { id: 'oa-gh-backdrop' });
    const modal = el('div', { id: 'oa-gh-modal' });

    const header = el('div', { id: 'oa-gh-header' });
    header.appendChild(el('div', { id: 'oa-gh-title' }, 'Sincronización con GitHub'));
    const closeBtn = el('button', { id: 'oa-gh-close', type: 'button' }, '×');
    closeBtn.addEventListener('click', closePanel);
    header.appendChild(closeBtn);
    modal.appendChild(header);

    const row1 = el('div', { className: 'oa-gh-row' });
    row1.appendChild(makeField('Usuario', 'owner'));
    row1.appendChild(makeField('Repositorio', 'repo'));
    modal.appendChild(row1);

    const row2 = el('div', { className: 'oa-gh-row' });
    row2.appendChild(makeField('Rama', 'branch'));
    row2.appendChild(makeField('Archivo JSON', 'path'));
    modal.appendChild(row2);

    modal.appendChild(makeField('Token de GitHub (solo en este equipo)', 'token', 'password'));

    const actions = el('div', { className: 'oa-gh-actions' });
    const saveBtn = el('button', { className: 'oa-gh-btn oa-gh-btn-primary', type: 'button' }, 'Guardar y conectar');
    const pullBtn = el('button', { className: 'oa-gh-btn', type: 'button' }, 'Bajar de GitHub');
    const pushBtn = el('button', { className: 'oa-gh-btn', type: 'button' }, 'Subir a GitHub');
    const clearBtn = el('button', { className: 'oa-gh-btn oa-gh-btn-danger', type: 'button' }, 'Olvidar token en este equipo');

    saveBtn.addEventListener('click', function () {
      const oldCfg = getConfig();
      const newCfg = {
        owner: ui.inputs.owner.value.trim() || DEFAULTS.owner,
        repo: ui.inputs.repo.value.trim() || DEFAULTS.repo,
        branch: ui.inputs.branch.value.trim() || DEFAULTS.branch,
        path: ui.inputs.path.value.trim().replace(/^\/+/, '') || DEFAULTS.path
      };
      const changedTarget =
        oldCfg.owner !== newCfg.owner ||
        oldCfg.repo !== newCfg.repo ||
        oldCfg.branch !== newCfg.branch ||
        oldCfg.path !== newCfg.path;

      saveConfig(newCfg);
      if (changedTarget) clearMeta();

      const enteredToken = ui.inputs.token.value.trim();
      if (enteredToken) {
        origSetItem.call(localStorage, TOKEN_KEY, enteredToken);
        ui.inputs.token.value = '';
        ui.inputs.token.placeholder = 'Token guardado (dejá vacío para mantenerlo)';
      }

      pullFromGithub({ manual: true, reloadOnChange: true });
    });

    pullBtn.addEventListener('click', function () {
      pullFromGithub({ manual: true, force: true, reloadOnChange: true });
    });

    pushBtn.addEventListener('click', function () {
      const local = readLocalInfo();
      pushToGithub(local.raw, { force: true });
    });

    clearBtn.addEventListener('click', function () {
      origRemoveItem.call(localStorage, TOKEN_KEY);
      clearMeta();
      hideReloadBanner();
      ui.inputs.token.value = '';
      ui.inputs.token.placeholder = 'Pegá tu Fine-grained token (github_pat_...)';
      setStatus('idle', 'GitHub (configurar)');
      setMsg('Token borrado en este equipo. Tus cupones locales siguen intactos.', false);
    });

    actions.appendChild(saveBtn);
    actions.appendChild(pullBtn);
    actions.appendChild(pushBtn);
    actions.appendChild(clearBtn);
    modal.appendChild(actions);

    ui.msg = el('div', { id: 'oa-gh-msg' });
    modal.appendChild(ui.msg);

    ui.backdrop.appendChild(modal);
    ui.backdrop.addEventListener('click', function (e) {
      if (e.target === ui.backdrop) closePanel();
    });
    document.body.appendChild(ui.backdrop);
  }

  function init() {
    buildUI();
    if (getToken()) {
      setTimeout(function () {
        pullFromGithub({ manual: false, reloadOnChange: false });
      }, 250);
    }
  }

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', init);
  } else {
    init();
  }

  window.OA_GITHUB_SYNC = {
    pull: function () { return pullFromGithub({ manual: true, force: true, reloadOnChange: true }); },
    push: function () { return pushToGithub(readLocalInfo().raw, { force: true }); },
    openPanel: openPanel
  };
})();
