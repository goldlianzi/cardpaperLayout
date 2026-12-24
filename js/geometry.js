/* 零件内部元素的统一数据与几何。所有坐标均为零件本地 mm，左上角为原点。 */
(function (global) {
  'use strict';
  let featureSeq = 1;
  const r1 = v => Math.round((Number(v) || 0) * 10) / 10;
  const r2 = v => Math.round((Number(v) || 0) * 100) / 100;
  const clone = value => JSON.parse(JSON.stringify(value));
  const BG_SCALE_MIN = 0.1, BG_SCALE_MAX = 4;
  function clampBgScale(v) {
    const n = Number(v);
    if (!isFinite(n) || n <= 0) return 1;
    return Math.max(BG_SCALE_MIN, Math.min(BG_SCALE_MAX, n));
  }

  function newId() { return 'f' + (featureSeq++) + '_' + Date.now().toString(36); }
  function makeFeature(type, values) {
    return Object.assign({ id: newId(), type }, values || {});
  }

  /**
   * 第一版规范模型：part.features = [
   *   { id, type:'fold', dir:'v'|'h'|'diag', pos },
   *   { id, type:'rectHole'|'rectLine', x, y, w, h },
   *   { id, type:'slot', side, offset, depth, mouth, kind },
   *   { id, type:'line', dir:'v'|'h'|'diag', pos },
   *   { id, type:'curve', points:[{x,y}, ...] },
   *   { id, type:'ring'|'roundHole', x, y, d },
   *   { id, type:'point', x, y }
   * ]。旧 folds/cutsSpec/decor 只在首次读取时转换，不再作为第二份编辑状态。
   */
  function ensureFeatures(p) {
    if (!p) return [];
    if (Array.isArray(p.features)) return p.features;
    const out = [];
    const W = Number(p.wmm) || 0, H = Number(p.hmm) || 0;
    const f = p.folds;
    if (f) {
      for (const pos of (f.vert || [])) out.push(makeFeature('fold', { dir: 'v', pos: r1(pos) }));
      for (const pos of (f.horiz || [])) out.push(makeFeature('fold', { dir: 'h', pos: r1(pos) }));
      if (f.diag) out.push(makeFeature('fold', { dir: 'diag', pos: 0 }));
    }
    if (p.cutsSpec && global.CardParse && W > 0 && H > 0) {
      const cuts = global.CardParse.buildCuts(p.cutsSpec, W, H);
      for (const h of cuts.holes) out.push(makeFeature('rectHole', { x: h.x, y: h.y, w: h.w, h: h.h }));
      for (const s of cuts.slots) out.push(makeFeature('slot', {
        side: s.side, offset: s.offset, depth: s.depth, mouth: s.mouth || 0, kind: s.kind || '卡',
      }));
    }
    const d = p.decor;
    if (d) {
      for (const ln of (d.lines || [])) out.push(makeFeature('line', { dir: ln.dir, pos: ln.pos }));
      for (const ring of (d.rings || [])) out.push(makeFeature('ring', { x: ring.x, y: ring.y, d: ring.d }));
      for (const hole of (d.roundHoles || [])) out.push(makeFeature('roundHole', { x: hole.x, y: hole.y, d: hole.d }));
      for (const pt of (d.points || [])) out.push(makeFeature('point', { x: pt.x, y: pt.y }));
    }
    p.features = out;
    return out;
  }

  function cloneFeatures(features) {
    return (features || []).map(f => {
      const copy = clone(f);
      copy.id = newId();
      return copy;
    });
  }

  /** 把卡口/切口转成线段；预览、编辑器和 PDF 共用，避免三处路径不一致。 */
  function slotSegments(s, W, H) {
    const o = Number(s.offset) || 0, d = Number(s.depth) || 0, m = Number(s.mouth) || 0;
    const half = m / 2, lines = [];
    const seg = (x1, y1, x2, y2) => lines.push({ x1, y1, x2, y2 });
    if (m > 0.25) {
      if (s.side === 'left') { seg(0, o - half, d, o - half); seg(d, o - half, d, o + half); seg(d, o + half, 0, o + half); }
      else if (s.side === 'right') { seg(W, o - half, W - d, o - half); seg(W - d, o - half, W - d, o + half); seg(W - d, o + half, W, o + half); }
      else if (s.side === 'top') { seg(o - half, 0, o - half, d); seg(o - half, d, o + half, d); seg(o + half, d, o + half, 0); }
      else { seg(o - half, H, o - half, H - d); seg(o - half, H - d, o + half, H - d); seg(o + half, H - d, o + half, H); }
    } else if (s.side === 'left') seg(0, o, d, o);
    else if (s.side === 'right') seg(W, o, W - d, o);
    else if (s.side === 'top') seg(o, 0, o, d);
    else seg(o, H, o, H - d);
    return lines;
  }

  /** 曲线与直线共用：优先读取两端点 points，没有时兼容旧的整宽折痕/定位线。 */
  function segmentPoints(f) {
    if (!f || !Array.isArray(f.points) || f.points.length < 2) return null;
    const a = curvePoints([f.points[0]])[0], b = curvePoints([f.points[1]])[0];
    return a && b ? [a, b] : null;
  }

  /** 两端点曲线的弦长、中点、法线和二次贝塞尔控制点。bend 是曲线中点相对弦中点的有符号偏移（mm）。 */
  function curveInfo(points, bend) {
    const pts = curvePoints(points);
    if (pts.length !== 2) return null;
    const a = pts[0], b = pts[1];
    const dx = b.x - a.x, dy = b.y - a.y, len = Math.hypot(dx, dy);
    const nx = len > 1e-6 ? -dy / len : 0, ny = len > 1e-6 ? dx / len : 0;
    const mx = (a.x + b.x) / 2, my = (a.y + b.y) / 2;
    const off = Number(bend) || 0;
    return {
      a, b, len, nx, ny, mx, my, bend: off,
      midX: mx + nx * off, midY: my + ny * off,
      cx: mx + nx * off * 2, cy: my + ny * off * 2,
    };
  }

  /** 曲线：两端点 + 曲度是二次贝塞尔；旧版手绘多点按 Catmull-Rom 样条平滑。 */
  function curvePoints(points) {
    return (Array.isArray(points) ? points : [])
      .filter(pt => pt && isFinite(pt.x) && isFinite(pt.y))
      .map(pt => ({ x: Number(pt.x), y: Number(pt.y) }));
  }
  function curvePathD(points, bend) {
    const pts = curvePoints(points);
    if (!pts.length) return '';
    let d = `M ${r2(pts[0].x)} ${r2(pts[0].y)}`;
    if (pts.length === 1) return d;
    if (pts.length === 2) {
      const info = curveInfo(pts, bend);
      if (!info || info.len <= 1e-6) return d + ` L ${r2(pts[1].x)} ${r2(pts[1].y)}`;
      if (Math.abs(info.bend) < 1e-6) return d + ` L ${r2(pts[1].x)} ${r2(pts[1].y)}`;
      return d + ` Q ${r2(info.cx)} ${r2(info.cy)} ${r2(pts[1].x)} ${r2(pts[1].y)}`;
    }
    for (let i = 0; i < pts.length - 1; i++) {
      const p0 = pts[i - 1] || pts[i], p1 = pts[i], p2 = pts[i + 1], p3 = pts[i + 2] || p2;
      const c1x = p1.x + (p2.x - p0.x) / 6, c1y = p1.y + (p2.y - p0.y) / 6;
      const c2x = p2.x - (p3.x - p1.x) / 6, c2y = p2.y - (p3.y - p1.y) / 6;
      d += ` C ${r2(c1x)} ${r2(c1y)} ${r2(c2x)} ${r2(c2y)} ${r2(p2.x)} ${r2(p2.y)}`;
    }
    return d;
  }
  function sampleCurve(points, steps, bend) {
    const pts = curvePoints(points);
    const n = Math.max(1, Math.min(24, Math.round(Number(steps) || 6)));
    if (pts.length === 2) {
      const info = curveInfo(pts, bend);
      if (!info || info.len <= 1e-6 || Math.abs(info.bend) < 1e-6) return pts;
      const out = [];
      for (let i = 0; i <= n; i++) {
        const t = i / n, u = 1 - t;
        out.push({
          x: u * u * info.a.x + 2 * u * t * info.cx + t * t * info.b.x,
          y: u * u * info.a.y + 2 * u * t * info.cy + t * t * info.b.y,
        });
      }
      return out;
    }
    if (pts.length < 3) return pts;
    const out = [];
    for (let i = 0; i < pts.length - 1; i++) {
      const p0 = pts[i - 1] || pts[i], p1 = pts[i], p2 = pts[i + 1], p3 = pts[i + 2] || p2;
      for (let j = 0; j < n; j++) {
        const t = j / n, t2 = t * t, t3 = t2 * t;
        out.push({
          x: 0.5 * (2 * p1.x + (-p0.x + p2.x) * t + (2 * p0.x - 5 * p1.x + 4 * p2.x - p3.x) * t2 + (-p0.x + 3 * p1.x - 3 * p2.x + p3.x) * t3),
          y: 0.5 * (2 * p1.y + (-p0.y + p2.y) * t + (2 * p0.y - 5 * p1.y + 4 * p2.y - p3.y) * t2 + (-p0.y + 3 * p1.y - 3 * p2.y + p3.y) * t3),
        });
      }
    }
    out.push(pts[pts.length - 1]);
    return out;
  }

  /** 统一几何输出；镂空（roundHole/rectHole）是白色挖空，非镂空（ring/rectLine）只画轮廓线，slot 是沿边切入的线。 */
  function geometry(p) {
    const W = Number(p && p.wmm) || 0, H = Number(p && p.hmm) || 0;
    const g = { folds: [], holes: [], slots: [], lines: [], rings: [], rectLines: [], curves: [], points: [] };
    if (!(W > 0 && H > 0)) return g;
    for (const f of ensureFeatures(p)) {
      if (f.type === 'fold' && p.shape !== 'circle') {
        const seg = segmentPoints(f);
        if (seg) g.folds.push({ x1: seg[0].x, y1: seg[0].y, x2: seg[1].x, y2: seg[1].y });
        else if (f.dir === 'h') g.folds.push({ x1: 0, y1: f.pos, x2: W, y2: f.pos });
        else if (f.dir === 'diag') g.folds.push({ x1: 0, y1: 0, x2: W, y2: H });
        else g.folds.push({ x1: f.pos, y1: 0, x2: f.pos, y2: H });
      } else if (f.type === 'line') {
        const seg = segmentPoints(f);
        if (seg) g.lines.push({ x1: seg[0].x, y1: seg[0].y, x2: seg[1].x, y2: seg[1].y });
        else if (f.dir === 'h') g.lines.push({ x1: 0, y1: f.pos, x2: W, y2: f.pos });
        else if (f.dir === 'diag') g.lines.push({ x1: 0, y1: 0, x2: W, y2: H });
        else g.lines.push({ x1: f.pos, y1: 0, x2: f.pos, y2: H });
      } else if (f.type === 'curve') {
        const pts = curvePoints(f.points);
        if (pts.length >= 2) g.curves.push({ points: pts, bend: Number(f.bend) || 0 });
      } else if (f.type === 'roundHole') {
        g.holes.push({ shape: 'circle', x: f.x, y: f.y, d: f.d });
      } else if (f.type === 'rectHole') {
        g.holes.push({ shape: 'rect', x: f.x, y: f.y, w: f.w, h: f.h });
      } else if (f.type === 'rectLine') {
        g.rectLines.push({ x: f.x, y: f.y, w: f.w, h: f.h });
      } else if (f.type === 'ring') {
        g.rings.push({ x: f.x, y: f.y, d: f.d });
      } else if (f.type === 'point') {
        g.points.push({ x: f.x, y: f.y });
      } else if (f.type === 'slot') {
        g.slots.push({ feature: f, segments: slotSegments(f, W, H) });
      }
    }
    return g;
  }

  /** 第 index 块的有效背景：逐块覆盖只替换背景字段，外形和内部元素仍共用。 */
  function backgroundFor(p, index) {
    const own = p && p.bgMode === 'each' && p.bgInstances && p.bgInstances[index];
    return own ? Object.assign({}, p, own) : p;
  }

  /** 背景旋转固定为 90° 的倍数，避免项目文件里出现任意角度造成预览/PDF 不一致。 */
  function normalizeBgRotation(v) {
    const n = Math.round((Number(v) || 0) / 90) * 90;
    return ((n % 360) + 360) % 360;
  }

  /** 与 Office 类似的非破坏性图片效果：亮度、对比度为 -50%～+50%，黑白为 0/100%。 */
  function backgroundFilter(p) {
    const bright = Math.max(-50, Math.min(50, Math.round(Number(p && p.bgBrightness) || 0)));
    const contrast = Math.max(-50, Math.min(50, Math.round(Number(p && p.bgContrast) || 0)));
    const bits = [];
    if (bright) bits.push(`brightness(${100 + bright}%)`);
    if (contrast) bits.push(`contrast(${100 + contrast}%)`);
    if (p && p.bgGray) bits.push('grayscale(100%)');
    return bits.join(' ');
  }

  /** 背景图片的归一化裁剪框（相对完整原图，x/y/w/h 都在 0–1 之间）；没裁剪或无效时返回 null。 */
  function normalizeBgCrop(c) {
    if (!c || typeof c !== 'object') return null;
    const x = Number(c.x), y = Number(c.y), w = Number(c.w), h = Number(c.h);
    if (![x, y, w, h].every(v => isFinite(v))) return null;
    const r4 = v => Math.round(v * 10000) / 10000;
    const nx = r4(Math.max(0, Math.min(1, x)));
    const ny = r4(Math.max(0, Math.min(1, y)));
    const nw = Math.min(r4(Math.max(0, w)), r4(1 - nx));
    const nh = Math.min(r4(Math.max(0, h)), r4(1 - ny));
    if (!(nw >= 0.02 && nh >= 0.02)) return null;
    if (nx <= 0.0001 && ny <= 0.0001 && nw >= 0.9999 && nh >= 0.9999) return null;
    return { x: nx, y: ny, w: nw, h: nh };
  }

  /**
   * 背景图片的完整绘制信息（零件本地 mm）。
   * box 是旋转后的外接框，用于虚线边界和位置约束；drawBox 是旋转/翻转前的图片框。
   * bgX/bgY 是图片中心相对零件中心的偏移，bgCrop 是相对完整原图的归一化裁剪框；
   * src/srcFull 是裁剪后在原图坐标系里的取图区域（供 PDF 栅格化用），滤镜不修改原图数据。
   */
  function backgroundRender(p) {
    const W = Number(p.wmm) || 0, H = Number(p.hmm) || 0;
    const sw = Number(p.bgImageW) > 0 ? Number(p.bgImageW) : W;
    const sh = Number(p.bgImageH) > 0 ? Number(p.bgImageH) : H;
    const angle = normalizeBgRotation(p.bgRotate);
    const flipH = !!p.bgFlipH, flipV = !!p.bgFlipV;
    const filter = backgroundFilter(p);
    const crop = normalizeBgCrop(p.bgCrop);
    const srcFull = { w: sw, h: sh };
    const src = crop
      ? { x: sw * crop.x, y: sh * crop.y, w: sw * crop.w, h: sh * crop.h }
      : { x: 0, y: 0, w: sw, h: sh };
    if (!(W > 0 && H > 0 && sw > 0 && sh > 0)) {
      const empty = { x: 0, y: 0, w: 0, h: 0 };
      return { box: empty, drawBox: empty, cx: W / 2, cy: H / 2, angle, flipH, flipV, filter, transform: '', src, srcFull, cropped: !!crop, scale: 1 };
    }
    const turned = angle === 90 || angle === 270;
    const fw = turned ? src.h : src.w, fh = turned ? src.w : src.h;
    const base = p.bgFit === 'contain' ? Math.min(W / fw, H / fh) : Math.max(W / fw, H / fh);
    const scale = base * clampBgScale(p.bgScale);
    const dw = src.w * scale, dh = src.h * scale, bw = fw * scale, bh = fh * scale;
    const cx = W / 2 + (Number(p.bgX) || 0), cy = H / 2 + (Number(p.bgY) || 0);
    const box = { x: cx - bw / 2, y: cy - bh / 2, w: bw, h: bh };
    const drawBox = { x: cx - dw / 2, y: cy - dh / 2, w: dw, h: dh };
    const transform = (angle || flipH || flipV)
      ? `translate(${r2(cx)} ${r2(cy)}) rotate(${angle}) scale(${flipH ? -1 : 1} ${flipV ? -1 : 1}) translate(${r2(-cx)} ${r2(-cy)})`
      : '';
    return { box, drawBox, cx, cy, angle, flipH, flipV, filter, transform, src, srcFull, cropped: !!crop, scale };
  }

  /** 背景图片旋转后的实际外接框。 */
  function backgroundBox(p) { return backgroundRender(p).box; }

  /** 图片在零件内实际看得见的区域（外接框 ∩ 零件外框），裁剪框只能在这个范围内调整。 */
  function backgroundVisibleBounds(p) {
    const W = Number(p.wmm) || 0, H = Number(p.hmm) || 0;
    const box = backgroundBox(p);
    const x1 = Math.max(0, box.x), y1 = Math.max(0, box.y);
    const x2 = Math.min(W, box.x + box.w), y2 = Math.min(H, box.y + box.h);
    if (!(x2 - x1 > 1 && y2 - y1 > 1)) return null;
    return { x: x1, y: y1, w: x2 - x1, h: y2 - y1 };
  }

  /** 零件本地 mm 坐标 → 完整原图归一化坐标（已考虑当前裁剪、缩放平移、旋转和翻转）。 */
  function backgroundLocalToImage(p, lx, ly) {
    const r = backgroundRender(p);
    if (!(r.drawBox.w > 0 && r.drawBox.h > 0)) return null;
    const rad = -r.angle * Math.PI / 180;
    const cos = Math.round(Math.cos(rad)), sin = Math.round(Math.sin(rad));
    const dx = lx - r.cx, dy = ly - r.cy;
    let rx = dx * cos - dy * sin, ry = dx * sin + dy * cos;
    if (r.flipH) rx = -rx;
    if (r.flipV) ry = -ry;
    const u = rx / r.drawBox.w + 0.5, v = ry / r.drawBox.h + 0.5;
    const crop = normalizeBgCrop(p.bgCrop);
    const cx = crop ? crop.x : 0, cy = crop ? crop.y : 0, cw = crop ? crop.w : 1, ch = crop ? crop.h : 1;
    return { x: cx + u * cw, y: cy + v * ch };
  }

  /** 背景图片的 SVG 片段（不含零件外轮廓裁切）：未裁剪时直接画 <image>，裁剪后嵌套 <svg> 的 viewBox 只取原图的裁剪区域。 */
  function backgroundImageSvg(p, attrs) {
    const render = backgroundRender(p), box = render.drawBox, src = render.src;
    const href = String(p.bgImage || '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/"/g, '&quot;');
    const extra = attrs ? ' ' + attrs : '';
    const tf = render.transform ? ` transform="${render.transform}"` : '';
    const style = render.filter ? ` style="filter:${render.filter}"` : '';
    if (!render.cropped) {
      return `<image${extra} href="${href}" x="${r2(box.x)}" y="${r2(box.y)}" width="${r2(box.w)}" height="${r2(box.h)}"${tf}${style}/>`;
    }
    return `<g${tf}><svg${extra} x="${r2(box.x)}" y="${r2(box.y)}" width="${r2(box.w)}" height="${r2(box.h)}" viewBox="${r2(src.x)} ${r2(src.y)} ${r2(src.w)} ${r2(src.h)}" preserveAspectRatio="none"><image href="${href}" x="0" y="0" width="${r2(render.srcFull.w)}" height="${r2(render.srcFull.h)}"${style}/></svg></g>`;
  }

  /** 自由裁剪：允许图片任意留边或裁掉某一边，只避免把图片完全拖出零件。 */
  function clampBackground(p) {
    const box = backgroundBox(Object.assign({}, p, { bgX: 0, bgY: 0 }));
    const W = Number(p.wmm) || 0, H = Number(p.hmm) || 0;
    const keepX = Math.min(1, box.w / 2), keepY = Math.min(1, box.h / 2);
    const lx = Math.max(0, (W + box.w) / 2 - keepX);
    const ly = Math.max(0, (H + box.h) / 2 - keepY);
    const round = v => Math.round(v * 100) / 100;
    p.bgX = round(Math.max(-lx, Math.min(lx, Number(p.bgX) || 0)));
    p.bgY = round(Math.max(-ly, Math.min(ly, Number(p.bgY) || 0)));
  }

  /**
   * 数量或单块删除时，从所选块开始删除，其余块连同逐块背景依次前移。
   * plan 基于删除前的块数和所选位置计算，供“先确认再应用”和实际应用共用。
   */
  function planQuantityBackgrounds(p, fromQty, toQty, selectedIndex) {
    const from = Math.max(0, Math.min(500, Math.round(Number(fromQty) || 0)));
    const to = Math.max(0, Math.min(500, Math.round(Number(toQty) || 0)));
    const removeCount = Math.max(0, from - to);
    const remainingOriginal = Array.from({ length: from }, (_, i) => i);
    let pos = Math.max(0, Math.min(Math.max(0, from - 1), Math.round(Number(selectedIndex) || 0)));
    const removed = [];
    for (let n = 0; n < removeCount; n++) {
      const at = Math.min(pos, remainingOriginal.length - 1);
      if (at < 0) break;
      removed.push(remainingOriginal.splice(at, 1)[0]);
    }
    const own = p && p.bgInstances && typeof p.bgInstances === 'object' ? p.bgInstances : null;
    const customRemoved = own
      ? removed.filter(i => Object.prototype.hasOwnProperty.call(own, i))
      : [];
    const selected = to > from
      ? Math.max(0, Math.min(Math.max(0, to - 1), Math.round(Number(selectedIndex) || 0)))
      : Math.max(0, Math.min(Math.max(0, remainingOriginal.length - 1), pos));
    return {
      fromQty: from, toQty: to, removeCount,
      removed, removedSorted: removed.slice().sort((a, b) => a - b),
      customRemoved: customRemoved.slice().sort((a, b) => a - b),
      remainingOriginal, selectedIndex: selected,
    };
  }

  function applyQuantityBackgrounds(p, fromQty, toQty, selectedIndex, plan) {
    if (!p) return null;
    const from = Math.max(0, Math.min(500, Math.round(Number(fromQty) || 0)));
    const to = Math.max(0, Math.min(500, Math.round(Number(toQty) || 0)));
    const chosen = plan || planQuantityBackgrounds(p, from, to, selectedIndex);
    if (to >= from) {
      // 增加或保持数量：不移动已有逐块背景，保留历史上暂存的覆盖项。
      p.qty = to;
      p.bgSelected = Math.max(0, Math.min(Math.max(0, to - 1), Math.round(Number(selectedIndex) || 0)));
      return chosen;
    }
    if (p.bgInstances && typeof p.bgInstances === 'object') {
      const next = {};
      for (const key of Object.keys(p.bgInstances)) {
        const oldIndex = Number(key);
        if (!Number.isInteger(oldIndex)) continue;
        const newIndex = chosen.remainingOriginal.indexOf(oldIndex);
        if (newIndex >= 0) next[newIndex] = p.bgInstances[key];
      }
      p.bgInstances = next;
    }
    p.qty = to;
    p.bgSelected = chosen.selectedIndex;
    return chosen;
  }

  const FEATURE_NAMES = {
    fold: '直线', rectHole: '矩形', rectLine: '矩形', slot: '卡口', line: '直线',
    ring: '圆形', roundHole: '圆形', curve: '曲线', point: '定位点',
  };
  function featureName(f) { return FEATURE_NAMES[f && f.type] || '元素'; }

  function brief(p) {
    const counts = { vf: 0, hf: 0, diag: 0, rectHole: 0, rectLine: 0, slot: 0, cut: 0, line: 0, ring: 0, roundHole: 0, curve: 0, point: 0 };
    for (const f of ensureFeatures(p)) {
      if (f.type === 'fold') {
        if (f.dir === 'h') counts.hf++;
        else if (f.dir === 'diag') counts.diag++;
        else counts.vf++;
      } else if (f.type === 'slot') {
        if (f.kind === '切') counts.cut++; else counts.slot++;
      } else if (Object.prototype.hasOwnProperty.call(counts, f.type)) counts[f.type]++;
    }
    const bits = [];
    if (counts.vf) bits.push('竖' + counts.vf);
    if (counts.hf) bits.push('横' + counts.hf);
    if (counts.diag) bits.push('对角');
    if (counts.rectHole) bits.push('镂空' + counts.rectHole);
    if (counts.rectLine) bits.push('框' + counts.rectLine);
    if (counts.slot) bits.push('卡' + counts.slot);
    if (counts.cut) bits.push('切' + counts.cut);
    if (counts.ring) bits.push('环' + counts.ring);
    if (counts.roundHole) bits.push('孔' + counts.roundHole);
    if (counts.line) bits.push('线' + counts.line);
    if (counts.curve) bits.push('曲' + counts.curve);
    if (counts.point) bits.push('点' + counts.point);
    return bits.join('·');
  }

  global.CardGeometry = { ensureFeatures, cloneFeatures, geometry, slotSegments, curveInfo, curvePathD, sampleCurve, makeFeature, newId, featureName, brief, backgroundFor, backgroundBox, backgroundRender, backgroundFilter, normalizeBgRotation, normalizeBgCrop, backgroundVisibleBounds, backgroundLocalToImage, backgroundImageSvg, clampBackground, clampBgScale, planQuantityBackgrounds, applyQuantityBackgrounds, BG_SCALE_MIN, BG_SCALE_MAX, clone };
})(window);
