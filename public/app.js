'use strict';

// Read-pattern window front end.
//
// The engine (window.HuaEngine.ReadSession) is the same code the Node tests
// exercise.  This file only renders.  Two feed modes:
//   * 整带重放: fetch the whole band, push it in one call, then render.
//   * 流式喂入: fetch, then push fixed-size chunks on a timer so the user can
//     click a flower centre while the band is still arriving.  A click always
//     answers from the bytes fed so far.
//
// The rendered tree is rebuilt from the engine's instance table on every
// update, so what the window shows is exactly the engine's replay state at
// that prefix -- never a separate bookkeeping structure.

(function () {
  const Engine = window.HuaEngine;
  const els = {
    bandSelect: document.getElementById('band-select'),
    btnReplay: document.getElementById('btn-replay'),
    btnStream: document.getElementById('btn-stream'),
    chunkSelect: document.getElementById('chunk-select'),
    feedStatus: document.getElementById('feed-status'),
    bandView: document.getElementById('band-view'),
    bandName: document.getElementById('band-name'),
    bandSummary: document.getElementById('band-summary'),
    clickHint: document.getElementById('click-hint'),
    detail: document.getElementById('detail'),
    pending: document.getElementById('pending'),
    pendingCount: document.getElementById('pending-count'),
    footStats: document.getElementById('foot-stats'),
  };

  const state = {
    manifest: null,
    band: null,
    raw: null,
    session: null,
    active: null,
    seq: 0,
    feeding: false,
  };

  async function loadManifest() {
    const res = await fetch('/corpus/manifest.json');
    state.manifest = await res.json();
    els.bandSelect.innerHTML = '';
    for (const b of state.manifest.bands) {
      const opt = document.createElement('option');
      opt.value = b.bandId;
      opt.textContent = `${b.bandId} · ${b.tapeRecords} 帧 · ${(b.rawBytes / 1024).toFixed(1)} KiB`;
      els.bandSelect.appendChild(opt);
    }
    els.bandSelect.value = state.manifest.bands[0].bandId;
    await loadBand();
  }

  async function loadBand() {
    stopFeed();
    const bandId = els.bandSelect.value;
    const meta = state.manifest.bands.find((b) => b.bandId === bandId);
    state.band = meta;
    els.feedStatus.textContent = '载入…';
    const res = await fetch('/corpus/' + meta.rawPath);
    const buf = new Uint8Array(await res.arrayBuffer());
    state.raw = buf;
    state.session = new Engine.ReadSession();
    state.active = null;
    els.bandName.textContent = `${bandId} · ${buf.length} B`;
    exposeSession();
    render();
    els.feedStatus.textContent = '就绪（未喂入）';
  }

  // Test/debug hook: the live engine session, with the source band length.
  function exposeSession() {
    const s = state.session;
    if (s) {
      s.rawLen = state.raw ? state.raw.length : 0;
      window.__engineSession = s;
    }
  }

  function stopFeed() {
    if (state.feedTimer) {
      clearTimeout(state.feedTimer);
      state.feedTimer = null;
    }
    state.feeding = false;
    els.btnStream.textContent = '流式喂入';
  }

  function feedWhole() {
    stopFeed();
    state.session = new Engine.ReadSession();
    state.session.push(state.raw);
    state.session.end();
    state.active = null;
    exposeSession();
    els.feedStatus.textContent = `已整带重放 ${state.raw.length} B`;
    render();
  }

  function feedStream() {
    if (state.feeding) { stopFeed(); els.feedStatus.textContent = '已暂停'; return; }
    // Continue from the current prefix if a partial stream exists, else reset.
    if (!state.session || state.session.byteCount >= state.raw.length) {
      state.session = new Engine.ReadSession();
      state.active = null;
      exposeSession();
    }
    exposeSession();
    state.feeding = true;
    els.btnStream.textContent = '暂停';
    const chunk = Number(els.chunkSelect.value);
    let lastRender = 0;
    const tick = () => {
      if (!state.feeding) return;
      const off = state.session.byteCount;
      if (off >= state.raw.length) {
        state.session.end();
        stopFeed();
        els.feedStatus.textContent = `流式完成 ${state.raw.length} B`;
        render();
        return;
      }
      const end = Math.min(state.raw.length, off + chunk);
      state.session.push(state.raw.subarray(off, end));
      // Re-render at most ~30 fps; input is still applied every tick, so a
      // click between renders queries the fully current engine state.
      const now = performance.now();
      if (now - lastRender >= 33 || end >= state.raw.length) {
        lastRender = now;
        els.feedStatus.textContent = `流式 ${end} / ${state.raw.length} B`;
        render();
      }
      const delay = chunk <= 8 ? 0 : chunk < 4096 ? 4 : 16;
      state.feedTimer = setTimeout(tick, delay);
    };
    tick();
  }

  // ---- rendering ----------------------------------------------------------

  function render() {
    renderTree();
    renderPending();
    renderDetail();
    renderSummary();
  }

  function renderSummary() {
    if (!state.session) return;
    const s = state.session.summary();
    els.bandSummary.innerHTML =
      `<b>${s.open}</b> 花心 · <b>${s.decl}</b> 声明 · 深度 <b>${s.maxDepth}</b>` +
      ` · 待补 <b>${s.pending}</b>` +
      (s.faults ? ` · <span class="warn">故障 ${s.faults}</span>` : '');
    els.footStats.textContent =
      `帧 ${s.records} · 字节 ${s.bytes} · 开放 ${s.openAtEnd} · 名称 ${s.names}` +
      (s.faults ? ` · 边界故障 ${s.faults}` : ' · 无故障');
  }

  // Build a nesting tree from the engine's parent pointers.  Instances whose
  // parent is unknown (damaged parents) are shown at root level, still
  // clickable -- exactly the recovery the book guarantees.
  function renderTree() {
    if (!state.session) return;
    const list = state.session.instances();
    const byId = new Map();
    for (const inst of list) byId.set(inst.instanceId, { inst, children: [] });
    const roots = [];
    for (const node of byId.values()) {
      const p = node.inst.parentId;
      if (p != null && byId.has(p)) byId.get(p).children.push(node);
      else roots.push(node);
    }
    const bandEl = document.createElement('div');
    bandEl.className = 'band';
    const head = document.createElement('div');
    head.className = 'band-head';
    head.innerHTML = `<span>${state.band.bandId}</span><span>${state.raw.length} B</span>`;
    bandEl.appendChild(head);
    const rootWrap = document.createElement('div');
    rootWrap.className = 'flower root';
    for (const r of roots) rootWrap.appendChild(renderNode(r));
    bandEl.appendChild(rootWrap);

    const scroll = els.bandView.scrollTop;
    els.bandView.innerHTML = '';
    els.bandView.appendChild(bandEl);
    els.bandView.scrollTop = scroll;
  }

  function renderNode(node) {
    const inst = node.inst;
    const wrap = document.createElement('div');
    wrap.className = 'flower';
    const centre = document.createElement('div');
    centre.className = 'centre' + (inst.status === 'pending' ? ' pending' : '') +
      (state.active === inst.instanceId ? ' active' : '');
    centre.dataset.id = inst.instanceId;
    centre.innerHTML =
      `<span class="dot"></span>` +
      `<span class="label">花心 #${inst.instanceId}</span>` +
      `<span class="ver">名 ${inst.nameId} · 引 v${inst.citedVersion}</span>` +
      `<span class="off">@${inst.openAbs}</span>`;
    centre.addEventListener('click', () => selectInstance(inst.instanceId));
    wrap.appendChild(centre);
    if (node.children.length) {
      const kids = document.createElement('div');
      kids.className = 'children';
      for (const c of node.children) kids.appendChild(renderNode(c));
      wrap.appendChild(kids);
    }
    return wrap;
  }

  function selectInstance(id) {
    state.active = id;
    renderTree();
    renderDetail();
  }

  function renderDetail() {
    if (!state.session) return;
    if (state.active == null) {
      els.detail.innerHTML = '<div class="empty">尚未点开任何花心。</div>';
      els.clickHint.textContent = '点开任意一个花心';
      return;
    }
    const v = state.session.click(state.active);
    if (!v) {
      els.detail.innerHTML = `<div class="warn">花心 #${state.active} 尚未到达（流未喂到）。</div>`;
      return;
    }
    els.clickHint.textContent = `花心 #${v.instanceId}`;
    const vi = v.versionInfo;
    const rows = [];
    const row = (k, val, cls) => rows.push(`<dt>${k}</dt><dd class="${cls || ''}">${val}</dd>`);

    row('花心', `#${v.instanceId}　深度 ${v.depth}`);
    row('引自花片', `名 <b>${v.nameId}</b>　引用版次 <b>v${v.citedVersion}</b>`);
    row('父花心', v.parentId == null ? '<span class="muted">根（无父）</span>' :
      `#${v.parentId}　路径 ${v.parentPath.map((x) => '#' + x).join(' › ') || '—'}`);
    row('展开位置', `字节 [${v.openAbs}, ${v.openEnd})` +
      (v.closeAbs != null ? ` → 收束 @${v.closeAbs}` : '　<span class="warn">未收束</span>'),
      'num');
    row('相对父偏移', `${v.relOffset} B`, 'num');

    if (v.status === 'cited' && vi) {
      row('版次', `<span class="ok">已补 · v${vi.version}</span>` +
        (vi.isLatest ? '　<span class="pill">最新</span>' : '　<span class="muted">旧版</span>'));
      row('花片名', escapeHtml(vi.name));
      row('版次记录', `字节 [${vi.declAbs}, ${vi.declEnd})　声明出现 ${vi.declCount} 次`, 'num');
      row('属性', `<span class="meta">${escapeHtml(vi.meta)}</span>`);
    } else {
      row('版次', `<span class="pending-tag">待补 · 引用 v${v.citedVersion} 尚未声明</span>`);
      row('待补键', `<span class="pending-tag">${v.pendingKey}</span>` +
        (v.isNameDeclared ? '　<span class="muted">该名有其它版次，但不回填此引用</span>' :
          '　<span class="muted">该名尚未出现</span>'));
    }
    els.detail.innerHTML = `<dl>${rows.join('')}</dl>`;
  }

  function renderPending() {
    if (!state.session) return;
    const list = state.session.pending();
    els.pendingCount.textContent = list.length;
    if (!list.length) {
      els.pending.innerHTML = '<div class="empty">没有待补的空位。</div>';
      return;
    }
    const frag = document.createDocumentFragment();
    for (const p of list) {
      const item = document.createElement('div');
      item.className = 'item';
      item.innerHTML =
        `<span class="k">${p.key}</span>` +
        `<span>花心 #${p.instanceId}</span>` +
        `<span class="muted">@${p.openAbs} · 深 ${p.depth}</span>`;
      item.addEventListener('click', () => selectInstance(p.instanceId));
      frag.appendChild(item);
    }
    els.pending.innerHTML = '';
    els.pending.appendChild(frag);
  }

  function escapeHtml(s) {
    return String(s).replace(/[&<>"']/g, (c) => ({
      '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;',
    }[c]));
  }

  // ---- wiring -------------------------------------------------------------

  els.bandSelect.addEventListener('change', loadBand);
  els.btnReplay.addEventListener('click', feedWhole);
  els.btnStream.addEventListener('click', feedStream);
  els.chunkSelect.addEventListener('change', () => {
    if (state.feeding) { stopFeed(); els.feedStatus.textContent = '已暂停'; }
  });

  loadManifest().catch((e) => {
    document.body.innerHTML = '<pre style="color:#c9857b;padding:20px">载入失败: ' + e.message + '</pre>';
  });
})();
