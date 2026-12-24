/* 主逻辑：状态、零件表、预览、导出。 */
(function () {
  'use strict';
  const $ = (s, r = document) => r.querySelector(s);
  const PAPER_SIZES = {
    a3: { name: 'A3', w: 297, h: 420 },
    a4: { name: 'A4', w: 210, h: 297 },
    a5: { name: 'A5', w: 148, h: 210 },
    a6: { name: 'A6', w: 105, h: 148 },
    b4: { name: 'B4', w: 250, h: 353 },
    b5: { name: 'B5', w: 176, h: 250 },
    letter: { name: 'Letter', w: 215.9, h: 279.4 },
    legal: { name: 'Legal', w: 215.9, h: 355.6 },
  };

  const state = {
    unit: 'cm',
    parts: [], // 外轮廓 + features 内部元素，所有尺寸均为 mm
    groups: [], // 份（按颜色或手动添加），每份单独排版、单独换纸打印
    svgPages: [], // 粘贴的 SVG 模板：[{ svg, wmm, hmm }]
    selectedPartId: null,
    view: 'editor',
    projectName: '',
  };
  let idSeq = 1;
  let layoutCache = null;
  let previewTimer = null;
  let ocrBusy = false;
  let pngBusy = false;
  let pngUrls = [];
  let editorApi = null;
  const history = { past: [], future: [] };
  const STORAGE_KEY = 'cardpaper-a4-project-v1';
  let saveTimer = null;
  const editSnapshots = new WeakMap();
  const bgMetaLoads = new Set();

  const TEMPLATE_TEXT = [
    '说明：竖折痕＝折线从上到下（把宽度分段）；横折痕＝折线从左到右（把高度分段）；左/右留是竖线，上/下留是横线；对角线＝左上到右下',
    '零件\t颜色\t规格\t数量\t折痕细节',
    '粉色四联底板\t粉色\t22 × 8\t1\t3 条竖向折痕（折线从上到下，把宽度分成 4 段），每段 5.5 cm',
    '小正方形斜撑\t白色\t6 × 6\t2\t左留 1 cm 竖折痕（折线距左边 1 cm）、底留 1 cm 横折痕（折线距底边 1 cm）、对角线折痕（左上到右下）',
    '大正方形斜撑\t白色\t10 × 10\t1\t左留 1 cm 竖折痕（折线距左边 1 cm）、底留 1 cm 横折痕（折线距底边 1 cm）、对角线折痕（左上到右下）',
    '长条支撑\t白色\t3 × 9\t2\t无折痕',
  ].join('\n');

  /* ---------------- 项目、历史与本机保存 ---------------- */
  function copy(value) { return JSON.parse(JSON.stringify(value)); }
  function snapshot() {
    return copy({ unit: state.unit, parts: state.parts, groups: state.groups, svgPages: state.svgPages, params: readParams() });
  }
  function normalizeBackgroundFields(bg) {
    bg.bgColor = /^#[0-9a-f]{6}$/i.test(bg.bgColor || '') ? bg.bgColor : '';
    bg.bgImage = /^data:image\/(?:png|jpe?g|webp|gif);base64,/i.test(bg.bgImage || '') ? bg.bgImage : '';
    bg.bgFit = bg.bgFit === 'contain' ? 'contain' : 'cover';
    bg.bgScale = window.CardGeometry.clampBgScale(bg.bgScale);
    bg.bgRotate = window.CardGeometry.normalizeBgRotation(bg.bgRotate);
    bg.bgFlipH = !!bg.bgFlipH;
    bg.bgFlipV = !!bg.bgFlipV;
    bg.bgBrightness = clamp(Math.round(Number(bg.bgBrightness) || 0), -50, 50);
    bg.bgContrast = clamp(Math.round(Number(bg.bgContrast) || 0), -50, 50);
    bg.bgGray = !!bg.bgGray;
    bg.bgImageW = Number(bg.bgImageW) > 0 ? Number(bg.bgImageW) : 0;
    bg.bgImageH = Number(bg.bgImageH) > 0 ? Number(bg.bgImageH) : 0;
    bg.bgX = Number(bg.bgX) || 0;
    bg.bgY = Number(bg.bgY) || 0;
    const crop = window.CardGeometry.normalizeBgCrop(bg.bgCrop);
    if (crop) bg.bgCrop = crop; else delete bg.bgCrop;
  }
  function clampBackgroundFields(p, bg) {
    if (!bg.bgImage) return;
    const effective = Object.assign({}, p, bg);
    window.CardGeometry.clampBackground(effective);
    bg.bgX = effective.bgX;
    bg.bgY = effective.bgY;
  }
  function normalizeParts() {
    let maxId = 0;
    for (const p of state.parts) {
      p.id = Number(p.id) || (++maxId);
      if (p.id > maxId) maxId = p.id;
      p.qty = clamp(Math.round(Number(p.qty) || 0), 0, 500);
      p.bgSelected = clamp(Math.round(Number(p.bgSelected) || 0), 0, Math.max(0, p.qty - 1));
      p.wmm = Number(p.wmm) || 0;
      p.hmm = Number(p.hmm) || 0;
      if (p.shape === 'circle') p.hmm = p.wmm;
      normalizeBackgroundFields(p);
      clampBackgroundFields(p, p);
      p.bgMode = p.bgMode === 'each' ? 'each' : 'same';
      const rawInstances = p.bgInstances && typeof p.bgInstances === 'object' && !Array.isArray(p.bgInstances) ? p.bgInstances : {};
      p.bgInstances = {};
      for (const key of Object.keys(rawInstances)) {
        const index = Number(key);
        const bg = rawInstances[key];
        if (!Number.isInteger(index) || index < 0 || index >= 500 || !bg || typeof bg !== 'object') continue;
        normalizeBackgroundFields(bg);
        clampBackgroundFields(p, bg);
        p.bgInstances[index] = bg;
      }
      window.CardGeometry.ensureFeatures(p);
      if (p.group) ensureGroup(p.group);
    }
    idSeq = Math.max(idSeq, maxId + 1);
    if (!partById(state.selectedPartId)) state.selectedPartId = state.parts.length ? state.parts[0].id : null;
  }
  function ensureBackgroundMetadata() {
    for (const p of state.parts) {
      const targets = [{ index: null, bg: p }];
      for (const key of Object.keys(p.bgInstances || {})) targets.push({ index: Number(key), bg: p.bgInstances[key] });
      for (const entry of targets) {
        const bg = entry.bg;
        if (!bg.bgImage || (bg.bgImageW > 0 && bg.bgImageH > 0)) continue;
        const key = p.id + '|' + entry.index + '|' + bg.bgImage;
        if (bgMetaLoads.has(key)) continue;
        bgMetaLoads.add(key);
        const img = new Image();
        const src = bg.bgImage;
        img.onload = () => {
          bgMetaLoads.delete(key);
          const current = partById(p.id);
          const currentBg = entry.index == null ? current : current && current.bgInstances && current.bgInstances[entry.index];
          if (!currentBg || currentBg.bgImage !== src) return;
          currentBg.bgImageW = img.naturalWidth || img.width;
          currentBg.bgImageH = img.naturalHeight || img.height;
          clampBackgroundFields(current, currentBg);
          if (editorApi) editorApi.refresh();
          scheduleRender();
          scheduleSave();
        };
        img.onerror = () => bgMetaLoads.delete(key);
        img.src = src;
      }
    }
  }
  function updateHistoryButtons() {
    $('#undoBtn').disabled = !history.past.length;
    $('#redoBtn').disabled = !history.future.length;
  }
  function recordHistory(before) {
    if (!before || JSON.stringify(before) === JSON.stringify(snapshot())) return;
    history.past.push(before);
    if (history.past.length > 50) history.past.shift();
    history.future = [];
    updateHistoryButtons();
  }
  function beginChange() { return snapshot(); }
  function scheduleSave() {
    if (saveTimer) clearTimeout(saveTimer);
    saveTimer = setTimeout(saveLocal, 250);
  }
  function afterChange(options) {
    const opts = options || {};
    normalizeParts();
    ensureBackgroundMetadata();
    if (opts.table !== false) renderTable();
    if (opts.editor !== false && editorApi) editorApi.refresh();
    if (opts.layout !== false) scheduleRender();
    if (opts.save !== false) scheduleSave();
    updateHistoryButtons();
  }
  function endChange(before) {
    recordHistory(before);
    afterChange();
  }
  function updatePart(id, mutator, label) {
    const p = partById(id);
    if (!p) return;
    const before = beginChange();
    mutator(p);
    state.selectedPartId = id;
    if (p.group) ensureGroup(p.group);
    pruneGroups();
    endChange(before, label);
  }
  function restoreData(data) {
    state.unit = data.unit === 'mm' ? 'mm' : 'cm';
    state.parts = Array.isArray(data.parts) ? copy(data.parts) : [];
    state.groups = Array.isArray(data.groups) ? data.groups.slice() : [];
    state.svgPages = Array.isArray(data.svgPages) ? copy(data.svgPages) : [];
    state.selectedPartId = null;
    if (Object.prototype.hasOwnProperty.call(data, 'name')) state.projectName = typeof data.name === 'string' ? data.name : '';
    normalizeParts();
    document.querySelectorAll('input[name="unit"]').forEach(r => { r.checked = r.value === state.unit; });
    if (data.params) {
      const paper = PAPER_SIZES[data.params.paperSize] || PAPER_SIZES.a4;
      $('#paperSizeInput').value = data.params.paperSize === 'custom' ? 'custom' : (data.params.paperSize in PAPER_SIZES ? data.params.paperSize : 'a4');
      $('#pageWInput').value = data.params.pageW > 0 ? data.params.pageW : paper.w;
      $('#pageHInput').value = data.params.pageH > 0 ? data.params.pageH : paper.h;
      const map = { margin: '#marginInput', gap: '#gapInput' };
      for (const key of Object.keys(map)) if (data.params[key] != null) $(map[key]).value = data.params[key];
      const checks = { allowRotate: '#rotateInput', showLabels: '#labelInput', showPartNo: '#partNoInput', showInfo: '#infoInput', showList: '#listInput' };
      for (const key of Object.keys(checks)) if (data.params[key] != null) $(checks[key]).checked = !!data.params[key];
    } else {
      $('#paperSizeInput').value = 'a4';
      $('#pageWInput').value = PAPER_SIZES.a4.w;
      $('#pageHInput').value = PAPER_SIZES.a4.h;
    }
    syncPaperInputs();
  }
  function restoreKeepSelection(data) {
    const selected = state.selectedPartId;
    const current = partById(selected);
    const selectedBg = current ? Number(current.bgSelected) || 0 : null;
    restoreData(data);
    const kept = partById(selected);
    if (kept) {
      state.selectedPartId = selected;
      // 所选块和所选零件一样属于当前操作位置，撤销/重做时保留，不跟着历史跳回旧编号。
      if (selectedBg != null) kept.bgSelected = clamp(Math.round(selectedBg), 0, Math.max(0, (kept.qty || 1) - 1));
    }
  }
  function undo() {
    if (!history.past.length) return;
    history.future.push(snapshot());
    restoreKeepSelection(history.past.pop());
    afterChange();
  }
  function redo() {
    if (!history.future.length) return;
    history.past.push(snapshot());
    restoreKeepSelection(history.future.pop());
    afterChange();
  }
  function projectData() {
    const data = snapshot();
    return Object.assign({ kind: 'cardpaper-a4', version: 1, savedAt: new Date().toISOString() }, data, { name: state.projectName, params: readParams() });
  }
  function saveLocal() {
    try {
      localStorage.setItem(STORAGE_KEY, JSON.stringify(projectData()));
      $('#saveStatus').textContent = '已自动保存';
    } catch (err) {
      $('#saveStatus').textContent = '本机保存空间不足，请使用“保存项目”备份';
    }
  }
  function loadLocal() {
    try {
      const raw = localStorage.getItem(STORAGE_KEY);
      if (!raw) return false;
      const data = JSON.parse(raw);
      if (!data || data.kind !== 'cardpaper-a4' || !Array.isArray(data.parts)) return false;
      restoreData(data);
      return true;
    } catch (err) { return false; }
  }
  function defaultProjectName() {
    const d = new Date(), pad = n => String(n).padStart(2, '0');
    return `卡纸项目-${d.getFullYear()}${pad(d.getMonth() + 1)}${pad(d.getDate())}-${pad(d.getHours())}${pad(d.getMinutes())}`;
  }
  function sanitizeProjectName(raw) {
    return String(raw || '')
      .replace(/\.cardpaper\.json$|\.json$/i, '')
      .replace(/[\\/:*?"<>|\u0000-\u001f]/g, '_')
      .replace(/\s+/g, ' ')
      .trim()
      .replace(/[. ]+$/g, '')
      .slice(0, 80) || defaultProjectName();
  }
  function saveProjectFile() {
    const suggested = state.projectName || defaultProjectName();
    const input = window.prompt('给项目起个名字（用作保存的文件名）：', suggested);
    if (input === null) return;
    const name = sanitizeProjectName(input);
    state.projectName = name;
    const blob = new Blob([JSON.stringify(projectData(), null, 2)], { type: 'application/json' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = `${name}.cardpaper.json`;
    document.body.appendChild(a); a.click(); a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
    if (saveTimer) { clearTimeout(saveTimer); saveTimer = null; }
    try { localStorage.setItem(STORAGE_KEY, JSON.stringify(projectData())); } catch (err) { /* 空间不足时由自动保存提示 */ }
    $('#saveStatus').textContent = '项目文件已保存：' + name;
  }
  async function openProjectFile(file) {
    try {
      const data = JSON.parse(await file.text());
      if (!data || data.kind !== 'cardpaper-a4' || !Array.isArray(data.parts)) throw new Error('不是有效的卡纸项目文件');
      const before = beginChange();
      restoreData(data);
      state.projectName = typeof data.name === 'string' ? data.name : '';
      recordHistory(before);
      afterChange();
      switchView(state.parts.length ? 'editor' : 'list');
      $('#saveStatus').textContent = '项目已打开' + (state.projectName ? '：' + state.projectName : '');
    } catch (err) {
      window.alert('打开项目失败：' + (err && err.message ? err.message : err));
    }
  }

  function switchView(view) {
    state.view = view;
    document.querySelectorAll('.view-tab').forEach(btn => btn.classList.toggle('active', btn.dataset.view === view));
    document.querySelectorAll('.workspace-view').forEach(el => el.classList.toggle('active', el.id === view + 'View'));
    if (view === 'editor' && editorApi) editorApi.refresh();
    if (view === 'layout') renderPreview();
  }

  function selectPart(id) {
    if (!partById(id)) return;
    state.selectedPartId = id;
    switchView('editor');
    if (editorApi) editorApi.refresh();
  }
  function createPart(shape) {
    const before = beginChange();
    if (state.svgPages.length) state.svgPages = [];
    const mech = nextMechNo();
    const dims = shape === 'circle' ? [50, 50] : [60, 80];
    const p = {
      id: idSeq++, shape, wmm: dims[0], hmm: dims[1], qty: 1,
      radius: shape === 'rounded' ? 5 : 0, thumb: null, raw: '',
      name: shape === 'circle' ? '圆形零件' : shape === 'rounded' ? '圆角零件' : '矩形零件',
      group: currentAddGroup(), mech, no: 1, features: [],
    };
    state.parts.push(p);
    state.selectedPartId = p.id;
    endChange(before);
    switchView('editor');
  }
  function duplicatePart(id) {
    const source = partById(id);
    if (!source) return;
    const before = beginChange();
    const p = copy(source);
    p.id = idSeq++;
    p.name = (source.name || '零件') + ' 副本';
    p.no = Math.max(0, ...state.parts.filter(x => x.mech === source.mech).map(x => x.no || 0)) + 1;
    p.features = window.CardGeometry.cloneFeatures(window.CardGeometry.ensureFeatures(source));
    state.parts.push(p);
    state.selectedPartId = p.id;
    endChange(before);
  }
  function deletePart(id) {
    const p = partById(id);
    if (!p) return;
    const before = beginChange();
    state.parts = state.parts.filter(x => x.id !== id);
    state.selectedPartId = state.parts.length ? state.parts[0].id : null;
    pruneGroups();
    endChange(before);
  }

  /* ---------------- 单位换算 ---------------- */
  function toMm(v) { return state.unit === 'mm' ? v : v * 10; }
  function fromMm(mm) { return state.unit === 'mm' ? mm : mm / 10; }
  function fmtNum(mmValue) {
    if (mmValue == null || isNaN(mmValue)) return '';
    const v = Math.round(fromMm(mmValue) * 10) / 10;
    return String(v);
  }
  function unitLabel() { return state.unit === 'mm' ? 'mm' : 'cm'; }
  function clamp(v, lo, hi) { return Math.max(lo, Math.min(hi, v)); }
  const r2 = v => Math.round(v * 100) / 100;

  /* ---------------- 份（按颜色或手动分份） ---------------- */
  function ensureGroup(name) {
    const g = String(name || '').trim();
    if (g && !state.groups.includes(g)) state.groups.push(g);
    return g;
  }

  function newGroupName() {
    let n = state.groups.length + 1;
    while (state.groups.includes(`第 ${n} 份`)) n++;
    return `第 ${n} 份`;
  }

  /** OCR / 一般文字 / 加一行：接到最近的一份；还没有份就新建第 1 份。 */
  function currentAddGroup() {
    if (state.groups.length) return state.groups[state.groups.length - 1];
    return ensureGroup('第 1 份');
  }

  /** 清理已经空的“第 N 份”；颜色等有名字的份保留，方便把零件挪回去。 */
  function pruneGroups() {
    const used = new Set(state.parts.map(p => p.group).filter(Boolean));
    state.groups = state.groups.filter(g => used.has(g) || !/^第\s*\d+\s*份$/.test(g));
  }

  function groupOptions(cur) {
    const names = state.groups.slice();
    if (cur && !names.includes(cur)) names.push(cur);
    return names.map(n => `<option value="${escAttr(n)}"${n === cur ? ' selected' : ''}>${escAttr(n)}</option>`).join('') +
      '<option value="__new__">＋ 新的一份</option>';
  }

  /* ---------------- 零件表 ---------------- */
  const partsBody = () => $('#partsBody');
  const escAttr = v => String(v == null ? '' : v).replace(/&/g, '&amp;').replace(/"/g, '&quot;').replace(/</g, '&lt;');

  function foldSummary(p) {
    const brief = window.CardGeometry ? window.CardGeometry.brief(p) : '';
    if (brief) return brief;
    return p.foldText && /无折痕|不折|没有折痕/.test(p.foldText) ? '无' : '';
  }

  function foldTitle(p) {
    const bits = [];
    if (p.name) bits.push(p.name);
    if (p.foldText) bits.push(p.foldText);
    return bits.join('｜');
  }

  function renderTable() {
    const body = partsBody();
    body.innerHTML = '';
    if (!state.parts.length) {
      body.innerHTML = state.svgPages.length
        ? '<tr class="empty-row"><td colspan="10">当前是 SVG 模板模式：右侧按代码原样 1:1 输出，不需要零件表。要回到自动排版，点下方“退出 SVG 模板”。</td></tr>'
        : '<tr class="empty-row"><td colspan="10">还没有零件，上传图片或粘贴文字清单开始。</td></tr>';
      $('#partCount').textContent = state.svgPages.length ? `${state.svgPages.length} 页` : '';
      renderGroupBar();
      updateHint();
      return;
    }
    for (const p of state.parts) {
      const tr = document.createElement('tr');
      tr.dataset.id = String(p.id);
      if (p.id === state.selectedPartId) tr.classList.add('selected-row');
      const thumb = p.thumb
        ? `<img src="${p.thumb}" alt=""${p.raw ? ` title="识别原文：${p.raw}"` : ''}>`
        : (p.raw ? `<span class="thumb-none" title="识别原文：${escAttr(p.raw)}">?</span>` : '<span class="thumb-none">–</span>');
      tr.innerHTML =
        `<td class="no-cell" title="机关 ${p.mech || '?'} 的第 ${p.no || '?'} 个组件">${partLabel(p) || '–'}</td>` +
        `<td class="thumb">${thumb}</td>` +
        `<td><input class="name" data-field="name" type="text" value="${escAttr(p.name || '')}" placeholder="零件名"></td>` +
        `<td><select data-field="shape">` +
        `<option value="rect">矩形</option>` +
        `<option value="circle">圆形</option>` +
        `<option value="rounded">圆角</option>` +
        `</select></td>` +
        `<td><input class="num" data-field="w" type="number" min="0.1" step="0.1" value="${fmtNum(p.wmm)}"></td>` +
        `<td><input class="num" data-field="h" type="number" min="0.1" step="0.1" value="${fmtNum(p.hmm)}" ${p.shape === 'circle' ? 'disabled' : ''}></td>` +
        `<td><input class="num" data-field="qty" type="number" min="0" step="1" value="${p.qty}"></td>` +
        `<td><select data-field="group" title="调整这个零件属于哪一份">${groupOptions(p.group || '第 1 份')}</select></td>` +
        `<td><input class="num" data-field="radius" type="number" min="0" step="0.5" value="${fmtNum(p.radius || 0)}" ${p.shape !== 'rounded' ? 'disabled' : ''}></td>` +
        `<td class="row-actions"><button type="button" class="icon-btn edit" data-action="edit" title="在画布里编辑" aria-label="在画布里编辑"><svg class="ico"><use href="#i-edit"/></svg></button><button type="button" class="icon-btn del" data-action="del" title="删除此行" aria-label="删除此行"><svg class="ico"><use href="#i-trash"/></svg></button></td>`;
      tr.querySelector('select').value = p.shape;
      body.appendChild(tr);
    }
    updateCount();
    updateHint();
  }

  function updateCount() {
    const total = state.parts.reduce((s, p) => s + (p.qty || 0), 0);
    $('#partCount').textContent = state.parts.length ? `${state.parts.length} 种 · ${total} 块` : '';
    renderGroupBar();
    renderMechBar();
  }

  /** 机关名：每个机关一个可编辑的小标签，标号会变成“名字-序号”。 */
  function renderMechBar() {
    const bar = $('#mechBar');
    if (!bar) return;
    const visible = state.parts.length > 0 && !state.svgPages.length;
    bar.hidden = !visible;
    if (!visible) { bar.innerHTML = ''; return; }
    const map = new Map();
    for (const p of state.parts) {
      if (!p.mech) continue;
      if (!map.has(p.mech)) map.set(p.mech, { name: '', rows: 0, blocks: 0 });
      const m = map.get(p.mech);
      m.rows++;
      m.blocks += p.qty || 0;
      if (!m.name && p.mechName) m.name = p.mechName;
    }
    const nums = [...map.keys()].sort((a, b) => a - b);
    bar.innerHTML = '<span>机关：</span>' + nums.map(n => {
      const m = map.get(n);
      return `<span class="mech-chip" title="机关 ${n} · ${m.rows} 种 / ${m.blocks} 块">` +
        `<span class="mech-tag">机关 ${n}</span>` +
        `<input type="text" data-mech="${n}" value="${escAttr(m.name)}" placeholder="起个名字" maxlength="12" ` +
        `title="给机关 ${n} 起名，标号会变成“名字-序号”">` +
        `</span>`;
    }).join('');
  }

  /** 份概览：每份一个标签，点 ✕ 清空这一份。 */
  function renderGroupBar() {
    const bar = $('#groupBar');
    if (!bar) return;
    const visible = state.groups.length > 0 && !state.svgPages.length;
    bar.hidden = !visible;
    if (!visible) { bar.innerHTML = ''; return; }
    const blocks = new Map();
    const rows = new Map();
    for (const p of state.parts) {
      const g = p.group || '第 1 份';
      blocks.set(g, (blocks.get(g) || 0) + (p.qty || 0));
      rows.set(g, (rows.get(g) || 0) + 1);
    }
    bar.innerHTML = '<span>份：</span>' + state.groups.map(g => {
      const n = blocks.get(g) || 0;
      const r = rows.get(g) || 0;
      return `<span class="group-chip" title="${escAttr(g)} · ${r} 行">` +
        `<span class="group-dot" style="background:${groupTint({ group: g })}"></span>` +
        `${escAttr(g)} · ${n} 块` +
        `<button type="button" data-group="${escAttr(g)}" title="清空「${escAttr(g)}」这份">✕</button></span>`;
    }).join('');
  }

  function updateHint() {
    if (state.svgPages.length) {
      $('#tableHint').textContent = 'SVG 模板模式 · 按 1:1 原样输出。';
      return;
    }
    $('#tableHint').textContent =
      '当前单位：' + (state.unit === 'mm' ? '毫米' : '厘米') +
      ' · 圆形“宽”即直径（半径=直径的一半） · 折痕方向见示例模板。';
  }

  function partById(id) { return state.parts.find(p => p.id === id); }

  /** 标号：机关名（没名字用机关号）-行号，比如 弹出卡-3。 */
  function partLabel(p) {
    if (!p || !(p.mech > 0) || !(p.no > 0)) return '';
    const nm = String(p.mechName || '').trim();
    return (nm || p.mech) + '-' + p.no;
  }
  /** 零件外侧标注：标号后面带上零件名。 */
  function partOutsideLabel(p) {
    const label = partLabel(p);
    const name = String(p && p.name || '').trim();
    if (!label) return name;
    return name ? label + ' ' + name : label;
  }
  /** 新机关号 = 现有最大机关号 + 1。 */
  function nextMechNo() {
    let m = 0;
    for (const p of state.parts) if (p.mech > m) m = p.mech;
    return m + 1;
  }

  /** 用 Canvas 量文字宽度（mm），用于把尺寸排在标号右边。 */
  let measureCtx = null;
  function textWidthMm(text, fontMm, bold) {
    if (!measureCtx) {
      measureCtx = document.createElement('canvas').getContext('2d');
    }
    measureCtx.font = (bold ? '600 ' : '') + '100px "Microsoft YaHei", "PingFang SC", "Hiragino Sans GB", "Noto Sans SC", sans-serif';
    return measureCtx.measureText(String(text || '')).width * fontMm / 100;
  }

  /** 删除提示：明确列出会删掉哪些块，以及是否包含已单独设置背景的块。 */
  function backgroundRemovalNotice(plan, kind) {
    const list = indices => indices.map(i => `第 ${i + 1} 块`).join('、');
    if (kind === 'block') {
      const index = plan.removed[0];
      const custom = plan.customRemoved.includes(index);
      return `删除第 ${index + 1} 块${custom ? '（已单独设置背景）' : ''}？数量将从 ${plan.fromQty} 减为 ${plan.toQty}，后面的块依次前移。误操作可撤销，确定继续？`;
    }
    return `数量将从 ${plan.fromQty} 减为 ${plan.toQty}，按当前所选位置会删除${list(plan.removedSorted)}；其中${list(plan.customRemoved)}已单独设置背景，后面的块会依次前移。误操作可撤销，确定继续？`;
  }
  function confirmBackgroundRemoval(plan, kind) {
    if (kind !== 'block' && !plan.customRemoved.length) return true;
    return window.confirm(backgroundRemovalNotice(plan, kind));
  }

  partsBody().addEventListener('focusin', e => {
    const control = e.target.closest('[data-field]');
    if (!control) return;
    if (!editSnapshots.has(control)) {
      editSnapshots.set(control, beginChange());
      if (control.dataset.field === 'qty') {
        const p = partById(Number(control.closest('tr').dataset.id));
        if (p) control.dataset.startQty = String(p.qty);
      }
    }
  });

  partsBody().addEventListener('input', e => {
    const input = e.target.closest('input[data-field]');
    if (!input) return;
    const tr = input.closest('tr');
    const p = partById(Number(tr.dataset.id));
    if (!p) return;
    const field = input.dataset.field;
    // 数量是边输入边预览的；在第一次 input 改值前保存原始快照和起始数量，change 时据此按所选块删除。
    if (field === 'qty' && !editSnapshots.has(input)) {
      editSnapshots.set(input, beginChange());
      if (input.dataset.startQty == null) input.dataset.startQty = String(p.qty);
    }
    if (field === 'name') {
      p.name = input.value;
      state.selectedPartId = p.id;
      scheduleRender();
      scheduleSave();
      if (editorApi) editorApi.refresh();
      return;
    }
    const v = parseFloat(input.value);
    const val = isNaN(v) ? 0 : v;
    if (field === 'w') {
      p.wmm = Math.max(0, toMm(val));
      if (p.shape === 'circle') {
        p.hmm = p.wmm;
        const hInput = tr.querySelector('input[data-field="h"]');
        if (hInput) hInput.value = fmtNum(p.hmm);
      }
    } else if (field === 'h') {
      p.hmm = Math.max(0, toMm(val));
    } else if (field === 'qty') {
      p.qty = Math.max(0, Math.min(500, Math.round(val)));
    } else if (field === 'radius') {
      p.radius = Math.max(0, toMm(val));
    }
    state.selectedPartId = p.id;
    updateCount();
    scheduleRender();
    scheduleSave();
    if (editorApi) editorApi.refresh();
  });

  partsBody().addEventListener('change', e => {
    const control = e.target.closest('[data-field]');
    const before = control ? (editSnapshots.get(control) || beginChange()) : null;
    if (control) editSnapshots.delete(control);
    if (control && control.dataset.field === 'name') {
      const p = partById(Number(control.closest('tr').dataset.id));
      if (p) {
        p.name = control.value.trim();
        control.value = p.name;
        recordHistory(before);
        afterChange({ table: false });
      }
      return;
    }
    if (control && control.dataset.field === 'qty') {
      const tr = control.closest('tr');
      const p = partById(Number(tr.dataset.id));
      if (!p) return;
      const prior = before && Array.isArray(before.parts)
        ? before.parts.find(x => Number(x.id) === p.id) : null;
      const savedStart = Number(control.dataset.startQty);
      const fromQty = prior ? clamp(Math.round(Number(prior.qty) || 0), 0, 500)
        : (Number.isFinite(savedStart) ? clamp(Math.round(savedStart), 0, 500) : p.qty);
      const toQty = clamp(Math.round(Number(control.value) || 0), 0, 500);
      delete control.dataset.startQty;
      const plan = window.CardGeometry.planQuantityBackgrounds(p, fromQty, toQty, p.bgSelected);
      if (!confirmBackgroundRemoval(plan, 'quantity')) {
        p.qty = fromQty;
        control.value = String(fromQty);
        afterChange();
        return;
      }
      window.CardGeometry.applyQuantityBackgrounds(p, fromQty, toQty, p.bgSelected, plan);
      control.value = String(toQty);
      recordHistory(before);
      afterChange({ table: false });
      return;
    }
    const groupSel = e.target.closest('select[data-field="group"]');
    if (groupSel) {
      const tr = groupSel.closest('tr');
      const p = partById(Number(tr.dataset.id));
      if (!p) return;
      const v = groupSel.value;
      if (!v) { renderTable(); return; }
      p.group = v === '__new__' ? ensureGroup(newGroupName()) : v;
      state.selectedPartId = p.id;
      pruneGroups();
      recordHistory(before);
      afterChange();
      return;
    }
    const sel = e.target.closest('select[data-field="shape"]');
    if (sel) {
      const tr = sel.closest('tr');
      const p = partById(Number(tr.dataset.id));
      if (!p) return;
      p.shape = sel.value;
      if (p.shape === 'circle') p.hmm = p.wmm;
      state.selectedPartId = p.id;
      recordHistory(before);
      afterChange();
      return;
    }
    if (control) {
      recordHistory(before);
      afterChange({ table: false });
    }
  });

  partsBody().addEventListener('click', e => {
    const btn = e.target.closest('button[data-action]');
    if (!btn) return;
    const tr = btn.closest('tr');
    const id = Number(tr.dataset.id);
    if (btn.dataset.action === 'edit') { selectPart(id); return; }
    if (btn.dataset.action === 'del') deletePart(id);
  });

  /* ---------------- 排版计算 ---------------- */
  function syncPaperInputs() {
    const custom = $('#paperSizeInput').value === 'custom';
    $('#pageWInput').readOnly = !custom;
    $('#pageHInput').readOnly = !custom;
  }
  function readParams() {
    const paperSize = $('#paperSizeInput').value;
    const preset = PAPER_SIZES[paperSize] || PAPER_SIZES.a4;
    const pageW = clamp(parseFloat($('#pageWInput').value) || preset.w, 50, 1000);
    const pageH = clamp(parseFloat($('#pageHInput').value) || preset.h, 50, 1000);
    return {
      paperSize: paperSize === 'custom' ? 'custom' : (PAPER_SIZES[paperSize] ? paperSize : 'a4'),
      paperName: paperSize === 'custom' ? '自定义' : preset.name,
      pageW, pageH,
      margin: clamp(parseFloat($('#marginInput').value) || 10, 4, Math.max(4, Math.min(30, (Math.min(pageW, pageH) - 10) / 2))),
      gap: clamp(parseFloat($('#gapInput').value) || 0, 0, 20),
      allowRotate: $('#rotateInput').checked,
      showLabels: $('#labelInput').checked,
      showPartNo: $('#partNoInput').checked,
      showInfo: $('#infoInput').checked,
      showList: $('#listInput').checked,
      unit: state.unit,
    };
  }
  function paperFilePrefix(params) {
    return '卡纸' + (params.paperName || 'A4');
  }

  function computeLayout() {
    const params = readParams();
    const opts = {
      pageW: params.pageW, pageH: params.pageH,
      margin: params.margin, gap: params.gap, allowRotate: params.allowRotate,
    };

    // 按份分组：每份从新的一页开始排（不同颜色纸分开打印）
    const byGroup = new Map();
    for (const p of state.parts) {
      const g = p.group || '第 1 份';
      if (!byGroup.has(g)) byGroup.set(g, []);
      byGroup.get(g).push(p);
    }
    const order = state.groups.filter(g => byGroup.has(g));
    for (const g of byGroup.keys()) if (!order.includes(g)) order.push(g);

    const pages = [];
    const oversized = [];
    for (const g of order) {
      const instances = [];
      for (const p of byGroup.get(g)) {
        const qty = Math.floor(p.qty || 0);
        if (qty <= 0 || !(p.wmm > 0) || !(p.hmm > 0)) continue;
        for (let i = 0; i < qty; i++) instances.push({ w: p.wmm, h: p.hmm, ref: p, instanceIndex: i });
      }
      if (!instances.length) continue;
      const res = window.CardPacker.layout(instances, opts);
      for (const pg of res.pages) { pg.group = g; pages.push(pg); }
      for (const it of res.oversized) oversized.push({ ref: it.ref, w: it.w, h: it.h, group: g });
    }

    return {
      result: {
        pages, oversized,
        usable: { w: params.pageW - params.margin * 2, h: params.pageH - params.margin * 2 },
        margin: params.margin, gap: params.gap,
      },
      params,
    };
  }

  function scheduleRender() {
    if (previewTimer) clearTimeout(previewTimer);
    previewTimer = setTimeout(renderPreview, 160);
  }

  /* ---------------- 预览 ---------------- */
  function renderPreview() {
    syncSvgModeUI();
    if (state.svgPages.length) { renderSvgPreview(); return; }
    layoutCache = computeLayout();
    const { result, params } = layoutCache;

    const stats = $('#stats');
    const warn = $('#warnings');
    const pagesEl = $('#pages');

    $('#pageCountBadge').textContent = '';
    $('#layoutTitle').textContent = `${params.paperName} 自动排版 · ${fmtNum(params.pageW)}×${fmtNum(params.pageH)} mm`;
    stats.innerHTML = `<span class="stat-pill">纸张 <b>${params.paperName}</b></span>`;
    if (!result.pages.length) {
      pagesEl.innerHTML = '<p class="empty">先添加零件，这里会显示排版预览。</p>';
    } else {
      const pieceTotal = result.pages.reduce((s, pg) => s + pg.items.length, 0);
      const groupCount = new Set(result.pages.map(pg => pg.group).filter(Boolean)).size;
      const pills = result.pages.map((pg, i) => {
        const util = Math.round(pg.area / pg.usableArea * 100);
        return `<span class="stat-pill">第${i + 1}页 <b>${util}%</b></span>`;
      }).join('');
      stats.innerHTML +=
        `<span class="stat-pill">共 <b>${pieceTotal}</b> 块</span>` +
        `<span class="stat-pill">共 <b>${result.pages.length}</b> 页</span>` +
        (groupCount > 1 ? `<span class="stat-pill">共 <b>${groupCount}</b> 份</span>` : '') + pills;

      pagesEl.innerHTML = '';
      result.pages.forEach((pg, i) => {
        const card = document.createElement('div');
        card.className = 'page-card';
        card.dataset.ar = String(params.pageW / params.pageH);
        const head = `第 ${i + 1} 页` + (groupCount > 1 && pg.group ? ` · ${pg.group}` : '');
        card.dataset.title = head + ' · 点击放大';
        card.title = '点击放大';
        card.innerHTML = `<div class="page-head">${escAttr(head)}</div>` + pageSvg(pg, params, i);
        pagesEl.appendChild(card);
      });

      // 末尾的零件清单页（按机关分组，含全部零件）
      const listPages = params.showList && window.CardExport && window.CardExport.buildListPages
        ? window.CardExport.buildListPages(state.parts, { unit: state.unit, pageW: params.pageW, pageH: params.pageH }) : [];
      listPages.forEach((lp, i) => {
        const card = document.createElement('div');
        card.className = 'page-card';
        card.dataset.ar = String(params.pageW / params.pageH);
        const head = `零件清单 ${i + 1}/${listPages.length}`;
        card.dataset.title = head + ' · 点击放大';
        card.title = '点击放大';
        card.innerHTML = `<div class="page-head">${escAttr(head)}</div>` + listPageSvg(lp);
        pagesEl.appendChild(card);
      });
      if (listPages.length) {
        stats.innerHTML += `<span class="stat-pill">清单 <b>${listPages.length}</b> 页</span>`;
      }
      $('#pageCountBadge').textContent = `${result.pages.length + listPages.length} 页`;
    }

    // 警告：超尺寸 / 无效尺寸
    const msgs = [];
    if (result.oversized.length) {
      const grouped = new Map();
      for (const it of result.oversized) {
        const key = it.ref.id + '|' + (it.group || '');
        grouped.set(key, (grouped.get(key) || 0) + 1);
      }
      for (const [key, count] of grouped) {
        const id = Number(key.split('|')[0]);
        const p = partById(id);
        if (!p) continue;
        const where = p.group ? `「${p.group}」里 ` : '';
        msgs.push(`${where}「${fmtNum(p.wmm)}×${fmtNum(p.hmm)} ${unitLabel()}」有 ${count} 块超出 ${params.paperName} 可排区域，未排入。`);
      }
    }
    const invalid = state.parts.filter(p => p.qty > 0 && (!(p.wmm > 0) || !(p.hmm > 0)));
    if (invalid.length) msgs.push(`有 ${invalid.length} 个零件尺寸无效（宽/高需大于 0）。`);
    warn.innerHTML = msgs.map(m => `<p>${m}</p>`).join('');

    const exp = window.CardExport;
    $('#pdfBtn').disabled = !(result.pages.length && exp && window.jspdf);
    $('#pngBtn').disabled = !(result.pages.length && exp && exp.buildPngPages);
  }

  function dimText(p) {
    if (p.shape === 'circle') {
      return `Ø${fmtNum(p.wmm)}（R${fmtNum(p.wmm / 2)}）`;
    }
    return `${fmtNum(p.wmm)}×${fmtNum(p.hmm)}`;
  }

  /* ---------------- SVG 模板模式 ---------------- */
  function syncSvgModeUI() {
    const on = state.svgPages.length > 0;
    ['#marginInput', '#gapInput', '#rotateInput', '#labelInput', '#partNoInput', '#infoInput', '#listInput'].forEach(sel => { $(sel).disabled = on; });
    document.querySelectorAll('input[name="unit"]').forEach(r => { r.disabled = on; });
    $('#addRowBtn').disabled = on;
    $('#mergeBtn').disabled = on;
    $('#templateBtn').disabled = on;
    $('#svgExitBtn').hidden = !on;
  }

  function renderSvgPreview() {
    layoutCache = null;
    const pages = state.svgPages;
    const params = readParams();
    $('#layoutTitle').textContent = `SVG 模板 · 当前纸张 ${params.paperName} ${fmtNum(params.pageW)}×${fmtNum(params.pageH)} mm`;
    $('#pageCountBadge').textContent = pages.length ? `${pages.length} 页` : '';
    const stats = $('#stats');
    const warn = $('#warnings');
    const pagesEl = $('#pages');

    stats.innerHTML =
      `<span class="stat-pill">SVG 模板 <b>${pages.length}</b> 页</span>` +
      pages.map((pg, i) => `<span class="stat-pill">第${i + 1}页 <b>${pg.wmm}×${pg.hmm}</b> mm</span>`).join('');

    const msgs = [];
    pages.forEach((pg, i) => {
      if (pg.wmm > params.pageW + 0.2 || pg.hmm > params.pageH + 0.2) {
        msgs.push(`第 ${i + 1} 页是 ${pg.wmm}×${pg.hmm} mm，超出当前纸张 ${params.paperName}（${fmtNum(params.pageW)}×${fmtNum(params.pageH)} mm）。导出 PDF 会保留模板原尺寸；若按当前纸张打印，超出部分会被裁掉。`);
      }
    });
    warn.innerHTML = msgs.map(m => `<p>${m}</p>`).join('');

    pagesEl.innerHTML = '';
    pages.forEach((pg, i) => {
      const card = document.createElement('div');
      card.className = 'page-card';
      card.dataset.ar = String(pg.wmm / pg.hmm);
      card.dataset.title = `第 ${i + 1} 页 · ${pg.wmm}×${pg.hmm} mm · 点击放大`;
      card.title = '点击放大';
      const w = Math.min(100, pg.wmm / params.pageW * 100).toFixed(2);
      const h = Math.min(100, pg.hmm / params.pageH * 100).toFixed(2);
      card.innerHTML =
        `<div class="page-head">第 ${i + 1} 页 · ${pg.wmm}×${pg.hmm} mm</div>` +
        `<div class="svg-frame" style="padding-top:${(params.pageH / params.pageW * 100).toFixed(3)}%"><img src="${window.CardSvgTemplate.dataUrl(pg.svg)}" ` +
        `alt="SVG 模板第 ${i + 1} 页" style="width:${w}%;height:${h}%"></div>`;
      pagesEl.appendChild(card);
    });

    const exp = window.CardExport;
    $('#pdfBtn').disabled = !(exp && window.jspdf && pages.length);
    $('#pngBtn').disabled = !(exp && exp.buildPngPages && pages.length);
  }

  function enterSvgMode(pages) {
    const had = state.parts.length || state.svgPages.length;
    const before = beginChange();
    state.svgPages = pages;
    state.parts = [];
    state.groups = [];
    state.selectedPartId = null;
    recordHistory(before);
    afterChange();
    return had;
  }

  function exitSvgMode() {
    if (!state.svgPages.length) return false;
    const before = beginChange();
    state.svgPages = [];
    recordHistory(before);
    afterChange();
    return true;
  }

  /** 清空全部记录（零件、份、SVG 模板），排版参数保留。 */
  function clearAllRecords() {
    const before = beginChange();
    state.parts = [];
    state.groups = [];
    state.svgPages = [];
    state.selectedPartId = null;
    layoutCache = null;
    recordHistory(before);
    afterChange();
    const status = $('#ocrStatus');
    status.hidden = false;
    status.textContent = '已清空。';
  }

  /* ---------------- 点击预览放大 ---------------- */
  function openLightbox(node, title, ar) {
    const lb = $('#lightbox'), stage = $('#lbStage');
    const clone = node.cloneNode(true);
    clone.removeAttribute('class');
    clone.style.width = '';
    clone.style.height = '';
    stage.innerHTML = '';
    stage.appendChild(clone);
    const vw = Math.min(window.innerWidth * 0.94, 1500);
    const vh = window.innerHeight * 0.86;
    const paper = readParams();
    const fallbackAr = paper.pageW / paper.pageH;
    let w = vw, h = w / (ar > 0 ? ar : fallbackAr);
    if (h > vh) { h = vh; w = h * (ar > 0 ? ar : fallbackAr); }
    stage.style.width = Math.round(w) + 'px';
    stage.style.height = Math.round(h) + 'px';
    $('#lbTitle').textContent = title || '';
    lb.hidden = false;
    document.body.style.overflow = 'hidden';
  }

  function closeLightbox() {
    $('#lightbox').hidden = true;
    $('#lbStage').innerHTML = '';
    document.body.style.overflow = '';
  }

  /* ---------------- PNG 导出弹窗 ---------------- */
  function revokePngUrls() {
    pngUrls.forEach(url => URL.revokeObjectURL(url));
    pngUrls = [];
  }

  function closePngModal() {
    $('#pngModal').hidden = true;
    $('#pngList').innerHTML = '';
    revokePngUrls();
    if ($('#lightbox').hidden) document.body.style.overflow = '';
  }

  function openPngModal(built) {
    revokePngUrls();
    const list = $('#pngList');
    list.innerHTML = '';
    built.pages.forEach((pg, i) => {
      const url = URL.createObjectURL(pg.blob);
      pngUrls.push(url);
      const name = escAttr(pg.fileName);
      const item = document.createElement('div');
      item.className = 'png-page';
      item.innerHTML =
        `<a class="png-preview" href="${url}" download="${name}" title="点击保存第 ${i + 1} 页 PNG">` +
        `<img src="${url}" alt="第 ${i + 1} 页 PNG 预览" loading="lazy"></a>` +
        `<div class="png-page-foot"><span>第 ${i + 1} 页 · ${pg.width}×${pg.height} px</span>` +
        `<a class="btn small primary png-save" href="${url}" download="${name}">保存 PNG</a></div>`;
      list.appendChild(item);
    });
    const first = built.pages[0];
    $('#pngModalTitle').textContent = `PNG 已生成（共 ${built.pages.length} 页）`;
    $('#pngModalNote').textContent =
      `白底 PNG：${first.width}×${first.height} px · ${first.dpi}dpi。点图片或“保存 PNG”下载；` +
      `手机上也可长按图片存到相册，打印时选“无边距 / 满幅”。`;
    const saveAll = $('#pngSaveAll');
    saveAll.hidden = built.pages.length < 2;
    saveAll.textContent = `保存全部（${built.pages.length} 页）`;
    $('#pngModal').hidden = false;
    document.body.style.overflow = 'hidden';
  }

  function saveAllPng() {
    const links = Array.from($('#pngList').querySelectorAll('a.png-save'));
    if (!links.length) return;
    links.forEach((a, i) => setTimeout(() => a.click(), i * 180));
    if (links.length > 1) {
      $('#pngModalNote').textContent =
        '已逐页开始保存。若浏览器拦截多页下载，请允许“下载多个文件”，或逐页点“保存 PNG”。';
    }
  }

  /* 份的颜色只用于预览区分纸张，PDF 不印底色 */
  const GROUP_TINTS = [
    ['粉', '#fbe3ee'], ['红', '#fbe3e3'], ['橙', '#fdeedd'], ['黄', '#fcf6d8'],
    ['绿', '#e6f4e2'], ['蓝', '#e3edfb'], ['紫', '#f0e5fa'], ['灰', '#eef0f3'],
    ['黑', '#e9e9e9'], ['米', '#f7f1e6'], ['白', '#ffffff'],
  ];
  function groupTint(p) {
    const g = p.group || '';
    for (const [k, c] of GROUP_TINTS) if (g.includes(k)) return c;
    return '#fbf8f1';
  }

  /** 内部元素统一从 CardGeometry 读取，编辑器、预览和 PDF 不再各自解释数据。 */
  function featureSvg(it, clipId) {
    const p = it.ref;
    if (!(p.wmm > 0) || !(p.hmm > 0)) return '';
    const W = p.wmm, H = p.hmm;
    const g = window.CardGeometry.geometry(p);
    const map = it.rotated
      ? (u, v) => [it.x + (H - v), it.y + u]
      : (u, v) => [it.x + u, it.y + v];
    const line = (ln, style) => {
      const a = map(ln.x1, ln.y1), b = map(ln.x2, ln.y2);
      return `<line x1="${r2(a[0])}" y1="${r2(a[1])}" x2="${r2(b[0])}" y2="${r2(b[1])}" ${style}/>`;
    };
    let s = '<g class="part-features">';
    for (const ln of g.folds) s += line(ln, 'stroke="#5a6473" stroke-width="0.3" stroke-dasharray="2.2 1.8" fill="none"');
    if (g.holes.length) {
      const transform = `translate(${r2(it.x)} ${r2(it.y)})` + (it.rotated ? ` translate(${r2(H)} 0) rotate(90)` : '');
      s += `<defs><clipPath id="${clipId}">${partShapeSvg(p, `transform="${transform}"`)}</clipPath></defs>` +
        `<g clip-path="url(#${clipId})">`;
      for (const h of g.holes) {
        if (h.shape === 'circle') {
          const c = map(h.x, h.y);
          s += `<circle cx="${r2(c[0])}" cy="${r2(c[1])}" r="${r2(h.d / 2)}" fill="#fff" stroke="#2b3442" stroke-width="0.45"/>`;
        } else {
          const a = map(h.x, h.y), b = map(h.x + h.w, h.y + h.h);
          s += `<rect x="${r2(Math.min(a[0], b[0]))}" y="${r2(Math.min(a[1], b[1]))}" width="${r2(Math.abs(b[0] - a[0]))}" height="${r2(Math.abs(b[1] - a[1]))}" fill="#fff" stroke="#2b3442" stroke-width="0.45"/>`;
        }
      }
      s += '</g>';
    }
    for (const sl of g.slots) for (const ln of sl.segments) s += line(ln, 'stroke="#2b3442" stroke-width="0.35" fill="none"');
    for (const ln of g.lines) s += line(ln, 'stroke="#2b3442" stroke-width="0.3" stroke-linecap="round"');
    for (const crv of g.curves) {
      const pts = crv.points.map(q => { const m = map(q.x, q.y); return { x: m[0], y: m[1] }; });
      s += `<path d="${window.CardGeometry.curvePathD(pts, crv.bend)}" fill="none" stroke="#2b3442" stroke-width="0.35" stroke-linecap="round" stroke-linejoin="round"/>`;
    }
    for (const ring of g.rings) {
      const c = map(ring.x, ring.y);
      s += `<circle cx="${r2(c[0])}" cy="${r2(c[1])}" r="${r2(ring.d / 2)}" fill="none" stroke="#2b3442" stroke-width="0.35"/>`;
    }
    for (const box of g.rectLines) {
      const a = map(box.x, box.y), b = map(box.x + box.w, box.y + box.h);
      s += `<rect x="${r2(Math.min(a[0], b[0]))}" y="${r2(Math.min(a[1], b[1]))}" width="${r2(Math.abs(b[0] - a[0]))}" height="${r2(Math.abs(b[1] - a[1]))}" fill="none" stroke="#2b3442" stroke-width="0.35"/>`;
    }
    for (const pt of g.points) {
      s += line({ x1: pt.x - 1, y1: pt.y, x2: pt.x + 1, y2: pt.y }, 'stroke="#2b3442" stroke-width="0.35" stroke-linecap="round"');
      s += line({ x1: pt.x, y1: pt.y - 1, x2: pt.x, y2: pt.y + 1 }, 'stroke="#2b3442" stroke-width="0.35" stroke-linecap="round"');
    }
    return s + '</g>';
  }

  function partShapeSvg(p, attrs) {
    if (p.shape === 'circle') return `<circle cx="${r2(p.wmm / 2)}" cy="${r2(p.hmm / 2)}" r="${r2(p.wmm / 2)}" ${attrs}/>`;
    const rx = p.shape === 'rounded' ? Math.min(p.radius || 0, p.wmm / 2, p.hmm / 2) : 0;
    return `<rect x="0" y="0" width="${r2(p.wmm)}" height="${r2(p.hmm)}" rx="${r2(rx)}" ${attrs}/>`;
  }

  /** 背景跟随零件旋转，并始终裁切在外轮廓内；份的浅色仅用于屏幕预览。 */
  function partBaseSvg(it, clipId) {
    const shape = it.ref, p = window.CardGeometry.backgroundFor(shape, it.instanceIndex), W = shape.wmm, H = shape.hmm;
    const transform = `translate(${r2(it.x)} ${r2(it.y)})` + (it.rotated ? ` translate(${r2(H)} 0) rotate(90)` : '');
    let s = `<g transform="${transform}">`;
    s += partShapeSvg(shape, `fill="${p.bgColor || groupTint(shape)}" stroke="none"`);
    if (p.bgImage) {
      s += `<defs><clipPath id="${clipId}">${partShapeSvg(shape, '')}</clipPath></defs>`;
      s += `<g clip-path="url(#${clipId})">${window.CardGeometry.backgroundImageSvg(p, '')}</g>`;
    }
    return s + '</g>';
  }

  function partOutlineSvg(it) {
    const shape = it.ref, H = shape.hmm;
    const transform = `translate(${r2(it.x)} ${r2(it.y)})` + (it.rotated ? ` translate(${r2(H)} 0) rotate(90)` : '');
    return `<g transform="${transform}">${partShapeSvg(shape, 'class="part-outline" fill="none" stroke="#2b3442" stroke-width="0.45" pointer-events="none"')}</g>`;
  }

  function pageSvg(pg, params, pageIndex) {
    const m = params.margin, pageW = params.pageW, pageH = params.pageH;
    let s = `<svg viewBox="0 0 ${pageW} ${pageH}" preserveAspectRatio="xMidYMid meet" class="page-svg" font-family="Microsoft YaHei, PingFang SC, Hiragino Sans GB, Noto Sans SC, sans-serif" xmlns="http://www.w3.org/2000/svg">`;
    s += `<rect x="0" y="0" width="${pageW}" height="${pageH}" fill="#ffffff"/>`;
    s += `<rect x="${m}" y="${m}" width="${pageW - m * 2}" height="${pageH - m * 2}" fill="none" stroke="#d3dbe6" stroke-width="0.3" stroke-dasharray="2 1.6"/>`;

    pg.items.forEach((it, itemIndex) => {
      const p = it.ref;
      s += `<g class="placed-part" data-part-id="${p.id}" data-instance-index="${it.instanceIndex}" title="点击编辑 ${escAttr(p.name || '零件')}">`;
      s += partBaseSvg(it, `page-bg-${pageIndex}-${itemIndex}`);
      s += featureSvg(it, `page-part-${pageIndex}-${itemIndex}`);
      s += partOutlineSvg(it);
      // 标号和零件名、尺寸都放在零件外侧左上角，同一行排开
      const lb = params.showPartNo ? partOutsideLabel(p) : '';
      const dim = params.showLabels ? dimText(p) : '';
      if (lb || dim) {
        let tx = it.x + 0.6;
        const ty = it.y - 1.1;
        if (lb) {
          s += `<text x="${r2(tx)}" y="${r2(ty)}" font-size="3" font-weight="600" fill="#2b3442">${escAttr(lb)}</text>`;
          tx += textWidthMm(lb, 3, true) + 1.6;
        }
        if (dim) s += `<text x="${r2(tx)}" y="${r2(ty)}" font-size="2.6" fill="#7d8794">${dim}</text>`;
      }
      s += '</g>';
    });

    const legend = window.CardExport && window.CardExport.legendFor
      ? window.CardExport.legendFor(pg, params) : null;
    if (legend) {
      const ff = ' font-family="Microsoft YaHei, PingFang SC, Hiragino Sans GB, Noto Sans SC, sans-serif"';
      s += `<g class="page-legend">` +
        `<text x="${r2(legend.x)}" y="${r2(legend.y + legend.titleMm * 0.85)}" font-size="${legend.titleMm}" font-weight="600"${ff} fill="#3f4a5a">${escAttr(legend.title)}</text>`;
      legend.lines.forEach((line, i) => {
        s += `<text x="${r2(legend.x)}" y="${r2(legend.y + legend.titleH + i * legend.lineMm + legend.fontMm * 0.85)}" font-size="${legend.fontMm}"${ff} fill="#5a6473">${escAttr(line)}</text>`;
      });
      s += `</g>`;
    }

    s += rulerSvg(m, pageW, pageH);
    s += '</svg>';
    return s;
  }

  function listPageSvg(lp) {
    const pageW = lp.wmm || 210, pageH = lp.hmm || 297;
    const scale = Math.min(pageW / 210, pageH / 297);
    const ox = (pageW - 210 * scale) / 2, oy = (pageH - 297 * scale) / 2;
    let s = `<svg viewBox="0 0 ${pageW} ${pageH}" preserveAspectRatio="xMidYMid meet" class="page-svg" font-family="Microsoft YaHei, PingFang SC, Hiragino Sans GB, Noto Sans SC, sans-serif" xmlns="http://www.w3.org/2000/svg">`;
    s += `<rect x="0" y="0" width="${pageW}" height="${pageH}" fill="#ffffff"/>`;
    s += `<g transform="translate(${r2(ox)} ${r2(oy)}) scale(${scale.toFixed(5)})">`;
    const ff = ' font-family="Microsoft YaHei, PingFang SC, Hiragino Sans GB, Noto Sans SC, sans-serif"';
    for (const ln of lp.lines) {
      s += `<text x="${r2(ln.x)}" y="${r2(ln.y)}" font-size="${ln.size}"` +
        (ln.bold ? ' font-weight="600"' : '') + ff +
        ` fill="${ln.color || '#3f4a5a'}">${escAttr(ln.text)}</text>`;
    }
    s += '</g></svg>';
    return s;
  }

  /** PNG 导出用：按当前排版参数生成全部页面（含末尾零件清单页）。 */
  function layoutPageSvgs(layout, params) {
    const pages = layout.pages.map((pg, i) => ({
      svg: pageSvg(pg, params, i), wmm: params.pageW, hmm: params.pageH,
    }));
    if (params.showList && window.CardExport && window.CardExport.buildListPages) {
      window.CardExport.buildListPages(state.parts, { unit: state.unit, pageW: params.pageW, pageH: params.pageH }).forEach(lp => {
        pages.push({ svg: listPageSvg(lp), wmm: params.pageW, hmm: params.pageH });
      });
    }
    return pages;
  }

  function rulerSvg(m, pageW, pageH) {
    const y = pageH - m / 2;
    const length = pageW - m * 2 >= 150 ? 100 : (pageW - m * 2 >= 90 ? 50 : 20);
    const step = length / 10;
    let s = `<line x1="${m}" y1="${r2(y)}" x2="${m + length}" y2="${r2(y)}" stroke="#333" stroke-width="0.25"/>`;
    for (let i = 0; i <= 10; i++) {
      const xx = m + i * step;
      const len = i % 5 === 0 ? 2.2 : 1.4;
      s += `<line x1="${r2(xx)}" y1="${r2(y)}" x2="${r2(xx)}" y2="${r2(y + len)}" stroke="#333" stroke-width="0.2"/>`;
    }
    s += `<text x="${m}" y="${r2(y - 1)}" font-size="3" fill="#555">0</text>`;
    s += `<text x="${m + length / 2}" y="${r2(y - 1)}" font-size="3" text-anchor="middle" fill="#555">${length / 2}</text>`;
    s += `<text x="${m + length}" y="${r2(y - 1)}" font-size="3" text-anchor="end" fill="#555">${length} mm</text>`;
    s += `<text x="${pageW - m}" y="${r2(y + 2.6)}" font-size="2.6" text-anchor="end" fill="#8a93a0">打印请选 100% 实际大小</text>`;
    return s;
  }

  /* ---------------- 图片识别 ---------------- */
  async function handleFiles(files) {
    const list = Array.from(files || []).filter(f => f && f.type && f.type.startsWith('image/'));
    if (!list.length || ocrBusy) return;
    exitSvgMode();
    const before = beginChange();
    ocrBusy = true;
    const addGroup = currentAddGroup();
    const mech = nextMechNo();
    let no = 0;
    const status = $('#ocrStatus');
    status.hidden = false;
    status.textContent = '准备识别…';

    let found = 0, unparsed = 0, pieces = 0;
    try {
      for (const file of list) {
        const res = await window.CardOcr.recognize(file, msg => { status.textContent = msg; });
        for (const r of res.rows) {
          found++;
          if (!r.parts || !r.parts.length) {
            // 没解析出来：仍加一行占位，附上缩略图和原文，方便用户对照补填
            unparsed++;
            state.parts.push({
              id: idSeq++,
              shape: 'rect',
              wmm: null,
              hmm: null,
              qty: clamp(Math.round(r.qty || 1), 1, 500),
              radius: 3,
              thumb: r.thumb || null,
              raw: r.raw || '',
              group: addGroup,
              mech, no: ++no,
            });
            continue;
          }
          for (const part of r.parts) {
            state.parts.push({
              id: idSeq++,
              shape: 'rect',
              wmm: toMm(part.w),
              hmm: toMm(part.h),
              qty: clamp(Math.round(part.qty || 1), 1, 500),
              radius: 3,
              thumb: r.thumb || null,
              raw: r.raw || '',
              group: addGroup,
              mech, no: ++no,
            });
            pieces++;
          }
        }
      }
      recordHistory(before);
      afterChange();
      let msg = `识别完成：${found} 处标注 → ${pieces} 个尺寸`;
      if (unparsed) msg += `，${unparsed} 处待补`;
      status.textContent = msg;
    } catch (err) {
      status.textContent = '识别失败：' + (err && err.message ? err.message : err);
    } finally {
      ocrBusy = false;
    }
  }

  /* ---------------- 事件绑定 ---------------- */
  function bind() {
    document.querySelectorAll('.view-tab').forEach(btn => btn.addEventListener('click', () => switchView(btn.dataset.view)));
    $('#importBtn').addEventListener('click', () => {
      switchView('list');
      $('#importCard').scrollIntoView({ behavior: 'smooth', block: 'start' });
    });
    $('#undoBtn').addEventListener('click', undo);
    $('#redoBtn').addEventListener('click', redo);
    $('#saveProjectBtn').addEventListener('click', saveProjectFile);
    $('#openProjectBtn').addEventListener('click', () => $('#projectInput').click());
    $('#projectInput').addEventListener('change', e => {
      if (e.target.files && e.target.files[0]) openProjectFile(e.target.files[0]);
      e.target.value = '';
    });

    const dz = $('#dropzone');
    dz.addEventListener('dragover', e => { e.preventDefault(); dz.classList.add('drag'); });
    dz.addEventListener('dragleave', () => dz.classList.remove('drag'));
    dz.addEventListener('drop', e => {
      e.preventDefault();
      dz.classList.remove('drag');
      handleFiles(e.dataTransfer.files);
    });
    $('#browseBtn').addEventListener('click', () => $('#fileInput').click());
    dz.addEventListener('click', e => { if (!e.target.closest('button, input, a')) $('#fileInput').click(); });
    $('#fileInput').addEventListener('change', e => {
      handleFiles(e.target.files);
      e.target.value = '';
    });

    $('#templateBtn').addEventListener('click', () => {
      $('#manualText').value = TEMPLATE_TEXT;
      $('#manualText').focus();
    });

    $('#parseTextBtn').addEventListener('click', () => {
      const raw = $('#manualText').value;
      if (/<svg[\s>]/i.test(raw)) {
        const pages = window.CardSvgTemplate ? window.CardSvgTemplate.parse(raw) : null;
        if (!pages || !pages.length) {
          $('#ocrStatus').hidden = false;
          $('#ocrStatus').textContent = '没认出 SVG，请检查代码是否完整。';
          return;
        }
        const replaced = enterSvgMode(pages);
        $('#manualText').value = '';
        $('#ocrStatus').hidden = false;
        $('#ocrStatus').textContent =
          `已导入 SVG 模板 ${pages.length} 页${replaced ? '（已替换原有内容）' : ''}。`;
        return;
      }
      // “零件 / 规格 / 数量 / 折痕细节”表格
      const before = beginChange();
      const tableRows = window.CardParse.parseTable(raw, state.unit);
      if (tableRows) {
        if (state.svgPages.length) state.svgPages = [];
        // 带颜色列：颜色不同自动分成不同的份
        const colors = [];
        for (const r of tableRows) {
          const c = (r.color || '').trim();
          if (c && !colors.includes(c)) colors.push(c);
        }
        const byColor = colors.length > 0;
        // 没有颜色列的表格：每次解析都作为新的一份，不覆盖之前的内容
        const target = byColor ? '' : newGroupName();
        // 每一次粘贴的表格 = 一个机关，行号从 1 开始
        const mech = nextMechNo();
        let rowNo = 0;

        for (const r of tableRows) {
          const g = byColor ? ensureGroup((r.color || '').trim() || '未着色') : ensureGroup(target);
          const wmm = r.wmm > 0 ? r.wmm : toMm(r.w);
          const hmm = r.hmm > 0 ? r.hmm : toMm(r.h);
          const shape = r.shape || 'rect';
          const folds = window.CardParse.parseFolds(r.foldText || '', wmm, hmm, state.unit);
          const cutsSpec = window.CardParse.parseCuts(r.foldText || '', state.unit);
          const decor = window.CardParse.parseDecor(r.foldText || '', wmm, hmm, state.unit);
          state.parts.push({
            id: idSeq++, shape, wmm, hmm,
            qty: clamp(Math.round(r.qty || 1), 1, 500),
            radius: 3, thumb: null, raw: r.raw,
            name: r.name || '', foldText: r.foldText || '', folds, cutsSpec, decor,
            group: g,
            mech, no: ++rowNo,
          });
        }
        $('#manualText').value = '';
        recordHistory(before);
        afterChange();
        $('#ocrStatus').hidden = false;
        $('#ocrStatus').textContent = byColor
          ? `已添加 ${tableRows.length} 行（机关 ${mech}，${colors.length} 份）`
          : `已添加 ${tableRows.length} 行（机关 ${mech}）`;
        return;
      }
      const rows = window.CardParse.parseLines(raw);
      if (!rows.length) {
        $('#ocrStatus').hidden = false;
        $('#ocrStatus').textContent = '没有解析出尺寸（示例：5*21 x2）。';
        return;
      }
      if (state.svgPages.length) state.svgPages = []; // 切回零件模式
      const addGroup = currentAddGroup();
      const mech = nextMechNo();
      let rowNo = 0;
      for (const r of rows) {
        state.parts.push({
          id: idSeq++,
          shape: 'rect',
          wmm: toMm(r.w),
          hmm: toMm(r.h),
          qty: clamp(Math.round(r.qty || 1), 1, 500),
          radius: 3,
          thumb: null,
          raw: r.raw,
          group: addGroup,
          mech, no: ++rowNo,
        });
      }
      $('#manualText').value = '';
      recordHistory(before);
      afterChange();
      $('#ocrStatus').hidden = false;
      $('#ocrStatus').textContent = `已添加 ${rows.length} 行（机关 ${mech}）`;
    });

    $('#addRowBtn').addEventListener('click', () => {
      const before = beginChange();
      const last = state.parts[state.parts.length - 1];
      const mech = last && last.mech ? last.mech : nextMechNo();
      let no = 1;
      for (const p of state.parts) if (p.mech === mech && p.no >= no) no = p.no + 1;
      const mechName = (state.parts.find(p => p.mech === mech) || {}).mechName || '';
      state.parts.push({
        id: idSeq++, shape: 'rect',
        wmm: toMm(5), hmm: toMm(5), qty: 1, radius: 3, thumb: null, raw: '',
        group: currentAddGroup(),
        mech, no, mechName,
      });
      state.selectedPartId = idSeq - 1;
      endChange(before);
    });

    $('#mergeBtn').addEventListener('click', () => {
      const before = beginChange();
      const keep = [];
      const byKey = new Map();
      for (const p of state.parts) {
        const hasBackground = !!(p.bgImage || p.bgColor || Object.keys(p.bgInstances || {}).length);
        if (!(p.wmm > 0) || !(p.hmm > 0) || hasBackground || window.CardGeometry.ensureFeatures(p).length) { keep.push(p); continue; }
        const key = `${p.mech || 0}|${p.group || ''}|${Math.round(p.wmm)}x${Math.round(p.hmm)}|${p.shape}`;
        const hit = byKey.get(key);
        if (hit) hit.qty = Math.min(500, (hit.qty || 0) + (p.qty || 0));
        else { byKey.set(key, p); keep.push(p); }
      }
      const removed = state.parts.length - keep.length;
      state.parts = keep;
      pruneGroups();
      recordHistory(before);
      afterChange();
      const status = $('#ocrStatus');
      status.hidden = false;
      status.textContent = removed
        ? `已合并 ${removed} 行。`
        : '没有可合并的行。';
    });

    $('#clearAllBtn').addEventListener('click', () => {
      const total = state.parts.length;
      if (!total && !state.svgPages.length && !state.groups.length) {
        const status = $('#ocrStatus');
        status.hidden = false;
        status.textContent = '现在没有记录可清空。';
        return;
      }
      const what = state.svgPages.length
        ? `SVG 模板 ${state.svgPages.length} 页`
        : `${total} 行零件（${state.groups.length} 份）`;
      if (!window.confirm(`清空所有记录？将删除：${what}。误操作可立即点“撤销”恢复。`)) return;
      clearAllRecords();
    });

    $('#mechBar').addEventListener('focusin', e => {
      if (e.target.matches('input[data-mech]') && !editSnapshots.has(e.target)) editSnapshots.set(e.target, beginChange());
    });
    $('#mechBar').addEventListener('input', e => {
      const input = e.target.closest('input[data-mech]');
      if (!input) return;
      const mech = Number(input.dataset.mech);
      const name = input.value.trim();
      for (const p of state.parts) if (p.mech === mech) p.mechName = name;
      // 只改表里的标号，别重绘输入框（会丢焦点）
      document.querySelectorAll('#partsBody tr').forEach(tr => {
        const p = partById(Number(tr.dataset.id));
        if (!p || p.mech !== mech) return;
        const cell = tr.querySelector('.no-cell');
        if (cell) {
          cell.textContent = partLabel(p) || '–';
          cell.title = `机关 ${p.mech} 的第 ${p.no} 个组件`;
        }
      });
      scheduleRender();
      scheduleSave();
      if (editorApi) editorApi.refresh();
    });
    $('#mechBar').addEventListener('change', e => {
      const input = e.target.closest('input[data-mech]');
      if (!input) return;
      recordHistory(editSnapshots.get(input));
      editSnapshots.delete(input);
      updateHistoryButtons();
    });
    $('#groupBar').addEventListener('click', e => {
      const btn = e.target.closest('button[data-group]');
      if (!btn) return;
      const g = btn.dataset.group;
      const before = beginChange();
      const n = state.parts.filter(p => p.group === g).length;
      state.parts = state.parts.filter(p => p.group !== g);
      state.groups = state.groups.filter(x => x !== g);
      recordHistory(before);
      afterChange();
      const status = $('#ocrStatus');
      status.hidden = false;
      status.textContent = n
        ? `已清空「${g}」。`
        : `已移除「${g}」。`;
    });

    document.querySelectorAll('input[name="unit"]').forEach(radio => {
      radio.addEventListener('change', () => {
        if (!radio.checked) return;
        const before = beginChange();
        state.unit = radio.value;
        recordHistory(before);
        afterChange();
      });
    });

    $('#paperSizeInput').addEventListener('change', () => {
      const preset = PAPER_SIZES[$('#paperSizeInput').value];
      if (preset) {
        $('#pageWInput').value = preset.w;
        $('#pageHInput').value = preset.h;
      }
      syncPaperInputs();
      scheduleRender();
      scheduleSave();
    });
    ['#pageWInput', '#pageHInput'].forEach(sel => {
      $(sel).addEventListener('input', () => { scheduleRender(); scheduleSave(); });
      $(sel).addEventListener('change', () => {
        const params = readParams();
        $('#pageWInput').value = params.pageW;
        $('#pageHInput').value = params.pageH;
        scheduleRender();
        scheduleSave();
      });
    });

    ['#marginInput', '#gapInput', '#rotateInput', '#labelInput', '#partNoInput', '#infoInput', '#listInput'].forEach(sel => {
      const changed = () => { scheduleRender(); scheduleSave(); };
      $(sel).addEventListener('input', changed);
      $(sel).addEventListener('change', changed);
    });

    $('#svgExitBtn').addEventListener('click', () => {
      if (!exitSvgMode()) return;
      $('#ocrStatus').hidden = false;
      $('#ocrStatus').textContent = '已退出 SVG 模板模式。';
    });

    $('#pages').addEventListener('click', e => {
      const placed = e.target.closest('.placed-part[data-part-id]');
      if (placed) {
        const index = Number(placed.dataset.instanceIndex) || 0;
        selectPart(Number(placed.dataset.partId));
        if (editorApi) editorApi.selectBackgroundInstance(index);
        return;
      }
      const card = e.target.closest('.page-card');
      if (!card) return;
      const node = card.querySelector('svg, .svg-frame img, img');
      if (!node) return;
      openLightbox(node, card.dataset.title, parseFloat(card.dataset.ar));
    });
    $('#lbClose').addEventListener('click', closeLightbox);
    $('#lightbox').addEventListener('click', e => { if (e.target.id === 'lightbox') closeLightbox(); });
    $('#pngClose').addEventListener('click', closePngModal);
    $('#pngModal').addEventListener('click', e => { if (e.target.id === 'pngModal') closePngModal(); });
    $('#pngSaveAll').addEventListener('click', saveAllPng);
    document.addEventListener('keydown', e => {
      if (e.key === 'Escape') {
        if (!$('#pngModal').hidden) { closePngModal(); return; }
        if (!$('#lightbox').hidden) closeLightbox();
      }
      if (e.isComposing) return;
      const mod = e.ctrlKey || e.metaKey;
      if (!mod || e.altKey) return;
      const key = e.key.toLowerCase();
      const isUndo = key === 'z' && !e.shiftKey;
      const isRedo = key === 'y' || (key === 'z' && e.shiftKey);
      if (!isUndo && !isRedo) return;
      e.preventDefault();
      const active = document.activeElement;
      if (active && /INPUT|TEXTAREA|SELECT/.test(active.tagName)) {
        if (active.tagName !== 'SELECT') active.dispatchEvent(new Event('change', { bubbles: true }));
        if (active.blur) active.blur();
      }
      if (isUndo) undo(); else redo();
    });

    $('#pdfBtn').addEventListener('click', async () => {
      const status = $('#ocrStatus');
      try {
        if (state.svgPages.length) {
          status.hidden = false;
          status.textContent = '正在导出…';
          await window.CardExport.exportSvgPdf(state.svgPages);
          status.textContent = 'PDF 已生成。';
          return;
        }
        layoutCache = computeLayout();
        if (!layoutCache.result.pages.length) return;
        status.hidden = false;
        status.textContent = '正在导出…';
        await window.CardExport.exportPdf(layoutCache.result, {
          pageW: layoutCache.params.pageW, pageH: layoutCache.params.pageH,
          margin: layoutCache.params.margin,
          showLabels: layoutCache.params.showLabels,
          showPartNo: layoutCache.params.showPartNo,
          showInfo: layoutCache.params.showInfo,
          showList: layoutCache.params.showList,
          parts: state.parts,
          unit: state.unit,
          filePrefix: paperFilePrefix(layoutCache.params),
        });
        status.hidden = false;
        status.textContent = 'PDF 已生成。';
      } catch (err) {
        status.hidden = false;
        status.textContent = '生成 PDF 失败：' + (err && err.message ? err.message : err);
      }
    });

    $('#pngBtn').addEventListener('click', async () => {
      if (pngBusy) return;
      const status = $('#ocrStatus');
      const btn = $('#pngBtn');
      const label = btn.textContent;
      pngBusy = true;
      btn.disabled = true;
      btn.textContent = '正在生成 PNG…';
      status.hidden = false;
      status.textContent = '正在生成 PNG…';
      try {
        let pages, prefix;
        if (state.svgPages.length) {
          pages = state.svgPages;
          prefix = '卡纸模板';
        } else {
          layoutCache = computeLayout();
          if (!layoutCache.result.pages.length) { status.hidden = true; return; }
          pages = layoutPageSvgs(layoutCache.result, layoutCache.params);
          prefix = paperFilePrefix(layoutCache.params);
        }
        status.textContent = `正在生成 PNG（共 ${pages.length} 页，请稍候）…`;
        const built = await window.CardExport.buildPngPages(pages, {
          prefix,
          onProgress: (done, total) => { status.textContent = `正在生成 PNG（${done}/${total} 页）…`; },
        });
        openPngModal(built);
        status.textContent = `PNG 已生成，共 ${built.pages.length} 页，请在弹窗中保存。`;
      } catch (err) {
        status.hidden = false;
        status.textContent = '生成 PNG 失败：' + (err && err.message ? err.message : err);
      } finally {
        pngBusy = false;
        btn.textContent = label;
        const exp = window.CardExport;
        btn.disabled = state.svgPages.length
          ? !(exp && exp.buildPngPages)
          : !(exp && exp.buildPngPages && layoutCache && layoutCache.result && layoutCache.result.pages.length);
      }
    });
  }

  /* ---------------- 初始化 ---------------- */
  loadLocal();
  renderTable();
  bind();
  editorApi = {
    refresh: () => window.CardEditor.refresh(),
    getParts: () => state.parts,
    getSelectedPart: () => partById(state.selectedPartId),
    getUnit: () => state.unit,
    getGroups: () => state.groups.slice(),
    getColorGroups: () => GROUP_TINTS.map(([key, color]) => ({ name: key + '色', color })),
    getView: () => state.view,
    groupTint,
    selectPart,
    createPart,
    duplicatePart,
    deletePart,
    previewLayout: () => switchView('layout'),
    updatePart,
    beginChange,
    endChange: before => endChange(before),
    transientChange: () => { scheduleRender(); },
    confirmBackgroundRemoval,
    selectBackgroundInstance: index => {
      const p = partById(state.selectedPartId);
      if (!p) return;
      p.bgSelected = clamp(Math.round(Number(index) || 0), 0, Math.max(0, (p.qty || 1) - 1));
      scheduleSave();
      if (editorApi) editorApi.refresh();
    },
  };
  window.CardEditor.init(editorApi);
  ensureBackgroundMetadata();
  renderPreview();
  switchView(state.view);
})();
