/* 用 jsPDF 生成 1:1 的 A4 PDF。内部坐标是 mm，PDF 用 pt 绘制。 */
(function (global) {
  'use strict';
  const PT_PER_MM = 72 / 25.4;
  const P = mm => mm * PT_PER_MM;

  function fmtInUnit(mmValue, unit) {
    const v = unit === 'mm' ? mmValue : mmValue / 10;
    return String(Math.round(v * 10) / 10);
  }

  /* ---------------- 空白处零件清单 ---------------- */
  const LEGEND_FONT = '"Microsoft YaHei", "PingFang SC", "Hiragino Sans GB", "Noto Sans SC", sans-serif';

  function foldBrief(p) {
    const f = p && p.folds;
    if (!f) return '';
    const bits = [];
    if (f.vert.length) bits.push('竖' + f.vert.length);
    if (f.horiz.length) bits.push('横' + f.horiz.length);
    if (f.diag) bits.push('对角');
    return bits.join('·');
  }

  /** 镂空/切口摘要，如 “镂6·切6”。 */
  function cutBrief(p) {
    if (!p || !p.cutsSpec || !window.CardParse) return '';
    return window.CardParse.cutBrief(p.cutsSpec, p.wmm, p.hmm);
  }

  /** 折痕 + 开孔摘要。 */
  function cutFoldBrief(p) {
    return [foldBrief(p), cutBrief(p)].filter(Boolean).join('·');
  }

  /** 标号：机关名（没名字用机关号）-行号。 */
  function partLabel(p) {
    if (!p || !(p.mech > 0) || !(p.no > 0)) return '';
    const nm = String(p.mechName || '').trim();
    return (nm || p.mech) + '-' + p.no;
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
    const dimOf = p => fmtInUnit(p.wmm, unit) + '×' + fmtInUnit(p.hmm, unit) + unit;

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
    const COL = { label: 16, name: 40, dim: 98, qty: 128, fold: 142, group: 171 };
    const W = { label: 23, name: 56, dim: 28, qty: 13, fold: 27, group: 24 };
    const lineH = 5.6;
    const pages = [];
    let page = null, y = 0;

    const newPage = cont => {
      page = { lines: [] };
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
        const dim = fmtInUnit(p.wmm, unit) + '×' + fmtInUnit(p.hmm, unit) + unit;
        page.lines.push({ text: fit(partLabel(p) || '—', W.label, 3.2), x: COL.label, y, size: 3.2, color: '#2b3442' });
        page.lines.push({ text: fit(p.name || '—', W.name, 3.2), x: COL.name, y, size: 3.2, color: '#3f4a5a' });
        page.lines.push({ text: dim, x: COL.dim, y, size: 3.2, color: '#3f4a5a' });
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
    const cv = document.createElement('canvas');
    cv.width = Math.round(210 * scale);
    cv.height = Math.round(297 * scale);
    const ctx = cv.getContext('2d');
    ctx.fillStyle = '#fff';
    ctx.fillRect(0, 0, cv.width, cv.height);
    ctx.textBaseline = 'alphabetic';
    for (const ln of lp.lines) {
      ctx.font = (ln.bold ? '600 ' : '') + (ln.size * scale).toFixed(1) + 'px ' + LEGEND_FONT;
      ctx.fillStyle = ln.color || '#3f4a5a';
      ctx.fillText(ln.text, ln.x * scale, ln.y * scale);
    }
    doc.addImage(cv.toDataURL('image/png'), 'PNG', 0, 0, P(210), P(297), undefined, 'FAST');
  }

  /** 自动文件名：前缀-年月日-时分秒.pdf，避免多次导出重名覆盖。 */
  function autoName(prefix) {
    const d = new Date();
    const p = n => String(n).padStart(2, '0');
    return `${prefix}-${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}` +
      `-${p(d.getHours())}${p(d.getMinutes())}${p(d.getSeconds())}.pdf`;
  }

  function drawFolds(doc, it) {
    const p = it.ref;
    const f = p && p.folds;
    if (!f || p.shape === 'circle' || !(p.wmm > 0) || !(p.hmm > 0)) return;
    const W = p.wmm, H = p.hmm;
    const map = it.rotated
      ? (u, v) => [it.x + (H - v), it.y + u]
      : (u, v) => [it.x + u, it.y + v];
    doc.setDrawColor(70, 76, 88);
    doc.setLineWidth(P(0.18));
    doc.setLineDashPattern([P(2.2), P(1.8)], 0);
    const line = (u1, v1, u2, v2) => {
      const a = map(u1, v1), b = map(u2, v2);
      doc.line(P(a[0]), P(a[1]), P(b[0]), P(b[1]));
    };
    for (const c of f.vert) line(c, 0, c, H);
    for (const c of f.horiz) line(0, c, W, c);
    if (f.diag) line(0, 0, W, H);
    doc.setLineDashPattern([], 0);
    doc.setDrawColor(30, 30, 30);
  }

  /** 镂空（白色挖空）和切口（沿边往里切的细线，不挖穿）。 */
  function drawCuts(doc, it) {
    const p = it.ref;
    if (!p || !p.cutsSpec || p.shape === 'circle' || !(p.wmm > 0) || !(p.hmm > 0) || !window.CardParse) return;
    const g = window.CardParse.buildCuts(p.cutsSpec, p.wmm, p.hmm);
    if (!g.holes.length && !g.slots.length) return;
    const W = p.wmm, H = p.hmm;
    const map = it.rotated
      ? (u, v) => [it.x + (H - v), it.y + u]
      : (u, v) => [it.x + u, it.y + v];
    doc.setDrawColor(30, 30, 30);
    doc.setLineWidth(P(0.2));
    doc.setFillColor(255, 255, 255);

    const rectFill = (x, y, w, h, mode) => {
      const a = map(x, y), b = map(x + w, y + h);
      doc.rect(P(Math.min(a[0], b[0])), P(Math.min(a[1], b[1])),
        P(Math.abs(b[0] - a[0])), P(Math.abs(b[1] - a[1])), mode || 'FD');
    };
    for (const h of g.holes) rectFill(h.x, h.y, h.w, h.h);

    const seg = (u1, v1, u2, v2) => {
      const a = map(u1, v1), b = map(u2, v2);
      doc.line(P(a[0]), P(a[1]), P(b[0]), P(b[1]));
    };
    for (const sl of g.slots) {
      const o = sl.offset, d = sl.depth, m = sl.mouth || 0;
      const half = m / 2;
      if (m > 0.25) {
        if (sl.side === 'left') {
          seg(0, o - half, d, o - half); seg(d, o - half, d, o + half); seg(d, o + half, 0, o + half);
        } else if (sl.side === 'right') {
          seg(W, o - half, W - d, o - half); seg(W - d, o - half, W - d, o + half); seg(W - d, o + half, W, o + half);
        } else if (sl.side === 'top') {
          seg(o - half, 0, o - half, d); seg(o - half, d, o + half, d); seg(o + half, d, o + half, 0);
        } else {
          seg(o - half, H, o - half, H - d); seg(o - half, H - d, o + half, H - d); seg(o + half, H - d, o + half, H);
        }
      } else if (sl.side === 'left') seg(0, o, d, o);
      else if (sl.side === 'right') seg(W, o, W - d, o);
      else if (sl.side === 'top') seg(o, 0, o, d);
      else seg(o, H, o, H - d);
    }
  }

  function drawPart(doc, it, opts, skipOuter) {
    const p = it.ref;
    if (p.shape === 'circle') {
      doc.circle(P(it.x + it.w / 2), P(it.y + it.h / 2), P(it.w / 2), 'S');
    } else if (p.shape === 'rounded') {
      const rad = Math.min(p.radius || 0, it.w / 2, it.h / 2);
      doc.roundedRect(P(it.x), P(it.y), P(it.w), P(it.h), P(rad), P(rad), 'S');
    } else {
      doc.rect(P(it.x), P(it.y), P(it.w), P(it.h), 'S');
    }
    drawFolds(doc, it);
    drawCuts(doc, it);
    if (skipOuter) return;

    // 标号和尺寸都放在零件外侧左上角，同一行排开
    let tx = it.x + 0.6;
    const ty = it.y - 1.1;
    const lb = opts.showPartNo ? partLabel(p) : '';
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
      doc.text(fmtInUnit(it.w, opts.unit) + 'x' + fmtInUnit(it.h, opts.unit), P(tx), P(ty));
    }
    doc.setTextColor(30, 30, 30);
  }

  /** 标号里有中文时，jsPDF 内置字体印不出来，整页标号用 Canvas 画一张透明叠图。 */
  function hasCjkLabels(pg, opts) {
    if (!opts.showPartNo) return false;
    return pg.items.some(it => {
      const lb = partLabel(it.ref);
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
      const lb = partLabel(p);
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
        ctx.fillText(fmtInUnit(it.w, opts.unit) + 'x' + fmtInUnit(it.h, opts.unit), x, y);
      }
    }
    doc.addImage(cv.toDataURL('image/png'), 'PNG', 0, 0, P(pw), P(ph), undefined, 'FAST');
  }

  function drawRuler(doc, margin, pageH) {
    const y = pageH - margin / 2;
    doc.setDrawColor(40, 40, 40);
    doc.setLineWidth(P(0.18));
    doc.line(P(margin), P(y), P(margin + 100), P(y));
    for (let i = 0; i <= 10; i++) {
      const xx = margin + i * 10;
      const len = i % 5 === 0 ? 2.2 : 1.4;
      doc.line(P(xx), P(y), P(xx), P(y + len));
    }
    doc.setFontSize(6);
    doc.setTextColor(60, 60, 60);
    doc.text('0', P(margin), P(y - 1.2));
    doc.text('50', P(margin + 50), P(y - 1.2), { align: 'center' });
    doc.text('100 mm', P(margin + 100), P(y - 1.2), { align: 'center' });
  }

  /**
   * 构建 PDF 文档并返回 jsPDF 实例（不触发下载）。
   * @param {Object} layout CardPacker.layout 的返回值
   * @param {Object} opts { pageW, pageH, margin, showLabels, showPartNo, showInfo, showList, parts, unit }
   */
  function buildPdf(layout, opts) {
    const jsPDF = global.jspdf && global.jspdf.jsPDF;
    if (!jsPDF) throw new Error('PDF 库未加载，请检查网络后刷新重试');
    if (!layout || !layout.pages.length) throw new Error('没有可导出的页面');

    const doc = new jsPDF({ unit: 'pt', format: 'a4', orientation: 'portrait' });
    const pageW = opts.pageW, pageH = opts.pageH, margin = opts.margin;
    const listPages = opts.showList ? buildListPages(opts.parts || [], opts) : [];
    const totalPages = layout.pages.length + listPages.length;

    // 多份时按出现顺序编号（英文字体不能印中文份名，用 Set 1/2… 标在页脚）
    const groupOrder = [];
    for (const pg of layout.pages) {
      const g = pg.group || '';
      if (g && !groupOrder.includes(g)) groupOrder.push(g);
    }

    layout.pages.forEach((pg, idx) => {
      if (idx > 0) doc.addPage('a4', 'portrait');
      doc.setDrawColor(30, 30, 30);
      doc.setLineWidth(P(0.22));
      const overlay = hasCjkLabels(pg, opts);
      for (const it of pg.items) drawPart(doc, it, opts, overlay);
      if (overlay) drawLabelOverlay(doc, pg, opts);
      if (opts.showInfo) {
        const lg = legendFor(pg, opts);
        if (lg) drawLegend(doc, lg);
      }
      drawRuler(doc, margin, pageH);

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
      doc.addPage('a4', 'portrait');
      drawListPage(doc, lp);
    }
    return doc;
  }

  function exportPdf(layout, opts) {
    const doc = buildPdf(layout, opts);
    doc.save((opts && opts.fileName) || autoName('卡纸A4'));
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
      img.onerror = () => reject(new Error('SVG 渲染失败，请检查代码是否完整'));
      img.src = src;
    });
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
    const img = await loadImage('data:image/svg+xml;charset=utf-8,' + encodeURIComponent(str));
    const canvas = document.createElement('canvas');
    canvas.width = wpx;
    canvas.height = hpx;
    const ctx = canvas.getContext('2d');
    ctx.fillStyle = '#fff';
    ctx.fillRect(0, 0, wpx, hpx);
    ctx.drawImage(img, 0, 0, wpx, hpx);
    return canvas;
  }

  /**
   * 把 SVG 模板页按原尺寸（1:1）画进 A4 PDF，每段 SVG 一页。
   * @param {Array} pages [{ svg, wmm, hmm }]
   */
  async function exportSvgPdf(pages) {
    const jsPDF = global.jspdf && global.jspdf.jsPDF;
    if (!jsPDF) throw new Error('PDF 库未加载，请检查网络后刷新重试');
    if (!pages || !pages.length) throw new Error('没有可导出的页面');
    const doc = new jsPDF({ unit: 'pt', format: 'a4', orientation: 'portrait' });
    for (let i = 0; i < pages.length; i++) {
      const pg = pages[i];
      if (i > 0) doc.addPage('a4', 'portrait');
      const canvas = await rasterizeSvgPage(pg, pickDpi(pg.wmm, pg.hmm));
      doc.addImage(canvas.toDataURL('image/png'), 'PNG', 0, 0, P(pg.wmm), P(pg.hmm), undefined, 'FAST');
    }
    doc.save(autoName('卡纸模板'));
    return doc;
  }

  global.CardExport = { exportPdf, buildPdf, exportSvgPdf, legendFor, buildListPages };
})(window);
