/* 用 jsPDF 生成所选纸张的 1:1 PDF。内部坐标是 mm，PDF 用 pt 绘制。 */
(function (global) {
  'use strict';
  const PT_PER_MM = 72 / 25.4;
  const P = mm => mm * PT_PER_MM;

  function fmtInUnit(mmValue, unit) {
    const v = unit === 'mm' ? mmValue : mmValue / 10;
    return String(Math.round(v * 10) / 10);
  }

  /** 零件尺寸文字：圆形显示“Ø直径（R半径）”，其余显示“宽×高”。 */
  function dimLabel(p, unit, withUnit) {
    const u = withUnit ? unit : '';
    if (p.shape === 'circle') {
      return 'Ø' + fmtInUnit(p.wmm, unit) + u + '（R' + fmtInUnit(p.wmm / 2, unit) + u + '）';
    }
    return fmtInUnit(p.wmm, unit) + '×' + fmtInUnit(p.hmm, unit) + u;
  }

  /* ---------------- 空白处零件清单 ---------------- */
  const LEGEND_FONT = '"Microsoft YaHei", "PingFang SC", "Hiragino Sans GB", "Noto Sans SC", sans-serif';

  /** 折痕 + 开孔 + 定位元素摘要，与画布和清单共用同一份 features。 */
  function cutFoldBrief(p) {
    return global.CardGeometry ? global.CardGeometry.brief(p) : '';
  }

  /** 标号：机关名（没名字用机关号）-行号。 */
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

  /**
   * 计算某页空白处（最大空闲矩形）的零件清单，供预览和 PDF 共用。
   * 返回 { x, y, w, h, title, titleMm, titleH, fontMm, lineMm, lines } 或 null。
   * 坐标为页面 mm（已含页边距）。
   */
  function legendFor(pg, opts) {
    if (!opts || !opts.showInfo || !pg || !pg.free || !pg.free.length) return null;
    const margin = Number(opts.margin) || 0;
    const pad = 4; // 给零件外侧的标号/尺寸留出位置，避免清单压字
    const rects = [];
    for (const fr of pg.free) {
      const w = fr.w - pad * 2, h = fr.h - pad * 2;
      if (w >= 42 && h >= 12) rects.push({ x: fr.x + margin + pad, y: fr.y + margin + pad, w, h });
    }
    if (!rects.length) return null;
    rects.sort((a, b) => b.w * b.h - a.w * a.h);
    const rect = rects[0];

    const rows = [];
    const byId = new Map();
    for (const it of pg.items) {
      const p = it.ref;
      if (!p) continue;
      let row = byId.get(p.id);
      if (!row) { row = { p, n: 0 }; byId.set(p.id, row); rows.push(row); }
      row.n++;
    }
    if (!rows.length) return null;
    rows.sort((a, b) =>
      ((a.p.mech || 0) - (b.p.mech || 0)) ||
      ((a.p.no || 0) - (b.p.no || 0)) ||
      String(a.p.name || '').localeCompare(String(b.p.name || ''), 'zh') ||
      (a.p.wmm - b.p.wmm) || (a.p.hmm - b.p.hmm));

    const unit = opts.unit === 'mm' ? 'mm' : 'cm';
    const dimOf = p => dimLabel(p, unit, true);

    // 用 canvas 量文字宽度，按矩形宽度截断，避免压到零件上
    const cv = document.createElement('canvas');
    const ctx = cv.getContext('2d');
    ctx.font = '100px ' + LEGEND_FONT;
    const measure = (s, mm) => ctx.measureText(s).width * mm / 100;
    const clip = (s, mm) => {
      if (measure(s, mm) <= rect.w) return s;
      let t = s;
      while (t.length > 1 && measure(t + '…', mm) > rect.w) t = t.slice(0, -1);
      return t + '…';
    };

    const titleMm = 2.8, titleH = 4.4, fontMm = 2.6, lineMm = 4;
    const maxLines = Math.floor((rect.h - titleH) / lineMm);
    if (maxLines < 1) return null;

    let shown = rows, more = 0;
    if (rows.length > maxLines) {
      shown = maxLines > 1 ? rows.slice(0, maxLines - 1) : [];
      more = rows.length - shown.length;
    }
    const lines = shown.map(r => {
      const p = r.p;
      const brief = cutFoldBrief(p);
      const name = String(p.name || '').trim() || '未命名';
      const label = partLabel(p);
      return clip((label ? label + '  ' : '') + name + '  ' + dimOf(p) + '  ×' + r.n + (brief ? '  ' + brief : ''), fontMm);
    });
    if (more > 0) lines.push(clip('…另有 ' + more + ' 种未列出', fontMm));
    if (!lines.length) return null;

    const title = clip('本页零件' + (pg.group ? ' · ' + pg.group : ''), titleMm);
    // 清单只占实际文字大小，PDF 里不会塞进一整块透明大图
    const textW = Math.max(measure(title, titleMm), ...lines.map(l => measure(l, fontMm)));
    return {
      x: rect.x, y: rect.y,
      w: Math.min(rect.w, textW + 0.6),
      h: Math.min(rect.h, titleH + lines.length * lineMm),
      title, titleMm, titleH, fontMm, lineMm, lines,
    };
  }

  /** 把清单画成透明 PNG 放进 PDF（Canvas 支持中文，避免 jsPDF 内置字体缺字）。 */
  function drawLegend(doc, lg) {
    const scale = 12; // px/mm ≈ 305dpi
    const cv = document.createElement('canvas');
    cv.width = Math.max(1, Math.round(lg.w * scale));
    cv.height = Math.max(1, Math.round(lg.h * scale));
    const ctx = cv.getContext('2d');
    ctx.textBaseline = 'alphabetic';
    ctx.fillStyle = '#3f4a5a';
    ctx.font = '600 ' + (lg.titleMm * scale).toFixed(1) + 'px ' + LEGEND_FONT;
    ctx.fillText(lg.title, 0, lg.titleMm * 0.85 * scale);
    ctx.fillStyle = '#5a6473';
    ctx.font = (lg.fontMm * scale).toFixed(1) + 'px ' + LEGEND_FONT;
    lg.lines.forEach((line, i) => {
      ctx.fillText(line, 0, (lg.titleH + i * lg.lineMm + lg.fontMm * 0.85) * scale);
    });
    doc.addImage(cv.toDataURL('image/png'), 'PNG', P(lg.x), P(lg.y), P(lg.w), P(lg.h), undefined, 'FAST');
  }

  /**
   * 生成“零件清单”页（按机关分组，含所有零件），供预览和 PDF 共用。
   * 返回 [{ lines: [{ text, x, y, size, bold, color }] }]，坐标 mm。
   */
  function buildListPages(parts, opts) {
    const list = (parts || []).filter(p => p && p.wmm > 0 && p.hmm > 0 && p.qty > 0);
    if (!list.length) return [];
    const unit = opts && opts.unit === 'mm' ? 'mm' : 'cm';
    const cv = document.createElement('canvas');
    const ctx = cv.getContext('2d');
    ctx.font = '100px ' + LEGEND_FONT;
    const fit = (text, mm, size) => {
      const t0 = String(text || '');
      if (!t0) return '';
      if (ctx.measureText(t0).width * size / 100 <= mm) return t0;
      let t = t0;
      while (t.length > 1 && ctx.measureText(t + '…').width * size / 100 > mm) t = t.slice(0, -1);
      return t + '…';
    };

    const groups = new Map();
    for (const p of list) {
      const m = p.mech || 0;
      if (!groups.has(m)) groups.set(m, []);
      groups.get(m).push(p);
    }
    const nums = [...groups.keys()].sort((a, b) => a - b);

    const PW = 210, PH = 297, ML = 16, MR = 16, BOT = 20;
    const pageW = opts && opts.pageW > 0 ? opts.pageW : PW;
    const pageH = opts && opts.pageH > 0 ? opts.pageH : PH;
    const COL = { label: 16, name: 40, dim: 98, qty: 128, fold: 142, group: 171 };
    const W = { label: 23, name: 56, dim: 28, qty: 13, fold: 27, group: 24 };
    const lineH = 5.6;
    const pages = [];
    let page = null, y = 0;

    const newPage = cont => {
      page = { lines: [], wmm: pageW, hmm: pageH };
      pages.push(page);
      page.lines.push({ text: cont ? '零件清单（续）' : '零件清单（核对用）', x: ML, y: 22, size: 7, bold: true, color: '#2b3442' });
      if (!cont) {
        const blocks = list.reduce((s, p) => s + (p.qty || 0), 0);
        page.lines.push({ text: `共 ${nums.length} 个机关 · ${list.length} 种零件 · ${blocks} 块`, x: ML, y: 29, size: 3.6, color: '#7d8794' });
      }
      const hy = cont ? 30 : 37;
      page.lines.push({ text: '标号', x: COL.label, y: hy, size: 3.1, bold: true, color: '#7d8794' });
      page.lines.push({ text: '零件', x: COL.name, y: hy, size: 3.1, bold: true, color: '#7d8794' });
      page.lines.push({ text: '尺寸', x: COL.dim, y: hy, size: 3.1, bold: true, color: '#7d8794' });
      page.lines.push({ text: '数量', x: COL.qty, y: hy, size: 3.1, bold: true, color: '#7d8794' });
      page.lines.push({ text: '折痕/开孔', x: COL.fold, y: hy, size: 3.1, bold: true, color: '#7d8794' });
      page.lines.push({ text: '份', x: COL.group, y: hy, size: 3.1, bold: true, color: '#7d8794' });
      y = hy + lineH;
    };
    newPage(false);

    for (const m of nums) {
      const rows = groups.get(m).slice().sort((a, b) => (a.no || 0) - (b.no || 0));
      const name = (rows.find(p => p.mechName) || {}).mechName || '';
      const blocks = rows.reduce((s, p) => s + (p.qty || 0), 0);
      const title = (m ? `机关 ${m}` : '未标号') + (name ? ' · ' + name : '') + `（${rows.length} 种 / ${blocks} 块）`;
      if (y + lineH * 2 > PH - BOT) newPage(true);
      page.lines.push({ text: fit(title, PW - ML - MR, 4.4), x: ML, y, size: 4.4, bold: true, color: '#3f4a5a' });
      y += lineH + 1;
      for (const p of rows) {
        if (y > PH - BOT) newPage(true);
        const dim = dimLabel(p, unit, true);
        page.lines.push({ text: fit(partLabel(p) || '—', W.label, 3.2), x: COL.label, y, size: 3.2, color: '#2b3442' });
        page.lines.push({ text: fit(p.name || '—', W.name, 3.2), x: COL.name, y, size: 3.2, color: '#3f4a5a' });
        page.lines.push({ text: fit(dim, W.dim, 3.2), x: COL.dim, y, size: 3.2, color: '#3f4a5a' });
        page.lines.push({ text: '×' + (p.qty || 0), x: COL.qty, y, size: 3.2, color: '#3f4a5a' });
        page.lines.push({ text: fit(cutFoldBrief(p), W.fold, 3.2), x: COL.fold, y, size: 3.2, color: '#566173' });
        page.lines.push({ text: fit(p.group || '', W.group, 3.2), x: COL.group, y, size: 3.2, color: '#7d8794' });
        y += lineH;
      }
      y += 2;
    }

    pages.forEach((pg, i) => {
      pg.lines.push({ text: `零件清单 ${i + 1}/${pages.length}`, x: ML, y: PH - 10, size: 2.8, color: '#9aa4b2' });
    });
    return pages;
  }

  function drawListPage(doc, lp) {
    const scale = 10; // px/mm ≈ 254dpi
    const pageW = lp.wmm || 210, pageH = lp.hmm || 297;
    const fitScale = Math.min(pageW / 210, pageH / 297);
    const ox = (pageW - 210 * fitScale) / 2, oy = (pageH - 297 * fitScale) / 2;
    const cv = document.createElement('canvas');
    cv.width = Math.round(pageW * scale);
    cv.height = Math.round(pageH * scale);
    const ctx = cv.getContext('2d');
    ctx.fillStyle = '#fff';
    ctx.fillRect(0, 0, cv.width, cv.height);
    ctx.translate(ox * scale, oy * scale);
    ctx.scale(fitScale, fitScale);
    ctx.textBaseline = 'alphabetic';
    for (const ln of lp.lines) {
      ctx.font = (ln.bold ? '600 ' : '') + (ln.size * scale).toFixed(1) + 'px ' + LEGEND_FONT;
      ctx.fillStyle = ln.color || '#3f4a5a';
      ctx.fillText(ln.text, ln.x * scale, ln.y * scale);
    }
    doc.addImage(cv.toDataURL('image/png'), 'PNG', 0, 0, P(pageW), P(pageH), undefined, 'FAST');
  }

  /** 自动文件名：前缀-年月日-时分秒.pdf，避免多次导出重名覆盖。 */
  function fileStamp() {
    const d = new Date();
    const p = n => String(n).padStart(2, '0');
    return `${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}` +
      `-${p(d.getHours())}${p(d.getMinutes())}${p(d.getSeconds())}`;
  }
  function autoName(prefix) {
    return `${prefix}-${fileStamp()}.pdf`;
  }

  /** 从共享几何绘制全部内部元素。it.rotated 时统一做 90° 坐标变换。 */
  function drawFeatures(doc, it) {
    const p = it.ref;
    if (!(p.wmm > 0) || !(p.hmm > 0) || !global.CardGeometry) return;
    const W = p.wmm, H = p.hmm;
    const g = global.CardGeometry.geometry(p);
    const map = it.rotated
      ? (u, v) => [it.x + (H - v), it.y + u]
      : (u, v) => [it.x + u, it.y + v];
    const seg = (ln) => {
      const a = map(ln.x1, ln.y1), b = map(ln.x2, ln.y2);
      doc.line(P(a[0]), P(a[1]), P(b[0]), P(b[1]));
    };
    doc.setDrawColor(70, 76, 88);
    doc.setLineWidth(P(0.18));
    doc.setLineDashPattern([P(2.2), P(1.8)], 0);
    for (const ln of g.folds) seg(ln);
    doc.setLineDashPattern([], 0);
    doc.setDrawColor(30, 30, 30);
    doc.setLineWidth(P(0.2));
    if (g.holes.length) {
      // 镂空按外轮廓裁切，圆形镂空可以超出零件边界形成圆弧切口
      doc.saveGraphicsState();
      if (p.shape === 'circle') {
        doc.circle(P(it.x + it.w / 2), P(it.y + it.h / 2), P(it.w / 2), null);
      } else if (p.shape === 'rounded') {
        const rad = Math.min(p.radius || 0, it.w / 2, it.h / 2);
        doc.roundedRect(P(it.x), P(it.y), P(it.w), P(it.h), P(rad), P(rad), null);
      } else {
        doc.rect(P(it.x), P(it.y), P(it.w), P(it.h), null);
      }
      doc.clip();
      doc.discardPath();
      doc.setDrawColor(30, 30, 30);
      doc.setFillColor(255, 255, 255);
      doc.setLineWidth(P(0.2));
      for (const h of g.holes) {
        if (h.shape === 'circle') {
          const c = map(h.x, h.y);
          doc.circle(P(c[0]), P(c[1]), P(h.d / 2), 'FD');
        } else {
          const a = map(h.x, h.y), b = map(h.x + h.w, h.y + h.h);
          doc.rect(P(Math.min(a[0], b[0])), P(Math.min(a[1], b[1])), P(Math.abs(b[0] - a[0])), P(Math.abs(b[1] - a[1])), 'FD');
        }
      }
      doc.restoreGraphicsState();
    }
    for (const sl of g.slots) for (const ln of sl.segments) seg(ln);
    doc.setLineWidth(P(0.18));
    for (const ln of g.lines) seg(ln);
    for (const crv of g.curves) {
      const pts = global.CardGeometry.sampleCurve(crv.points, 12, crv.bend).map(q => map(q.x, q.y));
      for (let i = 1; i < pts.length; i++) doc.line(P(pts[i - 1][0]), P(pts[i - 1][1]), P(pts[i][0]), P(pts[i][1]));
    }
    for (const ring of g.rings) {
      const c = map(ring.x, ring.y);
      doc.circle(P(c[0]), P(c[1]), P(ring.d / 2), 'S');
    }
    doc.setLineWidth(P(0.18));
    for (const box of g.rectLines) {
      const a = map(box.x, box.y), b = map(box.x + box.w, box.y + box.h);
      doc.rect(P(Math.min(a[0], b[0])), P(Math.min(a[1], b[1])), P(Math.abs(b[0] - a[0])), P(Math.abs(b[1] - a[1])), 'S');
    }
    for (const pt of g.points) {
      seg({ x1: pt.x - 1, y1: pt.y, x2: pt.x + 1, y2: pt.y });
      seg({ x1: pt.x, y1: pt.y - 1, x2: pt.x, y2: pt.y + 1 });
    }
  }

  /* ---------------- 零件背景 ---------------- */
  const bgImages = new Map();
  const bgImageLoads = new Map();

  async function loadBackground(src) {
    if (bgImages.has(src)) return bgImages.get(src);
    if (!bgImageLoads.has(src)) {
      bgImageLoads.set(src, new Promise((resolve, reject) => {
        const img = new Image();
        img.onload = () => { bgImages.set(src, img); resolve(img); };
        img.onerror = () => reject(new Error('背景图片加载失败，请重新选择图片'));
        img.src = src;
      }));
    }
    try {
      return await bgImageLoads.get(src);
    } catch (err) {
      bgImageLoads.delete(src);
      throw err;
    }
  }

  async function prepareBackgrounds(layout) {
    const sources = new Set();
    for (const pg of layout.pages) for (const it of pg.items) {
      if (!it.ref) continue;
      const bg = global.CardGeometry.backgroundFor(it.ref, it.instanceIndex);
      if (bg.bgImage) sources.add(bg.bgImage);
    }
    await Promise.all([...sources].map(loadBackground));
  }

  function fillOuter(doc, it, color) {
    const m = /^#([0-9a-f]{6})$/i.exec(color || '');
    if (!m) return;
    const n = parseInt(m[1], 16);
    doc.setFillColor((n >> 16) & 255, (n >> 8) & 255, n & 255);
    if (it.ref.shape === 'circle') doc.circle(P(it.x + it.w / 2), P(it.y + it.h / 2), P(it.w / 2), 'F');
    else if (it.ref.shape === 'rounded') {
      const rad = Math.min(it.ref.radius || 0, it.w / 2, it.h / 2);
      doc.roundedRect(P(it.x), P(it.y), P(it.w), P(it.h), P(rad), P(rad), 'F');
    } else doc.rect(P(it.x), P(it.y), P(it.w), P(it.h), 'F');
  }

  function traceOuter(ctx, p) {
    const W = p.wmm, H = p.hmm;
    ctx.beginPath();
    if (p.shape === 'circle') {
      ctx.arc(W / 2, H / 2, W / 2, 0, Math.PI * 2);
    } else if (p.shape === 'rounded' && (p.radius || 0) > 0) {
      const r = Math.min(p.radius || 0, W / 2, H / 2);
      ctx.moveTo(r, 0); ctx.lineTo(W - r, 0); ctx.arcTo(W, 0, W, r, r);
      ctx.lineTo(W, H - r); ctx.arcTo(W, H, W - r, H, r);
      ctx.lineTo(r, H); ctx.arcTo(0, H, 0, H - r, r);
      ctx.lineTo(0, r); ctx.arcTo(0, 0, r, 0, r); ctx.closePath();
    } else ctx.rect(0, 0, W, H);
  }

  /** 图片按 305dpi 栅格化；旋转坐标与 drawFeatures 保持一致。 */
  function backgroundCanvas(p, rotated, img) {
    const scale = 12, W = p.wmm, H = p.hmm;
    const canvas = document.createElement('canvas');
    canvas.width = Math.max(1, Math.round((rotated ? H : W) * scale));
    canvas.height = Math.max(1, Math.round((rotated ? W : H) * scale));
    const ctx = canvas.getContext('2d');
    if (rotated) { ctx.translate(H * scale, 0); ctx.rotate(Math.PI / 2); }
    ctx.scale(scale, scale);
    traceOuter(ctx, p);
    ctx.clip();
    const sw = img.naturalWidth || img.width, sh = img.naturalHeight || img.height;
    const render = global.CardGeometry.backgroundRender(Object.assign({}, p, {
      bgImageW: p.bgImageW || sw,
      bgImageH: p.bgImageH || sh,
    }));
    ctx.imageSmoothingEnabled = true;
    ctx.imageSmoothingQuality = 'high';
    ctx.filter = render.filter || 'none';
    ctx.translate(render.cx, render.cy);
    ctx.rotate(render.angle * Math.PI / 180);
    ctx.scale(render.flipH ? -1 : 1, render.flipV ? -1 : 1);
    // 裁剪后的图片只取原图 src 子区域；src 坐标按 bgImageW/H 记录，实际图片可能尺寸不同，按比例换算
    const src = render.src || { x: 0, y: 0, w: sw, h: sh };
    const full = render.srcFull || { w: sw, h: sh };
    const fx = full.w > 0 ? sw / full.w : 1, fy = full.h > 0 ? sh / full.h : 1;
    ctx.drawImage(img, src.x * fx, src.y * fy, src.w * fx, src.h * fy, -render.drawBox.w / 2, -render.drawBox.h / 2, render.drawBox.w, render.drawBox.h);
    return canvas;
  }

  function drawBackground(doc, it, opts) {
    const p = global.CardGeometry.backgroundFor(it.ref, it.instanceIndex);
    fillOuter(doc, it, p.bgColor);
    if (!p.bgImage) return;
    const img = bgImages.get(p.bgImage);
    if (!img) throw new Error('背景图片尚未加载完成');
    if (!opts.bgRasters) opts.bgRasters = new Map();
    const custom = it.ref.bgMode === 'each' && it.ref.bgInstances && it.ref.bgInstances[it.instanceIndex];
    const key = p.id + '|' + (custom ? it.instanceIndex : 'common') + '|' + (it.rotated ? 1 : 0);
    let raster = opts.bgRasters.get(key);
    if (!raster) {
      raster = backgroundCanvas(p, !!it.rotated, img).toDataURL('image/png');
      opts.bgRasters.set(key, raster);
    }
    doc.addImage(raster, 'PNG', P(it.x), P(it.y), P(it.w), P(it.h), 'part-bg-' + key, 'FAST');
  }

  function drawPart(doc, it, opts, skipOuter) {
    const p = it.ref;
    drawBackground(doc, it, opts);
    drawFeatures(doc, it);
    // 外轮廓最后画，避免被镂空的白色区域盖住
    doc.setDrawColor(30, 30, 30);
    doc.setLineWidth(P(0.22));
    if (p.shape === 'circle') {
      doc.circle(P(it.x + it.w / 2), P(it.y + it.h / 2), P(it.w / 2), 'S');
    } else if (p.shape === 'rounded') {
      const rad = Math.min(p.radius || 0, it.w / 2, it.h / 2);
      doc.roundedRect(P(it.x), P(it.y), P(it.w), P(it.h), P(rad), P(rad), 'S');
    } else {
      doc.rect(P(it.x), P(it.y), P(it.w), P(it.h), 'S');
    }
    if (skipOuter) return;

    // 标号、零件名和尺寸都放在零件外侧左上角，同一行排开
    let tx = it.x + 0.6;
    const ty = it.y - 1.1;
    const lb = opts.showPartNo ? partOutsideLabel(p) : '';
    if (lb) {
      doc.setFont('helvetica', 'bold');
      doc.setFontSize(8);
      doc.setTextColor(43, 52, 66);
      doc.text(lb, P(tx), P(ty));
      tx += doc.getTextWidth(lb) * 25.4 / 72 + 1.6;
    }
    if (opts.showLabels) {
      doc.setFont('helvetica', 'normal');
      doc.setFontSize(6.5);
      doc.setTextColor(125, 135, 148);
      doc.text(p.shape === 'circle'
        ? 'Ø' + fmtInUnit(p.wmm, opts.unit) + ' (R' + fmtInUnit(p.wmm / 2, opts.unit) + ')'
        : fmtInUnit(it.w, opts.unit) + 'x' + fmtInUnit(it.h, opts.unit), P(tx), P(ty));
    }
    doc.setTextColor(30, 30, 30);
  }

  /** 标号里有中文时，jsPDF 内置字体印不出来，整页标号用 Canvas 画一张透明叠图。 */
  function hasCjkLabels(pg, opts) {
    if (!opts.showPartNo) return false;
    return pg.items.some(it => {
      const lb = partOutsideLabel(it.ref);
      return lb && /[^\x00-\x7F]/.test(lb);
    });
  }

  function drawLabelOverlay(doc, pg, opts) {
    const pw = opts.pageW || 210, ph = opts.pageH || 297, scale = 10;
    const cv = document.createElement('canvas');
    cv.width = Math.round(pw * scale);
    cv.height = Math.round(ph * scale);
    const ctx = cv.getContext('2d');
    ctx.textBaseline = 'alphabetic';
    for (const it of pg.items) {
      const p = it.ref;
      const lb = partOutsideLabel(p);
      if (!lb) continue;
      const y = (it.y - 1.1) * scale;
      let x = (it.x + 0.6) * scale;
      ctx.font = '600 ' + (3 * scale) + 'px ' + LEGEND_FONT;
      ctx.fillStyle = '#2b3442';
      ctx.fillText(lb, x, y);
      x += ctx.measureText(lb).width;
      if (opts.showLabels) {
        x += 1.6 * scale;
        ctx.font = (2.6 * scale) + 'px ' + LEGEND_FONT;
        ctx.fillStyle = '#7d8794';
        ctx.fillText(p.shape === 'circle'
          ? dimLabel(p, opts.unit, false)
          : fmtInUnit(it.w, opts.unit) + '×' + fmtInUnit(it.h, opts.unit), x, y);
      }
    }
    doc.addImage(cv.toDataURL('image/png'), 'PNG', 0, 0, P(pw), P(ph), undefined, 'FAST');
  }

  function drawRuler(doc, margin, pageW, pageH) {
    const y = pageH - margin / 2;
    const length = pageW - margin * 2 >= 150 ? 100 : (pageW - margin * 2 >= 90 ? 50 : 20);
    const step = length / 10;
    doc.setDrawColor(40, 40, 40);
    doc.setLineWidth(P(0.18));
    doc.line(P(margin), P(y), P(margin + length), P(y));
    for (let i = 0; i <= 10; i++) {
      const xx = margin + i * step;
      const len = i % 5 === 0 ? 2.2 : 1.4;
      doc.line(P(xx), P(y), P(xx), P(y + len));
    }
    doc.setFontSize(6);
    doc.setTextColor(60, 60, 60);
    doc.text('0', P(margin), P(y - 1.2));
    doc.text(String(length / 2), P(margin + length / 2), P(y - 1.2), { align: 'center' });
    doc.text(length + ' mm', P(margin + length), P(y - 1.2), { align: 'center' });
  }

  /**
   * 构建 PDF 文档并返回 jsPDF 实例（不触发下载）。
   * @param {Object} layout CardPacker.layout 的返回值
   * @param {Object} opts { pageW, pageH, margin, showLabels, showPartNo, showInfo, showList, parts, unit }
   */
  async function buildPdf(layout, opts) {
    const jsPDF = global.jspdf && global.jspdf.jsPDF;
    if (!jsPDF) throw new Error('PDF 库未加载，请检查网络后刷新重试');
    if (!layout || !layout.pages.length) throw new Error('没有可导出的页面');
    await prepareBackgrounds(layout);

    const pageW = opts.pageW || 210, pageH = opts.pageH || 297, margin = opts.margin;
    const pageFormat = [P(pageW), P(pageH)];
    const orientation = pageW > pageH ? 'landscape' : 'portrait';
    const doc = new jsPDF({ unit: 'pt', format: pageFormat, orientation });
    const listPages = opts.showList ? buildListPages(opts.parts || [], opts) : [];
    const totalPages = layout.pages.length + listPages.length;

    // 多份时按出现顺序编号（英文字体不能印中文份名，用 Set 1/2… 标在页脚）
    const groupOrder = [];
    for (const pg of layout.pages) {
      const g = pg.group || '';
      if (g && !groupOrder.includes(g)) groupOrder.push(g);
    }

    layout.pages.forEach((pg, idx) => {
      if (idx > 0) doc.addPage(pageFormat, orientation);
      doc.setDrawColor(30, 30, 30);
      doc.setLineWidth(P(0.22));
      const overlay = hasCjkLabels(pg, opts);
      for (const it of pg.items) drawPart(doc, it, opts, overlay);
      if (overlay) drawLabelOverlay(doc, pg, opts);
      if (opts.showInfo) {
        const lg = legendFor(pg, opts);
        if (lg) drawLegend(doc, lg);
      }
      drawRuler(doc, margin, pageW, pageH);

      const g = pg.group || '';
      const gPrefix = groupOrder.length > 1 && g
        ? 'Set ' + (groupOrder.indexOf(g) + 1) + '/' + groupOrder.length + '  ·  '
        : '';
      doc.setFont('helvetica', 'normal');
      doc.setFontSize(6.5);
      doc.setTextColor(120, 120, 120);
      doc.text(gPrefix + 'Page ' + (idx + 1) + ' / ' + totalPages + '   Print at 100% (Actual Size)',
        P(pageW - margin), P(pageH - margin / 2 + 0.8), { align: 'right' });
    });

    for (const lp of listPages) {
      doc.addPage(pageFormat, orientation);
      drawListPage(doc, lp);
    }
    return doc;
  }

  async function exportPdf(layout, opts) {
    const doc = await buildPdf(layout, opts);
    doc.save((opts && opts.fileName) || autoName((opts && opts.filePrefix) || '卡纸A4'));
    return doc;
  }

  /* ---------------- SVG 模板导出 ---------------- */
  const PX_PER_MM = 96 / 25.4;

  /** 600dpi 起步，单页超过 60M 像素就降档。 */
  function pickDpi(wmm, hmm) {
    for (const dpi of [600, 500, 400, 300]) {
      if ((wmm * dpi / 25.4) * (hmm * dpi / 25.4) <= 60e6) return dpi;
    }
    return 300;
  }

  function loadImage(src) {
    return new Promise((resolve, reject) => {
      const img = new Image();
      img.onload = () => resolve(img);
      img.onerror = () => reject(new Error('页面渲染失败，请重试'));
      img.src = src;
    });
  }

  /** 用 Blob URL 承载整页 SVG，避免背景图较大时 data URL 过长。 */
  async function loadSvgImage(svgStr) {
    let url = '';
    try {
      url = URL.createObjectURL(new Blob([svgStr], { type: 'image/svg+xml;charset=utf-8' }));
      return await loadImage(url);
    } catch (err) {
      if (url) throw err;
      return loadImage('data:image/svg+xml;charset=utf-8,' + encodeURIComponent(svgStr));
    } finally {
      if (url) URL.revokeObjectURL(url);
    }
  }

  /** 把根节点宽高改成目标像素，保留 viewBox 精确映射，保证 1:1。 */
  function svgWithPixelSize(svgStr, wpx, hpx, wmm, hmm) {
    try {
      const doc = new DOMParser().parseFromString(svgStr, 'image/svg+xml');
      if (!doc.documentElement || doc.getElementsByTagName('parsererror').length) throw new Error('xml');
      const el = doc.documentElement;
      if (!el.getAttribute('viewBox')) {
        el.setAttribute('viewBox', `0 0 ${(wmm * PX_PER_MM).toFixed(3)} ${(hmm * PX_PER_MM).toFixed(3)}`);
      }
      el.setAttribute('width', String(wpx));
      el.setAttribute('height', String(hpx));
      return new XMLSerializer().serializeToString(el);
    } catch (e) {
      // 退路：直接改 <svg ...> 标签上的宽高
      return svgStr.replace(/<svg\b[^>]*>/i, m => m
        .replace(/\swidth\s*=\s*"[^"]*"/i, '')
        .replace(/\sheight\s*=\s*"[^"]*"/i, '')
        .replace(/<svg\b/i, `<svg width="${wpx}" height="${hpx}"`));
    }
  }

  async function rasterizeSvgPage(page, dpi) {
    const wpx = Math.max(1, Math.round(page.wmm * dpi / 25.4));
    const hpx = Math.max(1, Math.round(page.hmm * dpi / 25.4));
    const str = svgWithPixelSize(page.svg, wpx, hpx, page.wmm, page.hmm);
    const img = await loadSvgImage(str);
    const canvas = document.createElement('canvas');
    canvas.width = wpx;
    canvas.height = hpx;
    const ctx = canvas.getContext('2d');
    ctx.imageSmoothingEnabled = true;
    ctx.imageSmoothingQuality = 'high';
    ctx.fillStyle = '#fff';
    ctx.fillRect(0, 0, wpx, hpx);
    ctx.drawImage(img, 0, 0, wpx, hpx);
    return canvas;
  }

  /* ---------------- PNG 导出（每页一张当前纸张的白底图） ---------------- */
  const PNG_DPI = 300;
  const PNG_MAX_PIXELS = 16e6; // 兼顾手机浏览器 Canvas 内存上限
  const PNG_MAX_SIDE = 4096;

  /** 默认 300dpi；超大 SVG 模板自动降档，保证能稳定生成。 */
  function pickPngDpi(wmm, hmm, wanted) {
    const base = Number(wanted) > 0 ? Number(wanted) : PNG_DPI;
    for (const dpi of [base, 300, 250, 200, 160, 128, 96, 72]) {
      if (dpi > base) continue;
      const wpx = wmm * dpi / 25.4, hpx = hmm * dpi / 25.4;
      if (Math.max(wpx, hpx) <= PNG_MAX_SIDE && wpx * hpx <= PNG_MAX_PIXELS) return dpi;
    }
    return 72;
  }

  function canvasToBlob(canvas) {
    return new Promise((resolve, reject) => {
      if (canvas.toBlob) {
        canvas.toBlob(blob => {
          if (blob) resolve(blob);
          else reject(new Error('PNG 编码失败，请重试'));
        }, 'image/png');
        return;
      }
      try {
        const bin = atob(canvas.toDataURL('image/png').split(',')[1]);
        const bytes = new Uint8Array(bin.length);
        for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
        resolve(new Blob([bytes], { type: 'image/png' }));
      } catch (err) {
        reject(err);
      }
    });
  }

  /**
   * 把页面 SVG 渲染成 PNG（不触发下载）。
   * @param {Array} pages [{ svg, wmm, hmm }]
   * @param {Object} opts { prefix, dpi, onProgress }
   * @returns {Promise<{ prefix, stamp, pages: [{ blob, fileName, width, height, dpi }] }>}
   */
  async function buildPngPages(pages, opts) {
    if (!pages || !pages.length) throw new Error('没有可导出的页面');
    const options = opts || {};
    const prefix = options.prefix || '卡纸A4';
    const wanted = Number(options.dpi) || PNG_DPI;
    const stamp = fileStamp();
    const pad = String(pages.length).length;
    const out = [];
    for (let i = 0; i < pages.length; i++) {
      const pg = pages[i];
      const dpi = pickPngDpi(pg.wmm, pg.hmm, wanted);
      const canvas = await rasterizeSvgPage(pg, dpi);
      const blob = await canvasToBlob(canvas);
      const width = canvas.width, height = canvas.height;
      canvas.width = 1;
      canvas.height = 1;
      out.push({
        blob, width, height, dpi,
        fileName: pages.length === 1
          ? `${prefix}-${stamp}.png`
          : `${prefix}-${stamp}-${String(i + 1).padStart(pad, '0')}.png`,
      });
      if (typeof options.onProgress === 'function') options.onProgress(i + 1, pages.length);
    }
    return { prefix, stamp, pages: out };
  }

  /**
   * 把 SVG 模板页按各自原尺寸（1:1）画进 PDF，每段 SVG 一页。
   * @param {Array} pages [{ svg, wmm, hmm }]
   */
  async function exportSvgPdf(pages) {
    const jsPDF = global.jspdf && global.jspdf.jsPDF;
    if (!jsPDF) throw new Error('PDF 库未加载，请检查网络后刷新重试');
    if (!pages || !pages.length) throw new Error('没有可导出的页面');
    const first = pages[0];
    const doc = new jsPDF({
      unit: 'pt', format: [P(first.wmm), P(first.hmm)],
      orientation: first.wmm > first.hmm ? 'landscape' : 'portrait',
    });
    for (let i = 0; i < pages.length; i++) {
      const pg = pages[i];
      if (i > 0) doc.addPage([P(pg.wmm), P(pg.hmm)], pg.wmm > pg.hmm ? 'landscape' : 'portrait');
      const canvas = await rasterizeSvgPage(pg, pickDpi(pg.wmm, pg.hmm));
      doc.addImage(canvas.toDataURL('image/png'), 'PNG', 0, 0, P(pg.wmm), P(pg.hmm), undefined, 'FAST');
    }
    doc.save(autoName('卡纸模板'));
    return doc;
  }

  global.CardExport = { exportPdf, buildPdf, exportSvgPdf, legendFor, buildListPages, buildPngPages, PNG_DPI };
})(window);
