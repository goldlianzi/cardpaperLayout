/* 可视化零件编辑器：SVG 命中与拖拽，模型始终保存本地 mm 坐标。 */
(function (global) {
  'use strict';
  let api = null;
  let svg, inspector, partList, statusEl, featureBar;
  let selectedFeatureId = null;
  let tool = 'select';
  let slotKindChoice = '卡';
  const toolChoices = { circle: 'roundHole', rect: 'rectHole', line: 'fold', slot: 'slot' };
  const toolHollow = { circle: true, rect: true };
  const TOOL_FAMILY = {
    roundHole: 'circle', ring: 'circle',
    rectHole: 'rect', rectLine: 'rect',
    fold: 'line', line: 'line', curve: 'curve', slot: 'slot',
  };
  let drag = null;
  let pending = null; // 两点工具（曲线/直线）已点的第一个点
  let bgScaleSnapshot = null;
  let bgSelected = false;
  let selectedBgIndex = 0;
  let bgPartId = null;
  let colorPickerPartId = null;
  let sizeEditPartId = null;
  const $ = (s, r = document) => r.querySelector(s);
  const r2 = v => Math.round((Number(v) || 0) * 100) / 100;
  const clamp = (v, lo, hi) => Math.max(lo, Math.min(hi, v));
  const esc = v => String(v == null ? '' : v).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/"/g, '&quot;');
  const deepEqual = (a, b) => JSON.stringify(a) === JSON.stringify(b);

  function part() { return api && api.getSelectedPart(); }
  function currentBgIndex(p) { return clamp(selectedBgIndex, 0, Math.max(0, (p && p.qty || 1) - 1)); }
  function hasCustomBackground(p, index = currentBgIndex(p)) {
    return !!(p && p.bgMode === 'each' && p.bgInstances && p.bgInstances[index]);
  }
  function effectiveBackground(p) { return global.CardGeometry.backgroundFor(p, currentBgIndex(p)); }
  function backgroundTarget(p, create, index = currentBgIndex(p)) {
    if (p.bgMode !== 'each') return p;
    if (!p.bgInstances) p.bgInstances = {};
    if (p.bgInstances[index] || !create) return p.bgInstances[index] || global.CardGeometry.backgroundFor(p, index);
    const source = global.CardGeometry.backgroundFor(p, index);
    const bg = {};
    for (const key of ['bgColor', 'bgImage', 'bgFit', 'bgScale', 'bgImageW', 'bgImageH', 'bgX', 'bgY']) bg[key] = source[key];
    p.bgInstances[index] = bg;
    return bg;
  }
  function clampBackgroundTarget(p, bg) {
    const effective = Object.assign({}, p, bg);
    global.CardGeometry.clampBackground(effective);
    bg.bgX = effective.bgX;
    bg.bgY = effective.bgY;
  }
  function features(p) { return global.CardGeometry.ensureFeatures(p); }
  function selectedFeature(p) { return (p && features(p).find(f => f.id === selectedFeatureId)) || null; }
  function clampCircleInside(f, p) {
    const W = Number(p.wmm) || 0, H = Number(p.hmm) || 0;
    f.d = r2(clamp(Number(f.d) || 1, 0.1, Math.max(0.1, Math.min(W, H))));
    const r = f.d / 2;
    f.x = r2(clamp(Number(f.x) || 0, r, Math.max(r, W - r)));
    f.y = r2(clamp(Number(f.y) || 0, r, Math.max(r, H - r)));
  }
  function clampRectInside(f, p) {
    const W = Number(p.wmm) || 0, H = Number(p.hmm) || 0;
    f.w = r2(clamp(Number(f.w) || 0, 0.1, Math.max(0.1, W)));
    f.h = r2(clamp(Number(f.h) || 0, 0.1, Math.max(0.1, H)));
    f.x = r2(clamp(Number(f.x) || 0, 0, Math.max(0, W - f.w)));
    f.y = r2(clamp(Number(f.y) || 0, 0, Math.max(0, H - f.h)));
  }
  function curveBox(points, bend) {
    const pts = Array.isArray(points) ? points : [];
    const info = global.CardGeometry.curveInfo(pts, bend);
    const all = info && Math.abs(info.bend) > 1e-6 ? global.CardGeometry.sampleCurve(pts, 24, bend) : pts.slice();
    if (!all.length) return { x1: 0, y1: 0, x2: 0, y2: 0, w: 0, h: 0 };
    let x1 = Infinity, y1 = Infinity, x2 = -Infinity, y2 = -Infinity;
    for (const pt of all) {
      const x = Number(pt.x) || 0, y = Number(pt.y) || 0;
      if (x < x1) x1 = x; if (y < y1) y1 = y;
      if (x > x2) x2 = x; if (y > y2) y2 = y;
    }
    return { x1, y1, x2, y2, w: x2 - x1, h: y2 - y1 };
  }
  function isTwoPointLine(f) {
    return !!f && (f.type === 'fold' || f.type === 'line') && Array.isArray(f.points) && f.points.length >= 2;
  }
  function curveInside(points, bend, p) {
    const W = Number(p.wmm) || 0, H = Number(p.hmm) || 0;
    return global.CardGeometry.sampleCurve(points, 24, bend).every(q => q.x >= -1e-6 && q.y >= -1e-6 && q.x <= W + 1e-6 && q.y <= H + 1e-6);
  }
  /** 把曲度限制在曲线本身不出零件外框的范围内（二分找当前方向的最大弯曲）。 */
  function clampCurveBend(points, bend, p) {
    const info = global.CardGeometry.curveInfo(points, 0);
    if (!info || info.len <= 1e-6) return 0;
    const val = Number(bend) || 0;
    if (Math.abs(val) < 1e-6) return 0;
    const sign = val > 0 ? 1 : -1;
    const W = Number(p.wmm) || 0, H = Number(p.hmm) || 0;
    let lo = 0, hi = Math.max(W, H) + 1;
    while (hi < 1e5 && curveInside(points, sign * hi, p)) hi *= 2;
    for (let i = 0; i < 30; i++) {
      const mid = (lo + hi) / 2;
      if (curveInside(points, sign * mid, p)) lo = mid; else hi = mid;
    }
    const max = Math.floor(lo * 100) / 100;
    return r2(sign * Math.min(Math.abs(val), max));
  }
  function lineLen(points) {
    if (!Array.isArray(points) || points.length < 2) return 0;
    return Math.hypot(points[1].x - points[0].x, points[1].y - points[0].y);
  }
  function fromMm(mm) { return api.getUnit() === 'mm' ? mm : mm / 10; }
  function toMm(v) { return api.getUnit() === 'mm' ? v : v * 10; }
  function fmt(mm) {
    if (mm == null || !isFinite(mm)) return '';
    return String(Math.round(fromMm(mm) * 10) / 10);
  }
  function unit() { return api.getUnit() === 'mm' ? 'mm' : 'cm'; }
  function dimText(p) {
    if (p.shape === 'circle') return 'Ø' + fmt(p.wmm) + '（R' + fmt(p.wmm / 2) + '）';
    return fmt(p.wmm) + '×' + fmt(p.hmm);
  }
  function setStatus(text) { statusEl.textContent = text; }

  function colorOptions() {
    const options = api.getColorGroups();
    const names = new Set(options.map(o => o.name));
    for (const group of api.getGroups()) {
      if (!names.has(group)) { options.push({ name: group, color: api.groupTint({ group }) }); names.add(group); }
    }
    return options;
  }

  function renderPartList() {
    const parts = api.getParts();
    const selected = part();
    $('#editorPartCount').textContent = parts.length ? parts.length + ' 种' : '';
    if (!parts.length) {
      partList.innerHTML = '<div class="editor-empty">还没有零件。<br>从上方新建，或到“核对清单”导入。</div>';
      return;
    }
    partList.innerHTML = parts.map(p => {
      const icon = p.shape === 'circle' ? '○' : (p.shape === 'rounded' ? '▢' : '▱');
      const active = selected && selected.id === p.id;
      let row = `<div class="editor-part-entry"><div class="editor-part-item${active ? ' active' : ''}" data-part-id="${p.id}">` +
        `<button type="button" class="editor-part-icon ${esc(p.shape)}" data-color-part="${p.id}" style="background:${esc(api.groupTint(p))}" title="颜色分类：${esc(p.group || '未分组')}；点击更改">${icon}</button>` +
        `<div class="editor-part-text"><input class="editor-part-name" data-inline-name="${p.id}" value="${esc(p.name || '')}" placeholder="未命名零件" aria-label="零件名称">` +
        `<button type="button" class="editor-part-dim" data-size-part="${p.id}" title="点击修改外形尺寸" aria-label="修改 ${esc(dimText(p))} ${esc(unit())} 外形尺寸">${esc(dimText(p))} ${esc(unit())}</button></div>` +
        `<label class="editor-part-qty" title="数量">×<input type="number" min="0" max="500" step="1" data-inline-qty="${p.id}" value="${p.qty || 0}" aria-label="数量"></label>` +
        `<div class="editor-part-floating"><button type="button" data-row-action="duplicate" data-id="${p.id}" title="复制零件" aria-label="复制零件"><svg viewBox="0 0 16 16" aria-hidden="true"><rect x="5" y="5" width="9" height="9" rx="1.5"/><path d="M11 5V3.5A1.5 1.5 0 0 0 9.5 2h-6A1.5 1.5 0 0 0 2 3.5v6A1.5 1.5 0 0 0 3.5 11H5"/></svg></button><button type="button" class="danger" data-row-action="delete" data-id="${p.id}" title="删除零件" aria-label="删除零件"><svg viewBox="0 0 16 16" aria-hidden="true"><path d="M2.5 4.5h11M6 4.5V3a1 1 0 0 1 1-1h2a1 1 0 0 1 1 1v1.5M4.2 4.5l.6 8.2a1.2 1.2 0 0 0 1.2 1.1h4a1.2 1.2 0 0 0 1.2-1.1l.6-8.2M6.7 7v4M9.3 7v4"/></svg></button></div></div>`;
      if (colorPickerPartId === p.id) {
        row += `<div class="part-color-palette" aria-label="选择颜色分类">${colorOptions().map(o => `<button type="button" data-set-color="${esc(o.name)}" data-color-part="${p.id}" title="改为${esc(o.name)}"><span style="background:${esc(o.color)}"></span><small>${esc(o.name)}</small></button>`).join('')}</div>`;
      } else if (sizeEditPartId === p.id) {
        const sizeInput = (label, key, value) => `<label>${esc(label)}（${esc(unit())}）<input type="number" step="0.1" data-size-field="${key}" data-size-part="${p.id}" value="${esc(value)}"></label>`;
        const fields = p.shape === 'circle'
          ? sizeInput('直径', 'w', fmt(p.wmm)) + sizeInput('半径', 'r', fmt(p.wmm / 2))
          : sizeInput('宽', 'w', fmt(p.wmm)) + sizeInput('高', 'h', fmt(p.hmm)) +
            (p.shape === 'rounded' ? sizeInput('圆角半径', 'radius', fmt(p.radius || 0)) : '');
        row += `<div class="part-size-editor" aria-label="修改外形尺寸">${fields}<button type="button" class="part-size-done" data-close-size="${p.id}">完成</button></div>`;
      }
      return row + '</div>';
    }).join('');
  }

  function featureSummary(f) {
    if (f.type === 'roundHole' || f.type === 'ring') return 'Ø' + fmt(f.d) + ' ' + unit();
    if (f.type === 'rectHole' || f.type === 'rectLine') return fmt(f.w) + '×' + fmt(f.h) + ' ' + unit();
    if (f.type === 'fold' || f.type === 'line') {
      if (isTwoPointLine(f)) return '长 ' + fmt(lineLen(f.points)) + ' ' + unit();
      return (f.dir === 'h' ? '横线' : f.dir === 'diag' ? '对角线' : '竖线');
    }
    if (f.type === 'curve') {
      const pts = Array.isArray(f.points) ? f.points : [];
      if (pts.length === 2) return '曲度 ' + fmt(f.bend || 0) + ' ' + unit();
      return pts.length + ' 个点';
    }
    if (f.type === 'slot') return ({ left: '左边', right: '右边', top: '顶边', bottom: '底边' })[f.side] || '';
    return fmt(f.x) + ', ' + fmt(f.y);
  }

  function featureBarField(label, key, value) {
    return `<label class="feature-bar-field"><span>${esc(label)}</span><input type="number" step="0.1" data-feature-field="${esc(key)}" value="${esc(value)}"><em>${esc(unit())}</em></label>`;
  }
  function featureBarSelect(label, key, options, current) {
    return `<label class="feature-bar-field"><span>${esc(label)}</span><select data-feature-field="${esc(key)}">` +
      options.map(o => `<option value="${o[0]}"${current === o[0] ? ' selected' : ''}>${esc(o[1])}</option>`).join('') + '</select></label>';
  }
  function featureBarCheck(label, key, checked, title) {
    return `<label class="feature-bar-field" title="${esc(title)}"><input type="checkbox" data-feature-field="${esc(key)}"${checked ? ' checked' : ''}><span>${esc(label)}</span></label>`;
  }

  function renderFeatureBar(p) {
    const f = selectedFeature(p);
    if (!f) {
      featureBar.hidden = true;
      featureBar.innerHTML = '';
      return;
    }
    let fields = '', actions = '';
    if (f.type === 'roundHole' || f.type === 'ring') {
      fields = featureBarCheck('镂空', 'hollow', f.type === 'roundHole', '勾选为白色挖空；取消只画圆线') +
        featureBarField('直径', 'd', fmt(f.d)) + featureBarField('半径', 'r', fmt(f.d / 2)) + featureBarField('中心距左', 'x', fmt(f.x)) + featureBarField('中心距顶', 'y', fmt(f.y));
      actions = '<button type="button" class="btn small" data-center="both">居中</button>';
    } else if (f.type === 'rectHole' || f.type === 'rectLine') {
      fields = featureBarCheck('镂空', 'hollow', f.type === 'rectHole', '勾选为白色挖空；取消只画矩形线框') +
        featureBarField('宽', 'w', fmt(f.w)) + featureBarField('高', 'h', fmt(f.h)) + featureBarField('距左', 'x', fmt(f.x)) + featureBarField('距顶', 'y', fmt(f.y));
      actions = '<button type="button" class="btn small" data-center="both">居中</button>';
    } else if (f.type === 'point') {
      fields = featureBarField('距左', 'x', fmt(f.x)) + featureBarField('距顶', 'y', fmt(f.y));
    } else if (f.type === 'curve') {
      const pts = Array.isArray(f.points) ? f.points : [];
      if (pts.length === 2) {
        fields = featureBarField('曲度', 'bend', fmt(f.bend || 0)) +
          `<span class="feature-bar-note">拖动中点改曲度，拖动两端改端点（负值反向弯）</span>`;
      } else {
        fields = `<span class="feature-bar-note">${pts.length} 个点</span>`;
      }
    } else if (f.type === 'fold' || f.type === 'line') {
      if (isTwoPointLine(f)) {
        const a = f.points[0], b = f.points[1];
        fields = featureBarField('起点距左', 'x1', fmt(a.x)) + featureBarField('起点距顶', 'y1', fmt(a.y)) +
          featureBarField('终点距左', 'x2', fmt(b.x)) + featureBarField('终点距顶', 'y2', fmt(b.y));
      } else {
        fields = featureBarSelect('方向', 'dir', f.type === 'fold' ? [['v', '竖线'], ['h', '横线'], ['diag', '对角线']] : [['v', '竖线'], ['h', '横线']], f.dir);
        if (f.dir !== 'diag') fields += featureBarField(f.dir === 'h' ? '距顶' : '距左', 'pos', fmt(f.pos));
      }
    } else if (f.type === 'slot') {
      fields = featureBarSelect('所在边', 'side', [['left', '左边'], ['right', '右边'], ['top', '顶边'], ['bottom', '底边']], f.side) +
        featureBarSelect('类型', 'kind', [['卡', '卡口'], ['切', '切缝']], f.kind === '切' ? '切' : '卡') +
        featureBarField('沿边位置', 'offset', fmt(f.offset)) + featureBarField('深度', 'depth', fmt(f.depth)) + featureBarField('口宽（0 为细线）', 'mouth', fmt(f.mouth || 0));
    }
    actions += '<button type="button" class="btn small danger" data-delete-feature>删除元素</button>';
    featureBar.hidden = false;
    featureBar.innerHTML = `<div class="feature-bar-title">${esc(global.CardGeometry.featureName(f))}</div>` + fields +
      `<div class="feature-bar-actions">${actions}</div>`;
  }

  function renderInspector() {
    const p = part();
    if (!p) {
      inspector.innerHTML = '<div class="editor-empty">新建或选择一个零件后，在这里精确修改尺寸。</div>';
      return;
    }
    const fs = features(p);
    const sf = selectedFeature(p);
    const bg = effectiveBackground(p);
    const bgIndex = currentBgIndex(p);
    let s = '<div class="editor-inspector-form">';
    s += '<div class="inspector-section"><h3>背景</h3>';
    if (p.qty > 1) {
      s += '<div class="inspector-field"><label>图片应用方式</label><select data-part-field="bgMode">' +
        `<option value="same"${p.bgMode !== 'each' ? ' selected' : ''}>全部相同</option>` +
        `<option value="each"${p.bgMode === 'each' ? ' selected' : ''}>每块不同</option></select></div>`;
      if (p.bgMode === 'each') {
        s += '<div class="inspector-field"><label>选择要编辑的块</label><div class="background-instance-list">' +
          Array.from({ length: p.qty }, (_, i) => `<button type="button" class="background-instance${i === bgIndex ? ' active' : ''}${hasCustomBackground(p, i) ? ' custom' : ''}" data-bg-instance="${i}" title="第 ${i + 1} 块${hasCustomBackground(p, i) ? '，已单独设置' : '，跟随公共背景'}">${i + 1}</button>`).join('') + '</div></div>' +
          `<p class="hint">第 ${bgIndex + 1} 块 · ${hasCustomBackground(p) ? '已单独设置' : '跟随公共背景'}</p>`;
        if (hasCustomBackground(p)) s += '<div class="inspector-actions"><button type="button" class="btn small" data-use-common-bg>跟随公共背景</button></div>';
      }
    }
    s += '<div class="inspector-field"><label>底色</label><div class="background-color-row">' +
      `<input type="color" data-part-field="bgColor" value="${esc(bg.bgColor || '#ffffff')}" title="选择印刷底色">` +
      '<button type="button" class="btn small" data-clear-bg-color>无底色</button></div></div>' +
      '<input type="file" data-bg-file accept="image/png,image/jpeg,image/webp,image/gif" hidden>' +
      '<div class="inspector-actions"><button type="button" class="btn small" data-upload-bg>' + (bg.bgImage ? '更换图片' : '上传图片') + '</button>' +
      (bg.bgImage ? '<button type="button" class="btn small danger" data-clear-bg-image>删除图片</button>' : '') + '</div>';
    if (bg.bgImage) {
      s += '<div class="inspector-field"><label>初始适配</label><select data-part-field="bgFit">' +
        `<option value="cover"${bg.bgFit !== 'contain' ? ' selected' : ''}>铺满，超出裁切</option>` +
        `<option value="contain"${bg.bgFit === 'contain' ? ' selected' : ''}>完整显示，可能留边</option></select></div>`;
      const bgScale = Math.round((bg.bgScale || 1) * 100) / 100;
      s += '<div class="inspector-field"><label>图片缩放</label><div class="background-scale-row">' +
        `<input type="range" data-bg-scale min="${global.CardGeometry.BG_SCALE_MIN}" max="${global.CardGeometry.BG_SCALE_MAX}" step="0.05" value="${bgScale}">` +
        `<span data-bg-scale-value>${Math.round(bgScale * 100)}%</span></div></div>` +
        '<div class="inspector-actions"><button type="button" class="btn small" data-reset-bg>重置缩放和位置</button></div>';
    }
    s += '<p class="hint">选择工具下点击图片，拖动可移动裁剪，拖四角手柄放大缩小（10%–400%）；可复制图片后在画布 Ctrl+V。' + (p.bgMode === 'each' ? ' 未单独设置的块自动沿用公共背景。' : '') + '</p></div>';
    s += '<div class="inspector-section"><h3>内部元素 <span class="muted">' + fs.length + '</span></h3>';
    s += fs.length ? '<div class="feature-list">' + fs.map((f, i) => `<button type="button" class="feature-list-item${sf && sf.id === f.id ? ' active' : ''}" data-feature-id="${f.id}"><span>${i + 1}. ${esc(global.CardGeometry.featureName(f))}</span><span>${esc(featureSummary(f))}</span></button>`).join('') + '</div>' : '<p class="hint">用上方工具添加折痕、曲线、开孔或定位标记。</p>';
    s += '</div>';
    const invalid = fs.some(f => {
      if (f.type === 'ring' || f.type === 'roundHole') return f.x - f.d / 2 < -0.01 || f.y - f.d / 2 < -0.01 || f.x + f.d / 2 > p.wmm + 0.01 || f.y + f.d / 2 > p.hmm + 0.01;
      if (f.type === 'rectHole' || f.type === 'rectLine') return f.x < 0 || f.y < 0 || f.x + f.w > p.wmm || f.y + f.h > p.hmm;
      if (f.type === 'curve') {
        const pts = Array.isArray(f.points) ? f.points : [];
        return global.CardGeometry.sampleCurve(pts, 24, f.bend)
          .some(q => q.x < -0.01 || q.y < -0.01 || q.x > p.wmm + 0.01 || q.y > p.hmm + 0.01);
      }
      if (isTwoPointLine(f)) return f.points.some(pt => pt.x < -0.01 || pt.y < -0.01 || pt.x > p.wmm + 0.01 || pt.y > p.hmm + 0.01);
      return false;
    });
    if (invalid) s += '<p class="editor-warning">有内部元素超出外框，请检查位置和尺寸。</p>';
    inspector.innerHTML = s + '</div>';
  }

  function outerShape(p, attrs) {
    if (p.shape === 'circle') return `<circle cx="${r2(p.wmm / 2)}" cy="${r2(p.hmm / 2)}" r="${r2(p.wmm / 2)}" ${attrs}/>`;
    const rx = p.shape === 'rounded' ? Math.min(p.radius || 0, p.wmm / 2, p.hmm / 2) : 0;
    return `<rect x="0" y="0" width="${r2(p.wmm)}" height="${r2(p.hmm)}" rx="${r2(rx)}" ${attrs}/>`;
  }

  function outerSvg(p) {
    const bg = effectiveBackground(p);
    let s = outerShape(p, `data-select="outer" fill="${esc(bg.bgColor || api.groupTint(p))}" stroke="none"`);
    if (bg.bgImage) {
      const box = global.CardGeometry.backgroundBox(bg);
      s += `<defs><clipPath id="editorBackgroundClip">${outerShape(p, '')}</clipPath></defs>`;
      s += `<image data-select="outer" data-background href="${esc(bg.bgImage)}" x="${r2(box.x)}" y="${r2(box.y)}" width="${r2(box.w)}" height="${r2(box.h)}" clip-path="url(#editorBackgroundClip)"/>`;
    }
    return s;
  }

  function outerOutlineSvg(p, selected) {
    return outerShape(p, `fill="none" stroke="${selected ? '#2f6fed' : '#2b3442'}" stroke-width="${selected ? 0.8 : 0.45}" pointer-events="none"`);
  }

  function featureSvg(f, selected, W, H) {
    const stroke = selected ? '#2f6fed' : '#2b3442';
    const sw = selected ? 0.8 : 0.4;
    const id = `data-select="feature" data-feature="${f.id}"`;
    let s = '';
    if (f.type === 'fold' || f.type === 'line') {
      const dash = f.type === 'fold' ? ' stroke-dasharray="2.2 1.8"' : '';
      const seg = isTwoPointLine(f);
      const coords = seg ? [f.points[0].x, f.points[0].y, f.points[1].x, f.points[1].y]
        : (f.dir === 'h' ? [0, f.pos, W, f.pos] : f.dir === 'diag' ? [0, 0, W, H] : [f.pos, 0, f.pos, H]);
      s += `<line ${id} x1="${r2(coords[0])}" y1="${r2(coords[1])}" x2="${r2(coords[2])}" y2="${r2(coords[3])}" stroke="${stroke}" stroke-width="${sw}"${dash}/>`;
      s += `<line ${id} class="feature-hit" x1="${r2(coords[0])}" y1="${r2(coords[1])}" x2="${r2(coords[2])}" y2="${r2(coords[3])}"/>`;
    } else if (f.type === 'roundHole' || f.type === 'ring') {
      const clip = f.type === 'roundHole' ? ' clip-path="url(#editorPartClip)"' : '';
      if (f.type === 'roundHole') {
        s += `<circle ${id} cx="${r2(f.x)}" cy="${r2(f.y)}" r="${r2(f.d / 2)}" fill="#fff" stroke="${stroke}" stroke-width="${sw}"${clip}/>`;
      } else {
        s += `<circle ${id} cx="${r2(f.x)}" cy="${r2(f.y)}" r="${r2(f.d / 2)}" fill="none" stroke="${stroke}" stroke-width="${sw}"/>`;
        s += `<circle ${id} class="feature-hit" cx="${r2(f.x)}" cy="${r2(f.y)}" r="${r2(f.d / 2)}"/>`;
      }
    } else if (f.type === 'rectHole' || f.type === 'rectLine') {
      if (f.type === 'rectHole') {
        s += `<rect ${id} x="${r2(f.x)}" y="${r2(f.y)}" width="${r2(f.w)}" height="${r2(f.h)}" fill="#fff" stroke="${stroke}" stroke-width="${sw}" clip-path="url(#editorPartClip)"/>`;
      } else {
        s += `<rect ${id} x="${r2(f.x)}" y="${r2(f.y)}" width="${r2(f.w)}" height="${r2(f.h)}" fill="none" stroke="${stroke}" stroke-width="${sw}"/>`;
        s += `<rect ${id} class="feature-hit" x="${r2(f.x)}" y="${r2(f.y)}" width="${r2(f.w)}" height="${r2(f.h)}"/>`;
      }
    } else if (f.type === 'curve') {
      if (Array.isArray(f.points) && f.points.length >= 2) {
        const d = global.CardGeometry.curvePathD(f.points, f.bend);
        s += `<path ${id} d="${d}" fill="none" stroke="${stroke}" stroke-width="${sw}" stroke-linecap="round" stroke-linejoin="round"/>`;
        s += `<path ${id} class="feature-hit" d="${d}"/>`;
      }
    } else if (f.type === 'point') {
      s += `<path ${id} d="M ${r2(f.x - 1)} ${r2(f.y)} H ${r2(f.x + 1)} M ${r2(f.x)} ${r2(f.y - 1)} V ${r2(f.y + 1)}" fill="none" stroke="${stroke}" stroke-width="${sw}" stroke-linecap="round"/>`;
      s += `<circle ${id} class="feature-hit" cx="${r2(f.x)}" cy="${r2(f.y)}" r="2"/>`;
    } else if (f.type === 'slot') {
      const lines = global.CardGeometry.slotSegments(f, W, H);
      for (const ln of lines) {
        s += `<line ${id} x1="${r2(ln.x1)}" y1="${r2(ln.y1)}" x2="${r2(ln.x2)}" y2="${r2(ln.y2)}" stroke="${stroke}" stroke-width="${sw}"/>`;
        s += `<line ${id} class="feature-hit" x1="${r2(ln.x1)}" y1="${r2(ln.y1)}" x2="${r2(ln.x2)}" y2="${r2(ln.y2)}"/>`;
      }
    }
    if (selected && (f.type === 'roundHole' || f.type === 'ring' || f.type === 'point')) {
      s += `<path d="M ${r2(f.x - 1.6)} ${r2(f.y)} H ${r2(f.x + 1.6)} M ${r2(f.x)} ${r2(f.y - 1.6)} V ${r2(f.y + 1.6)}" stroke="#2f6fed" stroke-width="0.35" pointer-events="none"/>`;
      if (f.type !== 'point') s += `<rect class="edit-handle" data-handle="feature-circle-e" x="${r2(f.x + f.d / 2 - 1.3)}" y="${r2(f.y - 1.3)}" width="2.6" height="2.6"/>`;
    }
    if (selected && (f.type === 'rectHole' || f.type === 'rectLine')) {
      s += `<rect class="edit-handle" data-handle="rect-se" x="${r2(f.x + f.w - 1.2)}" y="${r2(f.y + f.h - 1.2)}" width="2.4" height="2.4"/>`;
    }
    if (selected && isTwoPointLine(f)) {
      for (const [key, pt] of [['line-start', f.points[0]], ['line-end', f.points[1]]]) {
        s += `<rect class="edit-handle" data-handle="${key}" x="${r2(pt.x - 1.3)}" y="${r2(pt.y - 1.3)}" width="2.6" height="2.6"/>`;
      }
    }
    if (selected && f.type === 'curve' && Array.isArray(f.points) && f.points.length === 2) {
      const info = global.CardGeometry.curveInfo(f.points, f.bend);
      s += `<rect class="edit-handle" data-handle="curve-start" x="${r2(f.points[0].x - 1.3)}" y="${r2(f.points[0].y - 1.3)}" width="2.6" height="2.6"/>` +
        `<rect class="edit-handle" data-handle="curve-end" x="${r2(f.points[1].x - 1.3)}" y="${r2(f.points[1].y - 1.3)}" width="2.6" height="2.6"/>`;
      if (info) s += `<rect class="edit-handle curve-bend-handle" data-handle="curve-bend" x="${r2(info.midX - 1.4)}" y="${r2(info.midY - 1.4)}" width="2.8" height="2.8"/>`;
    }
    return s;
  }

  function outerHandles(p) {
    if (selectedFeatureId) return '';
    if (bgSelected && effectiveBackground(p).bgImage) return '';
    let s = '';
    if (p.shape === 'circle') {
      s += `<rect class="edit-handle" data-handle="circle-e" x="${r2(p.wmm - 1.3)}" y="${r2(p.hmm / 2 - 1.3)}" width="2.6" height="2.6"/>`;
    } else {
      const handles = [['e', p.wmm, p.hmm / 2], ['s', p.wmm / 2, p.hmm], ['se', p.wmm, p.hmm]];
      for (const [key, x, y] of handles) s += `<rect class="edit-handle" data-handle="${key}" x="${r2(x - 1.3)}" y="${r2(y - 1.3)}" width="2.6" height="2.6"/>`;
    }
    return s;
  }

  /** 背景被选中时，四角手柄贴在图片完整边界上；图片超出零件时贴在零件外框四角。 */
  function backgroundFramePoints(p, box) {
    const W = Number(p.wmm) || 0, H = Number(p.hmm) || 0, eps = 0.05;
    const fitInside = box.x >= -eps && box.y >= -eps && box.x + box.w <= W + eps && box.y + box.h <= H + eps;
    const boxPts = [[box.x, box.y], [box.x + box.w, box.y], [box.x, box.y + box.h], [box.x + box.w, box.y + box.h]];
    if (fitInside) {
      if (p.shape !== 'circle') return boxPts;
      const cx = W / 2, cy = H / 2, r = W / 2;
      if (boxPts.every(([x, y]) => Math.hypot(x - cx, y - cy) <= r + eps)) return boxPts;
    }
    if (p.shape !== 'circle') return [[0, 0], [W, 0], [0, H], [W, H]];
    const cx = W / 2, cy = H / 2, d = (W / 2) * Math.SQRT1_2;
    return [[cx - d, cy - d], [cx + d, cy - d], [cx - d, cy + d], [cx + d, cy + d]];
  }

  function backgroundOverlaySvg(p) {
    if (!bgSelected || selectedFeatureId || tool !== 'select') return '';
    const bg = effectiveBackground(p);
    if (!bg.bgImage) return '';
    const box = global.CardGeometry.backgroundBox(bg);
    let s = `<rect x="${r2(box.x)}" y="${r2(box.y)}" width="${r2(box.w)}" height="${r2(box.h)}" fill="none" stroke="#2f6fed" stroke-width="0.32" stroke-dasharray="2 1.6" pointer-events="none"/>`;
    const pts = backgroundFramePoints(p, box);
    ['nw', 'ne', 'sw', 'se'].forEach((key, i) => {
      const x = pts[i][0], y = pts[i][1];
      s += `<rect class="edit-handle bg-handle" data-bg-handle="${key}" x="${r2(x - 1.6)}" y="${r2(y - 1.6)}" width="3.2" height="3.2"/>`;
    });
    return s;
  }

  function viewBox(p) {
    const w = (p ? Math.max(p.wmm, 20) : 160) + 54;
    const h = (p ? Math.max(p.hmm, 20) : 100) + 68;
    const cx = p ? p.wmm / 2 : 80, cy = p ? p.hmm / 2 : 50;
    return { x: cx - w / 2, y: cy - h / 2, w, h };
  }

  function renderCanvas() {
    const p = part();
    const vb = viewBox(p);
    svg.setAttribute('viewBox', `${r2(vb.x)} ${r2(vb.y)} ${r2(vb.w)} ${r2(vb.h)}`);
    if (!p) {
      svg.innerHTML = `<rect x="${vb.x}" y="${vb.y}" width="${vb.w}" height="${vb.h}" fill="#fff"/><text x="${vb.x + vb.w / 2}" y="${vb.y + vb.h / 2}" text-anchor="middle" fill="#7a8694" font-size="4">从左侧新建零件，或导入尺寸清单</text>`;
      return;
    }
    const W = p.wmm || 0, H = p.hmm || 0;
    let s = `<defs><pattern id="editorGrid" width="10" height="10" patternUnits="userSpaceOnUse"><path d="M 10 0 H 0 V 10" fill="none" stroke="#e4e9ef" stroke-width="0.18"/></pattern><clipPath id="editorPartClip">${outerShape(p, '')}</clipPath></defs>`;
    s += `<rect x="${vb.x}" y="${vb.y}" width="${vb.w}" height="${vb.h}" fill="#fff"/><rect x="${vb.x}" y="${vb.y}" width="${vb.w}" height="${vb.h}" fill="url(#editorGrid)"/>`;
    s += outerSvg(p);
    for (const f of features(p)) s += featureSvg(f, f.id === selectedFeatureId, W, H);
    s += outerOutlineSvg(p, !selectedFeatureId);
    s += outerHandles(p);
    s += backgroundOverlaySvg(p);
    if (pending && pending.partId === p.id) {
      const a = pending.start, b = pending.hover || a;
      s += `<line x1="${r2(a.x)}" y1="${r2(a.y)}" x2="${r2(b.x)}" y2="${r2(b.y)}" fill="none" stroke="#2f6fed" stroke-width="0.35" stroke-dasharray="1.8 1.4" pointer-events="none"/>` +
        `<circle cx="${r2(a.x)}" cy="${r2(a.y)}" r="1.4" fill="#fff" stroke="#2f6fed" stroke-width="0.45" pointer-events="none"/>`;
    }
    s += `<path d="M 0 ${H + 10} H ${W} M 0 ${H + 7} V ${H + 13} M ${W} ${H + 7} V ${H + 13}" fill="none" stroke="#6b7684" stroke-width="0.25"/>`;
    s += `<text x="${W / 2}" y="${H + 18}" text-anchor="middle" fill="#5f6b78" font-size="3.4">${esc(dimText(p))} ${esc(unit())}</text>`;
    s += `<text x="${vb.x + 3}" y="${vb.y + vb.h - 4}" fill="#8a95a1" font-size="2.8">左上角为 0,0 · 所有数值按 mm 保存</text>`;
    svg.innerHTML = s;
  }

  function refresh() {
    if (!api) return;
    if (drag) return;
    const p = part();
    if (pending && (!p || pending.partId !== p.id)) pending = null;
    if (p && bgPartId !== p.id) { bgPartId = p.id; selectedBgIndex = 0; bgSelected = false; }
    if (p) selectedBgIndex = currentBgIndex(p);
    if (p && bgSelected && !effectiveBackground(p).bgImage) bgSelected = false;
    if (p && selectedFeatureId && !selectedFeature(p)) selectedFeatureId = null;
    renderPartList();
    renderCanvas();
    renderInspector();
    renderFeatureBar(p);
  }

  function pointFromEvent(e) {
    const pt = svg.createSVGPoint();
    pt.x = e.clientX; pt.y = e.clientY;
    const local = pt.matrixTransform(svg.getScreenCTM().inverse());
    return { x: local.x, y: local.y };
  }
  function snap(v, max, alt) {
    if (alt || !$('#snapInput').checked) return r2(v);
    let out = Math.round(v);
    if (max > 0 && Math.abs(v - max / 2) < 1.6) out = r2(max / 2);
    return out;
  }
  function clampPoint(pt, p, alt) {
    return { x: clamp(snap(pt.x, p.wmm, alt), 0, p.wmm), y: clamp(snap(pt.y, p.hmm, alt), 0, p.hmm) };
  }
  function nearestSide(pt, p) {
    const values = [
      { side: 'left', dist: Math.abs(pt.x), offset: pt.y },
      { side: 'right', dist: Math.abs(p.wmm - pt.x), offset: pt.y },
      { side: 'top', dist: Math.abs(pt.y), offset: pt.x },
      { side: 'bottom', dist: Math.abs(p.hmm - pt.y), offset: pt.x },
    ];
    values.sort((a, b) => a.dist - b.dist);
    return values[0];
  }

  function createAt(pt, e) {
    const p = part();
    if (!p) { setStatus('先从左侧新建一个零件。'); return null; }
    const q = clampPoint(pt, p, e.altKey);
    let f = null;
    let startPt = pt;
    if (tool === 'point') f = global.CardGeometry.makeFeature('point', { x: q.x, y: q.y });
    else if (tool === 'roundHole') {
      const d0 = Math.min(20, p.wmm, p.hmm);
      const r0 = d0 / 2;
      const cx = clamp(q.x, r0, Math.max(r0, p.wmm - r0));
      const cy = clamp(q.y, r0, Math.max(r0, p.hmm - r0));
      f = global.CardGeometry.makeFeature(toolHollow.circle ? 'roundHole' : 'ring', { x: r2(cx), y: r2(cy), d: r2(d0) });
      startPt = { x: f.x, y: f.y };
    } else if (tool === 'rectHole') f = global.CardGeometry.makeFeature(toolHollow.rect ? 'rectHole' : 'rectLine', { x: q.x, y: q.y, w: 0, h: 0 });
    else if (tool === 'fold' || tool === 'line') f = global.CardGeometry.makeFeature(tool, { dir: 'v', pos: q.x });
    else if (tool === 'curve') f = global.CardGeometry.makeFeature('curve', { points: [{ x: r2(q.x), y: r2(q.y) }] });
    else if (tool === 'slot') {
      const side = nearestSide(q, p);
      const vertical = side.side === 'left' || side.side === 'right';
      f = global.CardGeometry.makeFeature('slot', { side: side.side, offset: side.offset, depth: Math.min(30, (vertical ? p.wmm : p.hmm) / 3), mouth: slotKindChoice === '切' ? 0 : 10, kind: slotKindChoice });
    }
    if (!f) return null;
    const before = api.beginChange();
    features(p).push(f);
    selectedFeatureId = f.id;
    return { kind: 'create', feature: f, start: startPt, rawStart: pt, snapshot: before };
  }

  function handleTwoPointClick(p, pt, e) {
    const q = clampPoint(pt, p, e.altKey);
    if (!pending || pending.partId !== p.id || pending.tool !== tool) {
      pending = { partId: p.id, tool, start: { x: r2(q.x), y: r2(q.y) }, hover: { x: r2(q.x), y: r2(q.y) } };
      selectedFeatureId = null;
      bgSelected = false;
      setStatus(toolStatusText());
      renderCanvas(); renderInspector(); renderFeatureBar(p);
      return;
    }
    const start = pending.start;
    if (Math.hypot(q.x - start.x, q.y - start.y) < 1) {
      setStatus('第二个点离第一个点太近，请再点远一点（Esc 取消）。');
      return;
    }
    const before = api.beginChange();
    const values = { points: [{ x: r2(start.x), y: r2(start.y) }, { x: r2(q.x), y: r2(q.y) }] };
    if (tool === 'curve') values.bend = 0;
    const f = global.CardGeometry.makeFeature(tool, values);
    features(p).push(f);
    selectedFeatureId = f.id;
    bgSelected = false;
    pending = null;
    tool = 'select';
    updateToolUi();
    api.endChange(before);
    setStatus(toolStatusText());
    refresh();
  }

  function startDrag(e) {
    const p = part();
    if (!p || e.button !== 0) return;
    const pt = pointFromEvent(e);
    if (tool === 'curve' || tool === 'fold' || tool === 'line') {
      handleTwoPointClick(p, pt, e);
      e.preventDefault();
      return;
    }
    if (tool !== 'select') {
      selectedFeatureId = null;
      bgSelected = false;
      drag = createAt(pt, e);
    } else {
      const handle = e.target.closest('[data-handle]');
      const bgHandle = e.target.closest('[data-bg-handle]');
      const featureNode = e.target.closest('[data-feature]');
      const background = e.target.closest('[data-background]');
      const outer = e.target.closest('[data-select="outer"]');
      const bg = effectiveBackground(p);
      if (bgHandle && bg.bgImage) {
        selectedFeatureId = null;
        bgSelected = true;
        drag = {
          kind: 'bg-handle', handle: bgHandle.dataset.bgHandle, start: pt,
          startScale: global.CardGeometry.clampBgScale(bg.bgScale),
          startBg: { x: Number(bg.bgX) || 0, y: Number(bg.bgY) || 0 },
          snapshot: api.beginChange(),
        };
      } else if (background && bg.bgImage) {
        selectedFeatureId = null;
        bgSelected = true;
        drag = { kind: 'background', start: pt, original: { x: bg.bgX || 0, y: bg.bgY || 0 }, snapshot: api.beginChange() };
      } else {
        bgSelected = false;
        if (!handle) selectedFeatureId = featureNode ? featureNode.dataset.feature : null;
        if (handle) {
          drag = { kind: 'handle', handle: handle.dataset.handle, feature: selectedFeature(p), start: pt, snapshot: api.beginChange() };
        } else if (featureNode) {
          const f = selectedFeature(p);
          drag = { kind: 'feature', feature: f, start: pt, original: global.CardGeometry.clone(f), snapshot: api.beginChange() };
        } else if (outer) {
          drag = { kind: 'select', snapshot: null };
        }
      }
    }
    if (!drag) { renderCanvas(); renderInspector(); renderFeatureBar(part()); return; }
    svg.setPointerCapture(e.pointerId);
    renderCanvas(); renderInspector(); renderFeatureBar(part());
    e.preventDefault();
  }

  function moveDrag(e) {
    const p = part();
    if (!p) return;
    const pt = pointFromEvent(e);
    if (!drag) {
      if (pending && pending.partId === p.id) {
        pending.hover = clampPoint(pt, p, e.altKey);
        renderCanvas();
      }
      return;
    }
    const f = drag.feature;
    if (drag.kind === 'create') {
      if (!f) return;
      if (f.type === 'roundHole' || f.type === 'ring') {
        const dist = Math.hypot(pt.x - drag.start.x, pt.y - drag.start.y);
        const maxD = Math.max(1, 2 * Math.min(f.x, p.wmm - f.x, f.y, p.hmm - f.y));
        if (dist > 1) f.d = r2(clamp(snap(dist * 2, maxD, e.altKey), 1, maxD));
      } else if (f.type === 'rectHole' || f.type === 'rectLine') {
        f.x = r2(clamp(Math.min(drag.start.x, pt.x), 0, p.wmm));
        f.y = r2(clamp(Math.min(drag.start.y, pt.y), 0, p.hmm));
        f.w = r2(clamp(Math.abs(pt.x - drag.start.x), 0, p.wmm - f.x));
        f.h = r2(clamp(Math.abs(pt.y - drag.start.y), 0, p.hmm - f.y));
      } else if (f.type === 'fold' || f.type === 'line') {
        const dx = Math.abs(pt.x - drag.start.x), dy = Math.abs(pt.y - drag.start.y);
        if (Math.max(dx, dy) > 2) f.dir = dx > dy ? 'h' : 'v';
        f.pos = f.dir === 'h' ? clampPoint(pt, p, e.altKey).y : clampPoint(pt, p, e.altKey).x;
      } else if (f.type === 'curve') {
        const last = f.points[f.points.length - 1];
        const x = r2(clamp(pt.x, 0, p.wmm)), y = r2(clamp(pt.y, 0, p.hmm));
        if (last && f.points.length < 400 && Math.hypot(x - last.x, y - last.y) >= 0.8) f.points.push({ x, y });
      } else if (f.type === 'slot') {
        const vertical = f.side === 'left' || f.side === 'right';
        if (vertical) {
          f.offset = r2(clamp(snap(pt.y, p.hmm, e.altKey), 0, p.hmm));
          const d = f.side === 'left' ? pt.x : p.wmm - pt.x;
          if (d > 1) f.depth = r2(clamp(snap(d, p.wmm, e.altKey), 1, p.wmm));
        } else {
          f.offset = r2(clamp(snap(pt.x, p.wmm, e.altKey), 0, p.wmm));
          const d = f.side === 'top' ? pt.y : p.hmm - pt.y;
          if (d > 1) f.depth = r2(clamp(snap(d, p.hmm, e.altKey), 1, p.hmm));
        }
      }
    } else if (drag.kind === 'background') {
      const bg = backgroundTarget(p, true);
      bg.bgX = drag.original.x + pt.x - drag.start.x;
      bg.bgY = drag.original.y + pt.y - drag.start.y;
      clampBackgroundTarget(p, bg);
    } else if (drag.kind === 'bg-handle') {
      const bg = backgroundTarget(p, true);
      const cx = (Number(p.wmm) || 0) / 2, cy = (Number(p.hmm) || 0) / 2;
      const startDist = Math.hypot(drag.start.x - cx, drag.start.y - cy);
      const dist = Math.hypot(pt.x - cx, pt.y - cy);
      if (startDist > 0.01) {
        const raw = drag.startScale * (dist / startDist);
        const scale = Math.round(clamp(raw, global.CardGeometry.BG_SCALE_MIN, global.CardGeometry.BG_SCALE_MAX) * 100) / 100;
        const factor = scale / (drag.startScale || 1);
        bg.bgScale = scale;
        bg.bgX = drag.startBg.x * factor;
        bg.bgY = drag.startBg.y * factor;
        clampBackgroundTarget(p, bg);
        const range = inspector.querySelector('[data-bg-scale]');
        if (range) range.value = String(bg.bgScale);
        const valueEl = inspector.querySelector('[data-bg-scale-value]');
        if (valueEl) valueEl.textContent = Math.round(bg.bgScale * 100) + '%';
      }
    } else if (drag.kind === 'feature' && f) {
      const dx = pt.x - drag.start.x, dy = pt.y - drag.start.y, o = drag.original;
      if (f.type === 'roundHole' || f.type === 'ring') {
        f.x = snap(o.x + dx, p.wmm, e.altKey);
        f.y = snap(o.y + dy, p.hmm, e.altKey);
        clampCircleInside(f, p);
      } else if (f.type === 'point') {
        f.x = clamp(snap(o.x + dx, p.wmm, e.altKey), 0, p.wmm);
        f.y = clamp(snap(o.y + dy, p.hmm, e.altKey), 0, p.hmm);
      } else if (f.type === 'rectHole' || f.type === 'rectLine') {
        f.x = r2(clamp(snap(o.x + dx, p.wmm, e.altKey), 0, Math.max(0, p.wmm - f.w)));
        f.y = r2(clamp(snap(o.y + dy, p.hmm, e.altKey), 0, Math.max(0, p.hmm - f.h)));
      } else if (f.type === 'fold' || f.type === 'line') {
        if (isTwoPointLine(o)) {
          const box = curveBox(o.points, 0);
          let ndx = snap(dx, 0, e.altKey), ndy = snap(dy, 0, e.altKey);
          if (p.wmm - box.x2 >= -box.x1) ndx = clamp(ndx, -box.x1, p.wmm - box.x2);
          if (p.hmm - box.y2 >= -box.y1) ndy = clamp(ndy, -box.y1, p.hmm - box.y2);
          f.points = o.points.map(pt => ({ x: r2(pt.x + ndx), y: r2(pt.y + ndy) }));
        } else if (f.dir !== 'diag') f.pos = f.dir === 'h' ? clamp(snap(o.pos + dy, p.hmm, e.altKey), 0, p.hmm) : clamp(snap(o.pos + dx, p.wmm, e.altKey), 0, p.wmm);
      } else if (f.type === 'curve') {
        const box = curveBox(o.points, o.bend);
        let ndx = snap(dx, 0, e.altKey), ndy = snap(dy, 0, e.altKey);
        if (p.wmm - box.x2 >= -box.x1) ndx = clamp(ndx, -box.x1, p.wmm - box.x2);
        if (p.hmm - box.y2 >= -box.y1) ndy = clamp(ndy, -box.y1, p.hmm - box.y2);
        f.points = (Array.isArray(o.points) ? o.points : []).map(pt => ({ x: r2(pt.x + ndx), y: r2(pt.y + ndy) }));
      } else if (f.type === 'slot') {
        const vertical = f.side === 'left' || f.side === 'right';
        f.offset = r2(clamp(snap(o.offset + (vertical ? dy : dx), vertical ? p.hmm : p.wmm, e.altKey), 0, vertical ? p.hmm : p.wmm));
      }
    } else if (drag.kind === 'handle') {
      if ((drag.handle === 'curve-start' || drag.handle === 'curve-end') && f && Array.isArray(f.points) && f.points.length === 2) {
        const idx = drag.handle === 'curve-start' ? 0 : 1;
        const other = f.points[1 - idx];
        const q = clampPoint(pt, p, e.altKey);
        if (Math.hypot(q.x - other.x, q.y - other.y) >= 0.5) {
          f.points[idx] = { x: q.x, y: q.y };
          f.bend = clampCurveBend(f.points, f.bend, p);
        }
      } else if (drag.handle === 'curve-bend' && f && Array.isArray(f.points) && f.points.length === 2) {
        const info = global.CardGeometry.curveInfo(f.points, 0);
        if (info) {
          const sx = snap(pt.x, p.wmm, e.altKey), sy = snap(pt.y, p.hmm, e.altKey);
          const cand = (sx - info.mx) * info.nx + (sy - info.my) * info.ny;
          f.bend = clampCurveBend(f.points, cand, p);
        }
      } else if ((drag.handle === 'line-start' || drag.handle === 'line-end') && f && Array.isArray(f.points) && f.points.length >= 2) {
        const idx = drag.handle === 'line-start' ? 0 : 1;
        const other = f.points[1 - idx];
        const q = clampPoint(pt, p, e.altKey);
        if (Math.hypot(q.x - other.x, q.y - other.y) >= 0.5) f.points[idx] = { x: q.x, y: q.y };
      } else if (drag.handle === 'feature-circle-e' && f) {
        const maxD = Math.max(1, 2 * Math.min(f.x, p.wmm - f.x, f.y, p.hmm - f.y));
        f.d = r2(clamp(snap(Math.max(0, pt.x - f.x) * 2, maxD, e.altKey), 1, maxD));
      } else if (drag.handle === 'circle-e') {
        p.wmm = p.hmm = r2(clamp(snap(pt.x, 0, e.altKey), 1, 500));
      } else if (drag.handle === 'rect-se' && f) {
        f.w = r2(clamp(snap(pt.x - f.x, 0, e.altKey), 1, p.wmm - f.x));
        f.h = r2(clamp(snap(pt.y - f.y, 0, e.altKey), 1, p.hmm - f.y));
      } else {
        if (drag.handle === 'e' || drag.handle === 'se') p.wmm = r2(clamp(snap(pt.x, 0, e.altKey), 1, 500));
        if (drag.handle === 's' || drag.handle === 'se') p.hmm = r2(clamp(snap(pt.y, 0, e.altKey), 1, 500));
      }
    }
    if (drag.kind === 'bg-handle') {
      const bg = effectiveBackground(p);
      setStatus('背景缩放 ' + Math.round((Number(bg.bgScale) || 1) * 100) + '%');
    } else {
      setStatus('位置 ' + fmt(pt.x) + ', ' + fmt(pt.y) + ' ' + unit());
    }
    renderCanvas();
    renderFeatureBar(p);
    api.transientChange();
    e.preventDefault();
  }

  function endDrag(e) {
    if (!drag) return;
    const current = drag;
    drag = null;
    if (svg.hasPointerCapture(e.pointerId)) svg.releasePointerCapture(e.pointerId);
    const p = part();
    if (current.kind === 'create' && current.feature && (current.feature.type === 'rectHole' || current.feature.type === 'rectLine') && (current.feature.w < 2 || current.feature.h < 2)) {
      current.feature.w = Math.min(20, p.wmm);
      current.feature.h = Math.min(20, p.hmm);
      current.feature.x = r2(clamp(current.start.x - current.feature.w / 2, 0, p.wmm - current.feature.w));
      current.feature.y = r2(clamp(current.start.y - current.feature.h / 2, 0, p.hmm - current.feature.h));
    }
    if (current.kind === 'create' && current.feature && current.feature.type === 'curve') {
      const curveId = current.feature.id;
      if (p && e.type !== 'pointercancel') {
        const pt = pointFromEvent(e);
        const last = current.feature.points[current.feature.points.length - 1];
        const x = r2(clamp(pt.x, 0, p.wmm)), y = r2(clamp(pt.y, 0, p.hmm));
        if (last && current.feature.points.length < 400 && Math.hypot(x - last.x, y - last.y) >= 0.3) current.feature.points.push({ x, y });
      }
      if (!current.feature.points || current.feature.points.length < 2) {
        if (p) {
          const list = features(p);
          const idx = list.findIndex(f => f.id === curveId);
          if (idx >= 0) list.splice(idx, 1);
        }
        selectedFeatureId = null;
        if (current.snapshot) api.endChange(current.snapshot, '新建内部元素');
        refresh();
        return;
      }
    }
    const wasCreate = current.kind === 'create';
    if (wasCreate) { tool = 'select'; updateToolUi(); }
    if (current.snapshot) api.endChange(current.snapshot, wasCreate ? '新建内部元素' : '调整图形');
    if (wasCreate || current.kind === 'background' || current.kind === 'bg-handle') setStatus(toolStatusText());
    refresh();
  }

  function applyPartDimension(target, key, raw) {
    const value = toMm(Number(raw) || 0);
    if (key === 'w') {
      target.wmm = Math.max(1, value);
      if (target.shape === 'circle') target.hmm = target.wmm;
    } else if (key === 'r') {
      target.wmm = target.hmm = Math.max(1, value * 2);
    } else if (key === 'h') target.hmm = Math.max(1, value);
    else if (key === 'radius') target.radius = Math.max(0, value);
  }

  function updatePartField(input) {
    const p = part();
    if (!p) return;
    const key = input.dataset.partField;
    api.updatePart(p.id, target => {
      if (key === 'w' || key === 'r' || key === 'h' || key === 'radius') applyPartDimension(target, key, input.value);
      else if (key === 'bgMode') { target.bgMode = input.value === 'each' ? 'each' : 'same'; selectedBgIndex = 0; }
      else if (key === 'bgColor') backgroundTarget(target, true).bgColor = input.value;
      else if (key === 'bgFit') {
        const bg = backgroundTarget(target, true);
        bg.bgFit = input.value === 'contain' ? 'contain' : 'cover';
        bg.bgScale = 1;
        bg.bgX = bg.bgY = 0;
      }
    }, '修改零件属性');
  }

  function updateFeatureField(input) {
    const p = part(), f = selectedFeature(p);
    if (!p || !f) return;
    const key = input.dataset.featureField;
    api.updatePart(p.id, () => {
      const target = features(p).find(x => x.id === f.id);
      if (!target) return;
      if (key === 'bend') {
        if (Array.isArray(target.points) && target.points.length === 2) {
          target.bend = clampCurveBend(target.points, toMm(Number(input.value) || 0), p);
        }
        return;
      }
      if (/^[xy][12]$/.test(key) && Array.isArray(target.points) && target.points.length >= 2) {
        const idx = key[1] === '1' ? 0 : 1;
        const axis = key[0];
        const max = axis === 'x' ? (Number(p.wmm) || 0) : (Number(p.hmm) || 0);
        target.points[idx][axis] = r2(clamp(toMm(Number(input.value) || 0), 0, max));
        if (target.type === 'curve') target.bend = clampCurveBend(target.points, target.bend, p);
        return;
      }
      if (key === 'dir' || key === 'side' || key === 'kind') target[key] = input.value;
      else if (key === 'hollow') {
        const on = !!input.checked;
        if (target.type === 'roundHole' || target.type === 'ring') target.type = on ? 'roundHole' : 'ring';
        else if (target.type === 'rectHole' || target.type === 'rectLine') target.type = on ? 'rectHole' : 'rectLine';
      }
      else if (key === 'r') target.d = Math.max(0.1, toMm(Number(input.value) || 0) * 2);
      else target[key] = Math.max(0, toMm(Number(input.value) || 0));
      if (target.type === 'roundHole' || target.type === 'ring') {
        if (key === 'd' || key === 'r') {
          const W = Number(p.wmm) || 0, H = Number(p.hmm) || 0;
          const cx = Number(target.x) || 0, cy = Number(target.y) || 0;
          const fit = 2 * Math.min(cx, W - cx, cy, H - cy);
          if (fit >= 0.1) target.d = r2(clamp(target.d, 0.1, Math.min(W, H, fit)));
          else clampCircleInside(target, p);
        } else {
          clampCircleInside(target, p);
        }
      } else if (target.type === 'rectHole' || target.type === 'rectLine') {
        clampRectInside(target, p);
      }
    }, '修改内部元素');
  }

  async function backgroundFileData(file) {
    if (!file || !/^image\/(?:png|jpe?g|webp|gif|bmp|avif)$/i.test(file.type || '')) {
      throw new Error('请选择 PNG、JPG、WebP 等图片');
    }
    const url = URL.createObjectURL(file);
    try {
      const img = await new Promise((resolve, reject) => {
        const image = new Image();
        image.onload = () => resolve(image);
        image.onerror = () => reject(new Error('图片读取失败'));
        image.src = url;
      });
      const sw = img.naturalWidth || img.width, sh = img.naturalHeight || img.height;
      if (!sw || !sh) throw new Error('图片内容为空');
      const scale = Math.min(1, 2400 / Math.max(sw, sh));
      const canvas = document.createElement('canvas');
      canvas.width = Math.max(1, Math.round(sw * scale));
      canvas.height = Math.max(1, Math.round(sh * scale));
      const ctx = canvas.getContext('2d');
      ctx.drawImage(img, 0, 0, canvas.width, canvas.height);
      return { data: canvas.toDataURL('image/webp', 0.92), width: canvas.width, height: canvas.height };
    } finally {
      URL.revokeObjectURL(url);
    }
  }

  async function useBackgroundFile(file) {
    const p = part();
    if (!p || !file) return;
    const id = p.id;
    const each = p.bgMode === 'each';
    const index = currentBgIndex(p);
    setStatus('正在处理背景图片…');
    try {
      const image = await backgroundFileData(file);
      selectedFeatureId = null;
      bgSelected = true;
      tool = 'select';
      updateToolUi();
      api.updatePart(id, target => {
        const bg = each && target.bgMode === 'each' ? backgroundTarget(target, true, index) : target;
        bg.bgImage = image.data;
        bg.bgImageW = image.width;
        bg.bgImageH = image.height;
        bg.bgScale = 1;
        bg.bgX = bg.bgY = 0;
      }, '设置背景图片');
      setStatus('背景图片已加入；拖动图片调整裁剪，拖四角手柄放大缩小。');
    } catch (err) {
      setStatus(err && err.message ? err.message : '背景图片读取失败');
    }
  }

  function deleteSelectedFeature() {
    const p = part(), id = selectedFeatureId;
    if (!p || !id) return;
    api.updatePart(p.id, target => { target.features = features(target).filter(f => f.id !== id); }, '删除内部元素');
    selectedFeatureId = null; refresh();
  }

  function centerSelectedFeature() {
    const p = part(), id = selectedFeatureId;
    if (!p || !id) return;
    api.updatePart(p.id, target => {
      const f = features(target).find(x => x.id === id);
      if (!f) return;
      if (f.type === 'rectHole' || f.type === 'rectLine') { f.x = r2((target.wmm - f.w) / 2); f.y = r2((target.hmm - f.h) / 2); }
      else if (f.type === 'roundHole' || f.type === 'ring' || f.type === 'point') { f.x = r2(target.wmm / 2); f.y = r2(target.hmm / 2); }
    }, '居中内部元素');
  }

  function toolStatusText() {
    if (tool === 'select') {
      const p = part();
      if (p && effectiveBackground(p).bgImage) {
        return bgSelected
          ? '背景图片：拖动移动裁剪；拖四角手柄放大缩小（10%–400%）；Esc 取消选中'
          : '选择工具：点击内部元素；点击或拖动背景图片调整裁剪';
      }
      return '选择工具：点击外框或内部元素';
    }
    if (tool === 'roundHole') return (toolHollow.circle ? '圆形（镂空）' : '圆形（不镂空）') + '：从圆心向外拖动（不超出零件范围）';
    if (tool === 'rectHole') return (toolHollow.rect ? '矩形（镂空）' : '矩形（不镂空）') + '：拖出矩形；单击创建 20 mm ' + (toolHollow.rect ? '方孔' : '方框') + '（不超出零件范围）';
    if (tool === 'fold') return pending ? '折痕（虚线）：已点第一个端点，再点第二个端点完成（Esc 取消）' : '折痕（虚线）：先后点两个端点';
    if (tool === 'line') return pending ? '定位线（实线）：已点第一个端点，再点第二个端点完成（Esc 取消）' : '定位线（实线）：先后点两个端点';
    if (tool === 'curve') return pending ? '曲线：已点第一个点，再点第二个点完成（Esc 取消）' : '曲线：先后点两个端点，完成后拖动中点或输入数值改曲度';
    if (tool === 'point') return '定位点：在零件内单击';
    if (tool === 'slot') return slotKindChoice === '切' ? '切缝：从某条边向内拖动（细线）' : '卡口：从某条边向内拖动';
    return '';
  }

  function updateToolUi() {
    const family = TOOL_FAMILY[tool] || null;
    document.querySelectorAll('[data-tool]').forEach(btn => {
      const btnFamily = btn.dataset.toolGroup;
      btn.classList.toggle('active', btnFamily ? btnFamily === family : btn.dataset.tool === tool);
    });
    document.querySelectorAll('.editor-tool-group').forEach(group => group.classList.toggle('active', group.dataset.toolFamily === family));
    document.querySelectorAll('[data-tool-choice]').forEach(btn => {
      btn.classList.toggle('active', btn.dataset.family === 'slot' ? btn.dataset.slotKind === slotKindChoice : btn.dataset.toolChoice === tool);
    });
    document.querySelectorAll('[data-tool-hollow]').forEach(input => {
      input.checked = !!toolHollow[input.dataset.toolHollow];
    });
  }

  function activateTool(nextTool, opts) {
    const o = opts || {};
    pending = null;
    if (o.family && o.choice) toolChoices[o.family] = o.choice;
    if (o.slotKind) slotKindChoice = o.slotKind;
    tool = nextTool;
    selectedFeatureId = null;
    bgSelected = false;
    updateToolUi();
    setStatus(toolStatusText());
    refresh();
  }

  function bind() {
    document.querySelectorAll('[data-new-shape]').forEach(btn => btn.addEventListener('click', () => {
      selectedFeatureId = null; api.createPart(btn.dataset.newShape);
    }));
    partList.addEventListener('pointerdown', e => {
      const input = e.target.closest('[data-inline-name], [data-inline-qty]');
      if (!input) return;
      const id = Number(input.dataset.inlineName || input.dataset.inlineQty);
      if (part() && part().id === id) return;
      e.preventDefault();
      selectedFeatureId = null; colorPickerPartId = null; sizeEditPartId = null; api.selectPart(id);
      const next = partList.querySelector(input.hasAttribute('data-inline-name') ? `[data-inline-name="${id}"]` : `[data-inline-qty="${id}"]`);
      if (next) { next.focus(); next.select(); }
    });
    partList.addEventListener('change', e => {
      const size = e.target.closest('[data-size-field]');
      const name = e.target.closest('[data-inline-name]');
      const qty = e.target.closest('[data-inline-qty]');
      if (size) {
        const key = size.dataset.sizeField;
        api.updatePart(Number(size.dataset.sizePart), target => applyPartDimension(target, key, size.value), '修改外形尺寸');
      } else if (name) api.updatePart(Number(name.dataset.inlineName), target => { target.name = name.value.trim(); }, '修改零件名称');
      else if (qty) api.updatePart(Number(qty.dataset.inlineQty), target => { target.qty = clamp(Math.round(Number(qty.value) || 0), 0, 500); }, '修改零件数量');
    });
    partList.addEventListener('keydown', e => {
      if (e.key === 'Enter' && e.target.matches('[data-inline-name], [data-inline-qty], [data-size-field]')) e.target.blur();
    });
    partList.addEventListener('click', e => {
      const closeSize = e.target.closest('[data-close-size]');
      if (closeSize) { sizeEditPartId = null; refresh(); return; }
      const sizeBtn = e.target.closest('button[data-size-part]');
      if (sizeBtn) {
        const id = Number(sizeBtn.dataset.sizePart);
        sizeEditPartId = sizeEditPartId === id ? null : id;
        colorPickerPartId = null; selectedFeatureId = null;
        if (part() && part().id === id) refresh(); else api.selectPart(id);
        return;
      }
      const color = e.target.closest('[data-set-color]');
      if (color) {
        const id = Number(color.dataset.colorPart), group = color.dataset.setColor;
        colorPickerPartId = null; sizeEditPartId = null;
        api.updatePart(id, target => { target.group = group; }, '修改颜色分类');
        return;
      }
      const iconBtn = e.target.closest('button[data-color-part]');
      if (iconBtn) {
        const id = Number(iconBtn.dataset.colorPart);
        colorPickerPartId = colorPickerPartId === id ? null : id;
        sizeEditPartId = null; selectedFeatureId = null;
        if (part() && part().id === id) refresh(); else api.selectPart(id);
        return;
      }
      const action = e.target.closest('[data-row-action]');
      if (action) {
        const id = Number(action.dataset.id);
        if (action.dataset.rowAction === 'duplicate') {
          selectedFeatureId = null; colorPickerPartId = null; sizeEditPartId = null; api.duplicatePart(id);
        } else {
          const target = api.getParts().find(p => p.id === id);
          const name = target && target.name ? target.name : '未命名零件';
          if (!window.confirm(`删除零件「${name}」？误操作可立即点“撤销”恢复。`)) return;
          selectedFeatureId = null; colorPickerPartId = null; sizeEditPartId = null; api.deletePart(id);
        }
        return;
      }
      const row = e.target.closest('[data-part-id]');
      if (!row || e.target.closest('input,button')) return;
      selectedFeatureId = null; colorPickerPartId = null; sizeEditPartId = null; api.selectPart(Number(row.dataset.partId));
    });
    document.querySelectorAll('[data-tool]').forEach(btn => btn.addEventListener('click', () => {
      const group = btn.dataset.toolGroup;
      if (group) activateTool(toolChoices[group], { family: group, choice: toolChoices[group] });
      else activateTool(btn.dataset.tool);
    }));
    document.querySelectorAll('[data-tool-choice]').forEach(btn => btn.addEventListener('click', () => {
      activateTool(btn.dataset.toolChoice, { family: btn.dataset.family, choice: btn.dataset.toolChoice, slotKind: btn.dataset.slotKind });
    }));
    document.querySelectorAll('[data-tool-hollow]').forEach(input => input.addEventListener('change', () => {
      toolHollow[input.dataset.toolHollow] = input.checked;
      if (tool !== 'select') setStatus(toolStatusText());
    }));
    svg.addEventListener('pointerdown', startDrag);
    svg.addEventListener('pointermove', moveDrag);
    svg.addEventListener('pointerup', endDrag);
    svg.addEventListener('pointercancel', endDrag);
    $('#previewLayoutBtn').addEventListener('click', () => api.previewLayout());
    $('#snapInput').addEventListener('change', () => setStatus($('#snapInput').checked ? '已开启 1 mm 吸附；拖动时按 Alt 可临时关闭。' : '已关闭吸附；仍可在左侧输入精确尺寸。'));

    inspector.addEventListener('input', e => {
      if (!e.target.matches('[data-bg-scale]')) return;
      const p = part();
      if (!p) return;
      if (!bgScaleSnapshot) bgScaleSnapshot = api.beginChange();
      const bg = backgroundTarget(p, true);
      bg.bgScale = global.CardGeometry.clampBgScale(e.target.value);
      clampBackgroundTarget(p, bg);
      const value = inspector.querySelector('[data-bg-scale-value]');
      if (value) value.textContent = Math.round(bg.bgScale * 100) + '%';
      renderCanvas();
      api.transientChange();
    });
    inspector.addEventListener('change', e => {
      if (e.target.matches('[data-bg-scale]')) {
        const before = bgScaleSnapshot;
        bgScaleSnapshot = null;
        if (before) api.endChange(before);
        else {
          const p = part();
          if (p) api.updatePart(p.id, target => {
            const bg = backgroundTarget(target, true);
            bg.bgScale = global.CardGeometry.clampBgScale(e.target.value);
            clampBackgroundTarget(target, bg);
          }, '调整背景缩放');
        }
      } else if (e.target.matches('[data-bg-file]')) {
        const file = e.target.files && e.target.files[0];
        e.target.value = '';
        useBackgroundFile(file);
      } else if (e.target.matches('[data-part-field]')) updatePartField(e.target);
      else if (e.target.matches('[data-feature-field]')) updateFeatureField(e.target);
    });
    inspector.addEventListener('click', e => {
      const p = part();
      const featureBtn = e.target.closest('[data-feature-id]');
      if (featureBtn) { selectedFeatureId = featureBtn.dataset.featureId; bgSelected = false; refresh(); return; }
      if (!p) return;
      const instanceBtn = e.target.closest('[data-bg-instance]');
      if (instanceBtn) { selectedBgIndex = Number(instanceBtn.dataset.bgInstance) || 0; refresh(); return; }
      if (e.target.closest('[data-duplicate-part]')) { selectedFeatureId = null; api.duplicatePart(p.id); return; }
      if (e.target.closest('[data-delete-part]')) { selectedFeatureId = null; api.deletePart(p.id); return; }
      if (e.target.closest('[data-upload-bg]')) { inspector.querySelector('[data-bg-file]')?.click(); return; }
      if (e.target.closest('[data-use-common-bg]')) {
        api.updatePart(p.id, target => { if (target.bgInstances) delete target.bgInstances[currentBgIndex(target)]; }, '恢复公共背景');
        return;
      }
      if (e.target.closest('[data-clear-bg-color]')) { api.updatePart(p.id, target => { backgroundTarget(target, true).bgColor = ''; }, '清除背景底色'); return; }
      if (e.target.closest('[data-clear-bg-image]')) { api.updatePart(p.id, target => { backgroundTarget(target, true).bgImage = ''; }, '删除背景图片'); return; }
      if (e.target.closest('[data-reset-bg]')) {
        api.updatePart(p.id, target => { const bg = backgroundTarget(target, true); bg.bgScale = 1; bg.bgX = bg.bgY = 0; }, '重置背景图片');
        return;
      }
      if (e.target.closest('[data-delete-feature]')) { deleteSelectedFeature(); return; }
      if (e.target.closest('[data-center]')) { centerSelectedFeature(); return; }
    });
    featureBar.addEventListener('change', e => {
      if (e.target.matches('[data-feature-field]')) updateFeatureField(e.target);
    });
    featureBar.addEventListener('click', e => {
      if (e.target.closest('[data-delete-feature]')) { deleteSelectedFeature(); return; }
      if (e.target.closest('[data-center]')) centerSelectedFeature();
    });
    document.addEventListener('paste', e => {
      if (!api || api.getView() !== 'editor' || /INPUT|TEXTAREA|SELECT/.test(document.activeElement.tagName)) return;
      const item = Array.from(e.clipboardData?.items || []).find(x => /^image\//.test(x.type));
      const file = item && item.getAsFile();
      if (!file || !part()) return;
      e.preventDefault();
      useBackgroundFile(file);
    });
    document.addEventListener('keydown', e => {
      if (!api || api.getView() !== 'editor') return;
      if (e.key === 'Escape' && pending) {
        e.preventDefault();
        pending = null;
        setStatus(toolStatusText());
        renderCanvas();
        return;
      }
      if (e.key === 'Escape' && (bgSelected || selectedFeatureId)) {
        e.preventDefault();
        bgSelected = false;
        selectedFeatureId = null;
        setStatus(toolStatusText());
        refresh();
        return;
      }
      if ((e.key === 'Delete' || e.key === 'Backspace') && selectedFeatureId && !/INPUT|TEXTAREA|SELECT/.test(document.activeElement.tagName)) {
        if (!part()) return;
        e.preventDefault();
        deleteSelectedFeature();
      }
    });
  }

  function init(editorApi) {
    api = editorApi;
    svg = $('#editorCanvas'); inspector = $('#editorInspector'); partList = $('#editorPartList'); statusEl = $('#editorToolStatus');
    featureBar = $('#editorFeatureBar');
    bind();
    updateToolUi();
    setStatus(toolStatusText());
    refresh();
  }

  function selectBackgroundInstance(index) { selectedBgIndex = Math.max(0, Number(index) || 0); }

  global.CardEditor = { init, refresh, selectBackgroundInstance };
})(window);
