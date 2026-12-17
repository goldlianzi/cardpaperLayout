/* 尺寸文字解析：从 OCR 文本或手输文字中提取 宽 x 高 (x 数量)。 */
(function (global) {
  'use strict';

  function normalize(text) {
    return String(text || '')
      // 全角数字 -> 半角
      .replace(/[\uFF10-\uFF19]/g, ch => String.fromCharCode(ch.charCodeAt(0) - 0xFEE0))
      // 各种星号/乘号统一为 *（“>”常是把 × 认错）
      .replace(/[＊✱٭∗›»>]/g, '*')
      // 西里尔字母 x 等 -> X
      .replace(/[хХ]/g, 'X')
      .replace(/\u00A0/g, ' ');
  }

  const SEP = '[*xX×✕✖]';
  const SIZE_RE = new RegExp(
    '(\\d+(?:\\.\\d+)?)\\s*' + SEP + '\\s*(\\d+(?:\\.\\d+)?)' +
    '(?:\\s*' + SEP + '\\s*(\\d{1,3}))?'
  );

  /**
   * 解析一段文字中的尺寸与数量。
   * 支持：5*21 X2 / 5×21×2 / 10x15 / 6*8 x10 / 5*6 ...
   * 返回 { w, h, qty } 或 null
   */
  function parseSizeText(raw) {
    const text = normalize(raw);
    const m = text.match(SIZE_RE);
    if (!m) return null;
    const w = parseFloat(m[1]);
    const h = parseFloat(m[2]);
    if (!(w > 0) || !(h > 0)) return null;
    let qty = m[3] ? parseInt(m[3], 10) : 0;
    if (!qty) {
      const zhang = text.match(/(\d{1,3})\s*张/);
      if (zhang) qty = parseInt(zhang[1], 10);
    }
    return { w, h, qty: qty > 0 ? qty : 1 };
  }

  /** 逐行解析多行文字，返回带原文的有效行。 */
  function parseLines(text) {
    return normalize(text)
      .split(/\r?\n/)
      .map(line => {
        const p = parseSizeText(line);
        return p ? { w: p.w, h: p.h, qty: p.qty, raw: line.trim() } : null;
      })
      .filter(Boolean);
  }

  const LABEL_PART_RE = /(\d+(?:\.\d+)?)\s*[*X]\s*(\d+(?:\.\d+)?)\s*(?:[*X]\s*(\d{1,3}))?/g;

  const CN_DIGIT = { 零: 0, 〇: 0, 一: 1, 二: 2, 两: 2, 三: 3, 四: 4, 五: 5, 六: 6, 七: 7, 八: 8, 九: 9 };

  /** 中文数字 → 阿拉伯数字，支持 一 ~ 九十九（含“两”）。 */
  function cnNumber(s) {
    const str = String(s || '').trim();
    if (!str) return 0;
    if (str === '十') return 10;
    const ti = str.indexOf('十');
    if (ti < 0) return CN_DIGIT[str] != null ? CN_DIGIT[str] : 0;
    const tens = ti === 0 ? 1 : (CN_DIGIT[str[ti - 1]] || 0);
    const ones = ti === str.length - 1 ? 0 : (CN_DIGIT[str[ti + 1]] || 0);
    return tens * 10 + ones;
  }

  /**
   * 解析一整块标注文字，可能含多个尺寸（如 OCR 把相邻标注并到一块）。
   * 支持：5*21 X2 / 6*8 X10 / 14*14 / 5x6x2 / 5*6 14*14 ...
   * 返回 [{ w, h, qty }]，无结果返回 []。
   */
  function parseLabelText(raw) {
    let text = normalize(raw).toUpperCase().replace(/[×✕✖]/g, '*');
    // 连写的乘号（“xX”“**”）合并成一个
    text = text.replace(/([*X])(?:\s*[*X])+/g, '$1');
    // 紧凑化 X/星号 与数字之间的空格："X 10" -> "X10"，"6 * 8" -> "6*8"
    text = text.replace(/([*X])\s+(?=\d)/g, '$1');
    const out = [];
    LABEL_PART_RE.lastIndex = 0;
    let m;
    while ((m = LABEL_PART_RE.exec(text)) !== null) {
      const w = parseFloat(m[1]);
      const h = parseFloat(m[2]);
      if (!(w > 0) || !(h > 0)) continue;
      const qty = m[3] ? parseInt(m[3], 10) : 1;
      // 高后面紧跟字母时，只接受单位（cm/mm），像 “1q” 这种多半是识别错
      if (!m[3]) {
        const hEnd = m.index + m[0].lastIndexOf(m[2]) + m[2].length;
        const ch = text.charAt(hEnd);
        if (/[A-Za-z]/.test(ch) && !/[CcMmEeNn]/.test(ch)) continue;
      }
      out.push({ w, h, qty: qty > 0 ? qty : 1 });
    }
    // 没有星号时，容忍 "5 14"、"5 6CM" 这类空格分隔（两组数字，且最多一个带单位）
    if (!out.length) {
      const only = text.replace(/\s+/g, ' ').trim()
        .match(/^(\d+(?:\.\d+)?)\s*(CM|MM|厘米|毫米)?\s+(\d+(?:\.\d+)?)\s*(CM|MM|厘米|毫米)?$/);
      if (only && !(only[2] && only[4])) {
        const w = parseFloat(only[1]);
        const h = parseFloat(only[3]);
        if (w > 0 && h > 0) out.push({ w, h, qty: 1 });
      }
    }
    // “六张 6*7卡纸” 这类中文数量
    if (out.length === 1 && out[0].qty === 1) {
      const m = text.match(/([一二三四五六七八九十两]{1,3})\s*张/);
      const n = m ? cnNumber(m[1]) : 0;
      if (n > 0) out[0].qty = n;
    }
    return out;
  }

  /* ================= 带折痕说明的表格清单 ================= */

  const UNIT_MM = { cm: 10, 厘米: 10, 公分: 10, mm: 1, 毫米: 1 };
  const r1 = v => Math.round(v * 10) / 10;

  /** “5.5 cm / 55mm / 55” → mm；没写单位时按清单当前单位换算。 */
  function lenToMm(value, unit, unitText) {
    const u = (unitText || '').toLowerCase();
    if (UNIT_MM[u]) return value * UNIT_MM[u];
    return unit === 'mm' ? value : value * 10;
  }

  /* ================= 表格“规格”列 ================= */

  const SPEC_UNIT = '(cm|mm|厘米|毫米|公分)';

  /** 去掉规格里的括注，如“矩形 14.85×21cm（A4 半幅）”“1.5×8cm【长度推定】”。 */
  function stripSpecNotes(s) {
    return String(s || '').replace(/[（(【\[][^）)】\]]*[）)】\]]/g, ' ');
  }

  /**
   * 解析表格“规格”单元格，返回 { shape, wmm, hmm, w, h }（w/h 为当前单位下的数值）。
   * 支持：
   * - 矩形 21×29.7cm / 21×29.7cm / 6×7 / 5*21 X2
   * - 圆形 Ø14cm / 圆形 直径 14cm / 圆形 半径 7cm / Ø14cm
   * 没有写单位时按清单当前单位解释。
   */
  function parseSpecText(raw, unit) {
    let text = stripSpecNotes(normalize(raw)).trim();
    if (!text) return null;

    let shape = 'rect';
    if (/圆角/.test(text)) shape = 'rounded';
    else if (/圆|直径|半径|[ØøΦφ∅⌀]/.test(text)) shape = 'circle';

    const convert = (v, u) => lenToMm(v, unit, u);
    const toCtx = mm => (unit === 'mm' ? mm : mm / 10);

    if (shape === 'circle') {
      let m = text.match(new RegExp('半径\\s*(?:为|是)?\\s*([\\d.]+)\\s*' + SPEC_UNIT + '?')) ||
        text.match(new RegExp('(?:^|[\\s（(])R\\s*([\\d.]+)\\s*' + SPEC_UNIT + '?', 'i'));
      let dmm = 0;
      if (m) dmm = 2 * convert(parseFloat(m[1]), m[2]);
      if (!(dmm > 0)) {
        m = text.match(new RegExp('(?:直径|[ØøΦφ∅⌀])\\s*([\\d.]+)\\s*' + SPEC_UNIT + '?')) ||
          text.match(new RegExp('([\\d.]+)\\s*' + SPEC_UNIT + '?'));
        if (m) dmm = convert(parseFloat(m[1]), m[2]);
      }
      if (!(dmm > 0)) return null;
      return { shape: 'circle', wmm: dmm, hmm: dmm, w: toCtx(dmm), h: toCtx(dmm) };
    }

    const sizeRe = new RegExp(
      '([\\d.]+)\\s*' + SPEC_UNIT + '?\\s*[×xX*✕✖]\\s*([\\d.]+)\\s*' + SPEC_UNIT + '?' +
      '(?:\\s*[×xX*✕✖]\\s*(\\d{1,3}))?'
    );
    const m = text.match(sizeRe);
    if (!m) return null;
    const fallbackU = m[2] || m[4] || '';
    const wmm = convert(parseFloat(m[1]), m[2] || fallbackU);
    const hmm = convert(parseFloat(m[3]), m[4] || fallbackU);
    if (!(wmm > 0) || !(hmm > 0)) return null;
    const out = { shape, wmm, hmm, w: toCtx(wmm), h: toCtx(hmm) };
    if (m[5]) out.qty = parseInt(m[5], 10);
    return out;
  }

  /**
   * 解析折痕说明，返回按零件本地坐标（mm，左上角原点）的折线位置：
   * { vert: [x...], horiz: [y...], diag: bool }；无折痕返回 null。
   * 支持：
   * - “3 条竖折痕，每段 5.5 cm”（也认“间隔/每隔”，顺序可换）
   * - “4 条横折痕”没写每段时按等分
   * - “左留 1 cm 竖折痕”“右留 2cm”“上留 1cm”“底留 1cm”/“下留”
   * - “竖折痕：居中”“横折痕：居中”
   * - “竖折痕：距左 1cm、距左 6cm”（也认距右/距顶/距底）
   * - “对角线折痕”
   */
  function parseFolds(raw, wmm, hmm, unit) {
    const text = normalize(raw);
    if (!text.trim() || /无折痕|不折|没有折痕/.test(text)) return null;
    const folds = { vert: [], horiz: [], diag: false };
    const add = (dir, val) => {
      const total = dir === 'v' ? wmm : hmm;
      if (!(val > 0.2) || val >= total - 0.2) return;
      (dir === 'v' ? folds.vert : folds.horiz).push(r1(val));
    };

    // N 条竖/横折痕 + 每段 X（两种词序都认，竖折痕/竖向折痕都行）
    const evenRe = new RegExp(
      '(?:(\\d{1,3})\\s*条\\s*(竖|横|纵向|横向|竖向)折痕[^。；;\\n]*?(?:每段|间隔|每隔)\\s*([\\d.]+)\\s*(cm|mm|厘米|毫米)?)' +
      '|(?:(?:每段|间隔|每隔)\\s*([\\d.]+)\\s*(cm|mm|厘米|毫米)?[^。；;\\n]*?(\\d{1,3})\\s*条\\s*(竖|横|纵向|横向|竖向)折痕)',
      'g'
    );
    let evenFound = false;
    let m;
    while ((m = evenRe.exec(text)) !== null) {
      let n, dir, step;
      if (m[1]) {
        n = parseInt(m[1], 10);
        dir = /竖|纵/.test(m[2]) ? 'v' : 'h';
        step = lenToMm(parseFloat(m[3]), unit, m[4]);
      } else {
        n = parseInt(m[7], 10);
        dir = /竖|纵/.test(m[8]) ? 'v' : 'h';
        step = lenToMm(parseFloat(m[5]), unit, m[6]);
      }
      if (!(n > 0) || !(step > 0)) continue;
      evenFound = true;
      for (let i = 1; i <= n; i++) add(dir, i * step);
    }
    // 只写了 “N 条竖/横折痕”：按 n+1 等分
    if (!evenFound) {
      const bareRe = /(\d{1,3})\s*条\s*(竖|横|纵向|横向|竖向)折痕/g;
      while ((m = bareRe.exec(text)) !== null) {
        const n = parseInt(m[1], 10);
        const dir = /竖|纵/.test(m[2]) ? 'v' : 'h';
        const total = dir === 'v' ? wmm : hmm;
        if (!(n > 0) || !(total > 0)) continue;
        for (let i = 1; i <= n; i++) add(dir, total * i / (n + 1));
      }
    }

    // 按边留：左/右/上/顶/底/下 留 X
    const edgeRe = /(左|右|上|顶|底|下)\s*留\s*([\d.]+)\s*(cm|mm|厘米|毫米)?/g;
    while ((m = edgeRe.exec(text)) !== null) {
      const v = lenToMm(parseFloat(m[2]), unit, m[3]);
      const side = m[1];
      if (side === '左') add('v', v);
      else if (side === '右') add('v', wmm - v);
      else if (side === '上' || side === '顶') add('h', v);
      else add('h', hmm - v);
    }

    // 新格式：竖折痕：居中 / 竖折痕：距左 1cm、距左 6cm / 横折痕：距顶 3cm
    const foldClauses = text.split(/[；;。\n]+/);
    for (const cl of foldClauses) {
      if (!/折痕/.test(cl)) continue;
      let dir = null;
      if (/竖|纵/.test(cl)) dir = 'v';
      else if (/横|水平/.test(cl)) dir = 'h';
      if (!dir) continue;
      const total = dir === 'v' ? wmm : hmm;
      if (/居中/.test(cl) && total > 0) add(dir, total / 2);
      const addAll = (re, mapper) => {
        re.lastIndex = 0;
        let mm;
        while ((mm = re.exec(cl)) !== null) {
          const v = lenToMm(parseFloat(mm[1]), unit, mm[2]);
          const p = mapper(v);
          if (p != null) add(dir, p);
        }
      };
      if (dir === 'v') {
        addAll(/距左\s*(?:为|是)?\s*([\d.]+)\s*(cm|mm|厘米|毫米|公分)?/g, v => v);
        addAll(/距右\s*(?:为|是)?\s*([\d.]+)\s*(cm|mm|厘米|毫米|公分)?/g, v => wmm - v);
      } else {
        addAll(/(?:距顶|距上)\s*(?:为|是)?\s*([\d.]+)\s*(cm|mm|厘米|毫米|公分)?/g, v => v);
        addAll(/(?:距底|距下)\s*(?:为|是)?\s*([\d.]+)\s*(cm|mm|厘米|毫米|公分)?/g, v => hmm - v);
      }
    }

    if (/对角线/.test(text)) folds.diag = true;

    // 去重并排序
    const dedupe = arr => Array.from(new Set(arr)).sort((a, b) => a - b);
    folds.vert = dedupe(folds.vert);
    folds.horiz = dedupe(folds.horiz);
    if (!folds.vert.length && !folds.horiz.length && !folds.diag) return null;
    return folds;
  }

  /* ================= 镂空 / 卡口 ================= */

  const CUT_DIM = '([\\d.]+)\\s*(cm|mm|厘米|毫米)?\\s*[×xX*✕✖]\\s*([\\d.]+)\\s*(cm|mm|厘米|毫米)?';

  function grepCuts(text, re, each) {
    re.lastIndex = 0;
    let m;
    while ((m = re.exec(text)) !== null) each(m);
  }

  /**
   * 解析镂空（板内方孔）和切口/卡口（从边往里切的窄缝），与折痕分开。
   * 支持：
   * - “板内镂空 6 个 5×6cm 窗口，框边宽度 1cm”
   * - “左右各有多处 1cm×3cm 卡口”（口宽 1cm、切深 3cm）
   * - “左右各 3 条 3cm 深的切口”“左右各 3 个 1cm 宽、3cm 深的切口”
   * - “间距 6cm” 可控制相邻切口的中心距；条数省略时按边长自动排。
   * 返回 { holes: [{ n, wmm, hmm, frame }], slots: [{ sides, kind, n, mouth, depth, spacing }] } 或 null。
   */
  function parseCuts(raw, unit) {
    const text = normalize(raw);
    if (!text.trim()) return null;
    const cuts = { holes: [], slots: [] };

    const addHole = m => {
      const n = parseInt(m[1], 10);
      const w = parseFloat(m[2]), h = parseFloat(m[4]);
      if (!(n > 0) || !(w > 0) || !(h > 0)) return;
      const u = m[3] || m[5];
      const wmm = lenToMm(w, unit, u);
      const hmm = lenToMm(h, unit, u);
      if (!(wmm > 0) || !(hmm > 0)) return;
      cuts.holes.push({ n, wmm, hmm, frame: 10 });
    };
    const holeRe = new RegExp(
      '(?:镂空|挖空|开孔|开|挖|留)\\s*(?:出)?\\s*(\\d{1,3})\\s*个\\s*' + CUT_DIM +
      '\\s*(?:的)?\\s*(?:窗口|窗|方孔|孔|洞)', 'g');
    grepCuts(text, holeRe, addHole);
    if (!cuts.holes.length) {
      const anyHoleRe = new RegExp('(\\d{1,3})\\s*个\\s*' + CUT_DIM +
        '\\s*(?:的)?\\s*(?:窗口|窗|方孔|孔|洞)', 'g');
      grepCuts(text, anyHoleRe, addHole);
    }
    // 框边宽度（默认 1cm）
    const frameRe = /(?:框边|边框|边宽|框宽)\s*(?:宽度|宽)?\s*(?:为|是|约)?\s*([\d.]+)\s*(cm|mm|厘米|毫米)?/g;
    let fm, frame = 10;
    while ((fm = frameRe.exec(text)) !== null) {
      const f = parseFloat(fm[1]);
      if (f > 0) frame = lenToMm(f, unit, fm[2]);
    }
    for (const h of cuts.holes) h.frame = frame;

    const sideList = s => {
      if (!s) return ['left', 'right'];
      if (/四/.test(s)) return ['left', 'right', 'top', 'bottom'];
      if (/左右|两侧/.test(s)) return ['left', 'right'];
      if (/上下/.test(s)) return ['top', 'bottom'];
      const out = [];
      if (/左/.test(s)) out.push('left');
      if (/右/.test(s)) out.push('right');
      if (/上|顶/.test(s)) out.push('top');
      if (/下|底/.test(s)) out.push('bottom');
      return out.length ? out : ['left', 'right'];
    };

    const slotWordRe = /卡口|切口|切缝|刀口|槽口/;

    /** 从一句话里取切口的边、条数、口宽、深度、间距。 */
    const makeSlot = (ctx, unit) => {
      const kind = /卡口/.test(ctx) ? '卡' : '切';
      const sideM = ctx.match(/左右|上下|四边|四周|两侧|左边|右边|左侧|右侧|顶边|底边|上边|下边|左|右|上|下/);
      let n = 0;
      const nm = ctx.match(/(\d{1,3}|[一二三四五六七八九十两]{1,3})\s*(?:条|个|处)/);
      if (nm) n = /^\d+$/.test(nm[1]) ? parseInt(nm[1], 10) : cnNumber(nm[1]);
      if (!(n > 0)) n = 0; // 0 = 按边长自动排

      let mouth = 0, depth = 0, spacing = 0;
      const dm = ctx.match(new RegExp(CUT_DIM));
      if (dm) {
        const u = dm[2] || dm[4];
        mouth = lenToMm(parseFloat(dm[1]), unit, u);
        depth = lenToMm(parseFloat(dm[3]), unit, dm[4] || dm[2]);
      }
      const wm = ctx.match(/([\d.]+)\s*(cm|mm|厘米|毫米)?\s*宽(?:度)?/);
      if (wm) mouth = lenToMm(parseFloat(wm[1]), unit, wm[2]);
      const dp = ctx.match(/(?:深|长|进深)\s*(?:为|是|约)?\s*([\d.]+)\s*(cm|mm|厘米|毫米)?/) ||
        ctx.match(/([\d.]+)\s*(cm|mm|厘米|毫米)?\s*(?:深|长)/);
      if (dp) depth = lenToMm(parseFloat(dp[1]), unit, dp[2] || dp[4]);
      if (!(depth > 0)) depth = 30;
      const sm = ctx.match(/间距\s*(?:为|是|约)?\s*([\d.]+)\s*(cm|mm|厘米|毫米)?/);
      if (sm) spacing = lenToMm(parseFloat(sm[1]), unit, sm[2]);
      return { sides: sideList(sideM ? sideM[0] : ''), kind, n, mouth, depth, spacing, _depth: (dp || dm) ? 1 : 0 };
    };

    /** 紧随其后的“每条 3cm”“间距 6cm”补到上一个切口上。 */
    const applySlotTail = (frag, spec, unit) => {
      if (!spec._depth) {
        const dp = frag.match(/(?:深|长|进深)\s*(?:为|是|约)?\s*([\d.]+)\s*(cm|mm|厘米|毫米)?/) ||
          frag.match(/(?:每条|每处|每个|单条)\s*(?:长|深)?\s*([\d.]+)\s*(cm|mm|厘米|毫米)?/);
        if (dp) {
          spec.depth = lenToMm(parseFloat(dp[1]), unit, dp[2] || dp[4]);
          spec._depth = 1;
        }
      }
      if (!(spec.spacing > 0)) {
        const sm = frag.match(/间距\s*(?:为|是|约)?\s*([\d.]+)\s*(cm|mm|厘米|毫米)?/);
        if (sm) spec.spacing = lenToMm(parseFloat(sm[1]), unit, sm[2]);
      }
    };

    // 按标点分句：属性可能写在关键词前（“3cm 深的切口”）或被逗号隔开
    const frags = text.split(/[，,、；;。\n]+/).map(s => s.trim()).filter(Boolean);
    let pending = '';
    let lastSlot = null;
    for (const frag of frags) {
      if (slotWordRe.test(frag)) {
        const spec = makeSlot((pending + ' ' + frag).trim(), unit);
        pending = '';
        cuts.slots.push(spec);
        lastSlot = spec;
      } else {
        if (lastSlot) applySlotTail(frag, lastSlot, unit);
        // 只有短的属性前缀（如“左右各 3 个 1cm 宽”）才带到下一句
        pending = (frag.length <= 18 && !/折痕|镂|框|窗|孔/.test(frag)) ? frag : '';
      }
    }

    return (cuts.holes.length || cuts.slots.length) ? cuts : null;
  }

  /**
   * 按零件当前宽高把镂空/切口规格算成本地 mm 坐标（左上角原点）。
   * 返回 { holes: [{x,y,w,h}], slots: [{side,kind,offset,depth,mouth}] }；
   * offset 是切口中心沿边的位置。
   */
  function buildCuts(cuts, W, H) {
    const out = { holes: [], slots: [] };
    if (!cuts || !(W > 0) || !(H > 0)) return out;

    for (const spec of cuts.holes) {
      const n = Math.max(1, Math.min(99, Math.round(spec.n)));
      const f = Math.max(0, Math.min(spec.frame, Math.min(W, H) / 3));
      let best = null;
      for (let cols = 1; cols <= n; cols++) {
        const rows = Math.ceil(n / cols);
        if (cols * (rows - 1) >= n) continue; // 最后一行不能空
        for (const [w, h] of [[spec.wmm, spec.hmm], [spec.hmm, spec.wmm]]) {
          if (!(w > 0) || !(h > 0)) continue;
          const usedW = (cols + 1) * f + cols * w;
          const usedH = (rows + 1) * f + rows * h;
          const fits = usedW <= W + 0.01 && usedH <= H + 0.01;
          const overflow = Math.max(0, usedW - W) + Math.max(0, usedH - H);
          const aspect = Math.abs(usedW / usedH - W / H);
          const score = fits ? aspect : 1000 + overflow * 10 + aspect;
          if (!best || score < best.score) best = { cols, rows, w, h, f, usedW, usedH, score };
        }
      }
      if (!best) continue;
      // 外边距固定为框边宽度，多出来的空间均分到孔与孔之间
      const gapX = best.cols > 1
        ? best.f + Math.max(0, W - best.usedW) / (best.cols - 1) : 0;
      const gapY = best.rows > 1
        ? best.f + Math.max(0, H - best.usedH) / (best.rows - 1) : 0;
      const startXFull = best.cols > 1 ? best.f : (W - best.w) / 2;
      const startY = best.rows > 1 ? best.f : (H - best.h) / 2;
      for (let i = 0; i < n; i++) {
        const r = Math.floor(i / best.cols), c = i % best.cols;
        const rowCols = Math.min(best.cols, n - r * best.cols);
        const rowW = rowCols * best.w + (rowCols - 1) * gapX;
        const startX = rowCols === best.cols ? startXFull : (W - rowW) / 2;
        out.holes.push({
          x: r1(startX + c * (best.w + gapX)),
          y: r1(startY + r * (best.h + gapY)),
          w: r1(best.w), h: r1(best.h),
        });
      }
    }

    for (const spec of cuts.slots) {
      const depth = spec.depth, mouth = Math.max(0, spec.mouth || 0);
      if (!(depth > 0)) continue;
      for (const side of spec.sides) {
        const vertical = side === 'left' || side === 'right';
        const along = vertical ? H : W;
        const d = Math.min(depth, vertical ? W : H);
        const m = Math.min(mouth, along / 3, (vertical ? W : H) * 0.9);
        let n = spec.n > 0 ? spec.n : Math.max(1, Math.round(along / (depth * 2)));
        n = Math.max(1, Math.min(20, n));
        const kind = spec.kind || '卡';
        if (spec.spacing > 0 && n > 1) {
          const start = Math.max(0, (along - (n - 1) * spec.spacing) / 2);
          for (let i = 0; i < n; i++) {
            out.slots.push({ side, kind, offset: r1(start + i * spec.spacing), depth: r1(d), mouth: r1(m) });
          }
        } else {
          const gap = (along - n * m) / (n + 1);
          for (let i = 0; i < n; i++) {
            out.slots.push({ side, kind, offset: r1(gap + m / 2 + i * (m + gap)), depth: r1(d), mouth: r1(m) });
          }
        }
      }
    }
    return out;
  }

  /* ================= 定位点 / 定位线 / 同心圆 / 圆孔 ================= */

  /**
   * 解析“折痕细节”里的定位与圆形特征（坐标按零件本地 mm，左上角原点）：
   * - 定位点：竖中线上，距顶 7.5cm、10.5cm   / 定位点：距左 4cm、距顶 7.5cm
   * - 定位线：竖直线，距左 6cm，贯穿高度     / 定位线：水平线，距顶 3cm
   * - 同心圆：直径 5cm、直径 10cm，居中      （只画圆线）
   * - 圆孔：直径 2cm，居中                   （挖空）
   * - 画出圆的4等份 / 十字线                  （画横竖两条居中实线）
   * 返回 { points:[{x,y}], lines:[{dir,pos}], rings:[{x,y,d}], roundHoles:[{x,y,d}] } 或 null。
   */
  function parseDecor(raw, W, H, unit) {
    const text = normalize(raw);
    if (!text.trim() || !(W > 0) || !(H > 0)) return null;
    const out = { points: [], lines: [], rings: [], roundHoles: [] };
    const cx0 = W / 2, cy0 = H / 2;
    const U = '(cm|mm|厘米|毫米|公分)';
    const UO = U + '?';
    const NUM = '([\\d.]+)\\s*' + UO;
    const reLen = keys => new RegExp('(?:' + keys + ')\\s*(?:为|是)?\\s*' + NUM);
    const RE_LEFT = reLen('距左'), RE_RIGHT = reLen('距右');
    const RE_TOP = reLen('距顶|距上'), RE_BOTTOM = reLen('距底|距下');
    const first = (cl, re) => {
      re.lastIndex = 0;
      const m = re.exec(cl);
      return m ? lenToMm(parseFloat(m[1]), unit, m[2]) : null;
    };
    const parseLenList = str => {
      const vals = [];
      const re = /([\d.]+)\s*(cm|mm|厘米|毫米|公分)?/g;
      let m, lastU = '';
      while ((m = re.exec(str)) !== null) {
        const v = lenToMm(parseFloat(m[1]), unit, m[2] || lastU);
        if (v > 0) vals.push(r1(v));
        if (m[2]) lastU = m[2];
      }
      return vals;
    };
    const diameterList = cl => {
      const ds = [];
      let m;
      const dRe = new RegExp('(?:直径|[ØøΦφ∅⌀])\\s*' + NUM, 'g');
      while ((m = dRe.exec(cl)) !== null) {
        const d = lenToMm(parseFloat(m[1]), unit, m[2]);
        if (d > 0) ds.push(r1(d));
      }
      const rRe = new RegExp('半径\\s*(?:为|是)?\\s*' + NUM, 'g');
      while ((m = rRe.exec(cl)) !== null) {
        const d = 2 * lenToMm(parseFloat(m[1]), unit, m[2]);
        if (d > 0) ds.push(r1(d));
      }
      return ds;
    };
    const centerOf = cl => {
      let x = cx0, y = cy0;
      const l = first(cl, RE_LEFT);
      if (l != null) x = l;
      else { const r = first(cl, RE_RIGHT); if (r != null) x = W - r; }
      const t = first(cl, RE_TOP);
      if (t != null) y = t;
      else { const b = first(cl, RE_BOTTOM); if (b != null) y = H - b; }
      return { x: r1(x), y: r1(y) };
    };

    const clauses = text.split(/[；;。\n]+/).map(s => s.trim()).filter(Boolean);
    for (const cl of clauses) {
      if (/同心圆/.test(cl)) {
        const ds = diameterList(cl);
        if (!ds.length) continue;
        const c = centerOf(cl);
        for (const d of ds) out.rings.push({ x: c.x, y: c.y, d });
        continue;
      }
      if (/圆孔/.test(cl)) {
        const ds = diameterList(cl);
        if (!ds.length) continue;
        const c = centerOf(cl);
        for (const d of ds) out.roundHoles.push({ x: c.x, y: c.y, d });
        continue;
      }
      if (/(?:4|四)\s*等份|(?:4|四)\s*等分|十字(?:中心线|定位线|线)/.test(cl)) {
        out.lines.push({ dir: 'v', pos: r1(cx0) });
        out.lines.push({ dir: 'h', pos: r1(cy0) });
        continue;
      }
      if (/定位(?:点|标记)/.test(cl)) {
        let x = null;
        if (/竖?中线/.test(cl)) x = cx0;
        else {
          const l = first(cl, RE_LEFT);
          if (l != null) x = l;
          else { const r = first(cl, RE_RIGHT); if (r != null) x = W - r; }
        }
        if (x == null) continue;
        const tm = cl.match(new RegExp('(?:距顶|距上)\\s*(?:为|是)?\\s*(' + NUM + '(?:\\s*[、,，]\\s*' + NUM + ')*)'));
        if (tm) {
          parseLenList(tm[1]).forEach(v => out.points.push({ x: r1(x), y: r1(v) }));
        } else {
          const bm = cl.match(new RegExp('(?:距底|距下)\\s*(?:为|是)?\\s*(' + NUM + '(?:\\s*[、,，]\\s*' + NUM + ')*)'));
          if (bm) parseLenList(bm[1]).forEach(v => out.points.push({ x: r1(x), y: r1(H - v) }));
        }
        continue;
      }
      if (/定位(?:线|竖线|横线|竖直线|水平线)/.test(cl)) {
        let dir = null;
        if (/竖|垂直|纵向/.test(cl)) dir = 'v';
        else if (/横|水平/.test(cl)) dir = 'h';
        const l = first(cl, RE_LEFT), r = first(cl, RE_RIGHT);
        const t = first(cl, RE_TOP), b = first(cl, RE_BOTTOM);
        if (dir === 'v' || (!dir && (l != null || r != null))) {
          const pos = l != null ? l : (r != null ? W - r : null);
          if (pos != null) out.lines.push({ dir: 'v', pos: r1(pos) });
        } else if (dir === 'h' || (!dir && (t != null || b != null))) {
          const pos = t != null ? t : (b != null ? H - b : null);
          if (pos != null) out.lines.push({ dir: 'h', pos: r1(pos) });
        }
      }
    }
    return (out.points.length || out.lines.length || out.rings.length || out.roundHoles.length) ? out : null;
  }

  /** 定位/圆形特征的短摘要，如 “环2·孔1·线1·点2”。 */
  function decorBrief(d) {
    if (!d) return '';
    const bits = [];
    if (d.rings && d.rings.length) bits.push('环' + d.rings.length);
    if (d.roundHoles && d.roundHoles.length) bits.push('孔' + d.roundHoles.length);
    if (d.lines && d.lines.length) bits.push('线' + d.lines.length);
    if (d.points && d.points.length) bits.push('点' + d.points.length);
    return bits.join('·');
  }

  /** 镂空/切口的短摘要，如 “镂6·卡6” 或 “切6”。 */
  function cutBrief(cuts, W, H) {
    if (!cuts) return '';
    const g = buildCuts(cuts, W, H);
    const bits = [];
    if (g.holes.length) bits.push('镂' + g.holes.length);
    for (const k of ['卡', '切']) {
      const c = g.slots.filter(s => (s.kind || '卡') === k).length;
      if (c) bits.push(k + c);
    }
    return bits.join('·');
  }

  /**
   * 解析“零件 / 规格 / 数量 / 折痕细节”这种表格清单（Tab 或 2 个以上空格分隔）。
   * 表头若有“颜色”列会一并解析（颜色不同 = 不同的一份纸）。
   * 返回 [{ w, h, qty, name, color, foldText, raw }]；不像表格时返回 null。
   * 规格数字按清单当前单位解释（和 parseLines 一致），折痕文字里带了 cm/mm 的按标注换算。
   */
  function parseTable(text, unit) {
    const lines = normalize(text).split(/\r?\n/).map(l => l.trim()).filter(Boolean);
    if (!lines.length) return null;
    const headCells = l => l.split(/\t+|\s{2,}/).map(s => s.trim()).filter(Boolean);
    const isHeadLine = l => {
      if (!/规格|尺寸/.test(l) || !/数量|个数|份数/.test(l)) return false;
      return headCells(l).some(c => /^(零件|名称|品名|件)$/.test(c));
    };
    const headIdx = lines.findIndex(isHeadLine);
    const candidates = headIdx >= 0 ? lines.slice(headIdx + 1) : lines;
    const looksLikeTable = headIdx >= 0 ||
      candidates.some(l => /折痕|对折|对角线|定位|同心圆|圆孔|(?:左|右|上|顶|底|下)\s*留\s*[\d.]/.test(l));
    if (!looksLikeTable) return null;

    let cols = null;
    if (headIdx >= 0) {
      const hc = splitTableCells(lines[headIdx]);
      const idx = re => hc.findIndex(c => re.test(c));
      cols = {
        name: idx(/零件|名称|品名/),
        color: idx(/颜色|色彩|色/),
        spec: idx(/规格|尺寸/),
        qty: idx(/数量|个数|份数/),
        fold: idx(/折痕|细节|备注/),
      };
    }

    const rows = [];
    for (const line of candidates) {
      if (!/\d/.test(line)) continue;
      const cells = splitTableCells(line);
      if (cells.length < 2) continue;

      let spec = null, specIdx = -1, name = '', color = '', qty = 0, foldText = '';

      if (cols) {
        const get = k => (cols[k] >= 0 && cols[k] < cells.length) ? cells[cols[k]].trim() : '';
        name = get('name');
        const colorTxt = get('color');
        // 列没对齐时这里可能是规格/折痕，含数字或太长的不当作颜色
        if (colorTxt && !/[\d×xX*]/.test(colorTxt) && colorTxt.length <= 8) color = colorTxt;
        const specTxt = get('spec');
        spec = parseSpecText(specTxt, unit);
        if (spec) specIdx = cols.spec;
        const qm = get('qty').match(/^(\d{1,3})/);
        if (qm) qty = parseInt(qm[1], 10);
        foldText = get('fold');
      }
      if (!spec && (!cols || cols.spec < 0)) {
        for (let i = 0; i < cells.length; i++) {
          const sp = parseSpecText(cells[i], unit);
          if (sp) { spec = sp; specIdx = i; break; }
        }
      }
      if (!spec) continue;
      if (!name) name = cells.slice(0, specIdx).join(' ').trim();
      if (!qty) {
        const qm = (cells[specIdx + 1] || '').match(/^(\d{1,3})\s*[张个条]?$/);
        if (qm) qty = parseInt(qm[1], 10);
      }
      if (!foldText) {
        const hasQtyCell = /^\d{1,3}\s*[张个条]?$/.test(cells[specIdx + 1] || '');
        foldText = cells.slice(specIdx + 1 + (hasQtyCell ? 1 : 0))
          .filter(c => !(color && c === color))
          .join(' ');
      }
      color = color.replace(/^[—\-–\s]+$/, '').trim();
      if (!(qty > 0)) qty = 1;
      rows.push({
        w: spec.w, h: spec.h, wmm: spec.wmm, hmm: spec.hmm, shape: spec.shape || 'rect',
        qty, name, color, foldText, raw: line,
      });
    }
    return rows.length ? rows : null;
  }

  /** 表格行拆单元格：Tab 优先，其次两个以上空格，最后按“名称 规格 数量 其余”拆。 */
  function splitTableCells(line) {
    let cells = line.split(/\t+/).map(s => s.trim()).filter(Boolean);
    if (cells.length < 2) cells = line.split(/\s{2,}/).map(s => s.trim()).filter(Boolean);
    if (cells.length < 2) {
      const m = line.match(/^(.*?)\s*(\d+(?:\.\d+)?\s*[×xX*]\s*\d+(?:\.\d+)?)\s*(\d{1,3})?\s*(.*)$/);
      if (m) {
        cells = [m[1], m[2]];
        if (m[3]) cells.push(m[3]);
        if (m[4]) cells.push(m[4]);
      }
    }
    return cells;
  }

  global.CardParse = { parseSizeText, parseSpecText, parseLines, parseLabelText, normalize, cnNumber, parseTable, parseFolds, parseCuts, buildCuts, cutBrief, parseDecor, decorBrief };
})(window);
