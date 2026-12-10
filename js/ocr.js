/* 图片识别：在手工图纸/照片上找出尺寸标注（荧光高亮、白字黑边、深色印刷、红色手写都支持），
   OCR 后解析宽高与数量。 */
(function (global) {
  'use strict';

  function loadImage(file) {
    return new Promise((resolve, reject) => {
      const url = URL.createObjectURL(file);
      const img = new Image();
      img.onload = () => { URL.revokeObjectURL(url); resolve(img); };
      img.onerror = () => { URL.revokeObjectURL(url); reject(new Error('图片读取失败')); };
      img.src = url;
    });
  }

  function makeCanvas(w, h) {
    const c = document.createElement('canvas');
    c.width = Math.max(1, Math.round(w));
    c.height = Math.max(1, Math.round(h));
    return c;
  }

  /** 逐像素分析：亮度、绿色荧光掩膜、红色笔迹掩膜。 */
  function analyze(canvas) {
    const W = canvas.width, H = canvas.height;
    const px = canvas.getContext('2d', { willReadFrequently: true }).getImageData(0, 0, W, H).data;
    const N = W * H;
    const green = new Uint8Array(N);
    const red = new Uint8Array(N);
    const lum = new Uint8Array(N);
    let greenCount = 0, redCount = 0;
    for (let i = 0, p = 0; i < N; i++, p += 4) {
      const r = px[p], g = px[p + 1], b = px[p + 2];
      lum[i] = 0.299 * r + 0.587 * g + 0.114 * b;
      if (g >= 120 && r <= g * 0.72 && b <= g * 0.72) { green[i] = 1; greenCount++; }
      if (r >= 95 && r - g >= 40 && r - b >= 40) { red[i] = 1; redCount++; }
    }
    return { W, H, green, red, lum, greenRatio: greenCount / N, redRatio: redCount / N };
  }

  /* ================= 荧光高亮路径（绿色荧光笔标注） ================= */

  /** 分离式膨胀。 */
  function dilateMask(mask, W, H, r) {
    if (r <= 0) return mask;
    const tmp = new Uint8Array(mask.length);
    for (let y = 0; y < H; y++) {
      let last = -1e9;
      for (let x = 0; x < W; x++) {
        const i = y * W + x;
        if (mask[i]) last = x;
        if (x - last <= r) tmp[i] = 1;
      }
      last = 1e9;
      for (let x = W - 1; x >= 0; x--) {
        const i = y * W + x;
        if (mask[i]) last = x;
        if (last - x <= r) tmp[i] = 1;
      }
    }
    const out = new Uint8Array(mask.length);
    for (let x = 0; x < W; x++) {
      let last = -1e9;
      for (let y = 0; y < H; y++) {
        const i = y * W + x;
        if (tmp[i]) last = y;
        if (y - last <= r) out[i] = 1;
      }
      last = 1e9;
      for (let y = H - 1; y >= 0; y--) {
        const i = y * W + x;
        if (tmp[i]) last = y;
        if (last - y <= r) out[i] = 1;
      }
    }
    return out;
  }

  /**
   * 找出“文字字形”像素：
   * 标注文字被明亮荧光包住，因此亮区内部的暗块就是字形；
   * 荧光与垫子/卡纸的分界把字形与背景隔开。这里用
   * “亮区 > 150 → 从边界洪泛所有非亮像素 → 没被洪泛到的非亮像素 = 被亮区包围的洞”
   * 取洞作为候选字形，再用绿色邻近、尺寸过滤去掉垫子网格碎块。
   */
  function findGlyphs(gm, dilateR, brightT) {
    const { W, H, lum, green } = gm;
    const N = W * H;
    const bright = new Uint8Array(N);
    const BT = brightT || 150;
    for (let i = 0; i < N; i++) bright[i] = lum[i] >= BT ? 1 : 0;

    const reach = new Uint8Array(N);
    const queue = new Int32Array(N);
    let head = 0, tail = 0;
    const push = j => { if (!bright[j] && !reach[j]) { reach[j] = 1; queue[tail++] = j; } };
    for (let x = 0; x < W; x++) { push(x); push((H - 1) * W + x); }
    for (let y = 0; y < H; y++) { push(y * W); push(y * W + W - 1); }
    while (head < tail) {
      const j = queue[head++];
      const x = j % W, y = (j / W) | 0;
      if (x > 0) push(j - 1);
      if (x < W - 1) push(j + 1);
      if (y > 0) push(j - W);
      if (y < H - 1) push(j + W);
    }

    const hole = new Uint8Array(N);
    for (let i = 0; i < N; i++) if (!bright[i] && !reach[i]) hole[i] = 1;

    const near = dilateMask(green, W, H, dilateR);
    const visited = new Uint8Array(N);
    const stack = [];
    const hMax = H * 0.14, wMax = W * 0.11;
    const glyphs = [];

    for (let i = 0; i < N; i++) {
      if (!hole[i] || visited[i]) continue;
      stack.length = 0;
      stack.push(i);
      visited[i] = 1;
      let cnt = 0, minx = 1e9, miny = 1e9, maxx = -1, maxy = -1;
      const pxs = [];
      while (stack.length) {
        const j = stack.pop();
        const x = j % W, y = (j / W) | 0;
        cnt++; pxs.push(j);
        if (x < minx) minx = x;
        if (y < miny) miny = y;
        if (x > maxx) maxx = x;
        if (y > maxy) maxy = y;
        if (x > 0 && hole[j - 1] && !visited[j - 1]) { visited[j - 1] = 1; stack.push(j - 1); }
        if (x < W - 1 && hole[j + 1] && !visited[j + 1]) { visited[j + 1] = 1; stack.push(j + 1); }
        if (y > 0 && hole[j - W] && !visited[j - W]) { visited[j - W] = 1; stack.push(j - W); }
        if (y < H - 1 && hole[j + W] && !visited[j + W]) { visited[j + W] = 1; stack.push(j + W); }
      }
      const w = maxx - minx + 1, h = maxy - miny + 1;
      if (cnt < 60 || cnt > 14000 || h < 8 || h > hMax || w > wMax) continue;
      let hasNear = false;
      for (let yy = miny; yy <= maxy && !hasNear; yy += 2) {
        const off = yy * W;
        for (let xx = minx; xx <= maxx; xx += 2) {
          if (near[off + xx]) { hasNear = true; break; }
        }
      }
      if (!hasNear) continue;
      glyphs.push({ pxs, minx, miny, maxx, maxy });
    }
    return glyphs;
  }

  /** 掩膜画成黑字白底。 */
  function maskCanvas(mask, W, H) {
    const canvas = makeCanvas(W, H);
    const ctx = canvas.getContext('2d');
    const imgData = ctx.createImageData(W, H);
    const d = imgData.data;
    for (let i = 0, n = W * H; i < n; i++) {
      const v = mask[i] ? 0 : 255;
      d[i * 4] = v; d[i * 4 + 1] = v; d[i * 4 + 2] = v; d[i * 4 + 3] = 255;
    }
    ctx.putImageData(imgData, 0, 0);
    return canvas;
  }

  /** 把字形画到纯白画布。 */
  function composeGlyphs(gm, glyphs) {
    const N = gm.W * gm.H;
    const black = new Uint8Array(N);
    for (const g of glyphs) for (const j of g.pxs) black[j] = 1;
    return maskCanvas(black, gm.W, gm.H);
  }

  /* ================= 通用路径（白字黑边 / 深色印刷 / 红色手写） ================= */

  /** 亮度局部均值（积分图，窗口 2r+1）。 */
  function localMean(lum, W, H, r) {
    const iw = W + 1;
    const S = new Uint32Array(iw * (H + 1));
    for (let y = 0; y < H; y++) {
      let rowSum = 0;
      const rowOff = (y + 1) * iw, prevOff = y * iw, off = y * W;
      for (let x = 0; x < W; x++) {
        rowSum += lum[off + x];
        S[rowOff + x + 1] = S[prevOff + x + 1] + rowSum;
      }
    }
    const out = new Float32Array(W * H);
    for (let y = 0; y < H; y++) {
      const y0 = Math.max(0, y - r), y1 = Math.min(H, y + r + 1);
      const rowOff = y * W;
      for (let x = 0; x < W; x++) {
        const x0 = Math.max(0, x - r), x1 = Math.min(W, x + r + 1);
        const s = S[y1 * iw + x1] - S[y0 * iw + x1] - S[y1 * iw + x0] + S[y0 * iw + x0];
        out[rowOff + x] = s / ((y1 - y0) * (x1 - x0));
      }
    }
    return out;
  }

  /**
   * 标注笔画掩膜 = 与局部均值差异够大的像素（亮字、暗字）+ 饱和红色像素。
   * 这样大块底色（灰卡纸、绿色垫子、牛皮纸）都会被排除，只留下笔画。
   */
  function buildInk(gm, mean, thr) {
    const N = gm.W * gm.H;
    const ink = new Uint8Array(N);
    const T = thr || 58;
    for (let i = 0; i < N; i++) {
      const d = gm.lum[i] - mean[i];
      if (d >= T || d <= -T || gm.red[i]) ink[i] = 1;
    }
    return ink;
  }

  /** 连通域标记。 */
  function components(mask, W, H, minCnt) {
    const N = W * H;
    const seen = new Uint8Array(N);
    const stack = new Int32Array(N);
    const out = [];
    for (let i = 0; i < N; i++) {
      if (!mask[i] || seen[i]) continue;
      let sp = 0;
      stack[sp++] = i;
      seen[i] = 1;
      let cnt = 0, minx = W, miny = H, maxx = -1, maxy = -1;
      while (sp) {
        const j = stack[--sp];
        const x = j % W, y = (j / W) | 0;
        cnt++;
        if (x < minx) minx = x;
        if (x > maxx) maxx = x;
        if (y < miny) miny = y;
        if (y > maxy) maxy = y;
        if (x > 0 && mask[j - 1] && !seen[j - 1]) { seen[j - 1] = 1; stack[sp++] = j - 1; }
        if (x < W - 1 && mask[j + 1] && !seen[j + 1]) { seen[j + 1] = 1; stack[sp++] = j + 1; }
        if (y > 0 && mask[j - W] && !seen[j - W]) { seen[j - W] = 1; stack[sp++] = j - W; }
        if (y < H - 1 && mask[j + W] && !seen[j + W]) { seen[j + W] = 1; stack[sp++] = j + W; }
      }
      if (cnt >= minCnt) out.push({ x0: minx, y0: miny, x1: maxx, y1: maxy, cnt });
    }
    return out;
  }

  /** 把连通域按“同一行 + 间距小”聚成“一整条标注”。 */
  function clusterComps(comps) {
    const cs = comps.slice().sort((a, b) => (a.y0 - b.y0) || (a.x0 - b.x0));
    // 1) 先按竖直方向重叠分行
    const lines = [];
    for (const c of cs) {
      const ch = c.y1 - c.y0 + 1, cc = (c.y0 + c.y1) / 2;
      let hit = null;
      for (const ln of lines) {
        const oy = Math.min(ln.y1, c.y1) - Math.max(ln.y0, c.y0);
        if (oy < Math.min(ln.y1 - ln.y0, ch) * 0.5) continue;
        if (Math.abs(cc - (ln.y0 + ln.y1) / 2) > Math.max(ch, ln.y1 - ln.y0) * 0.45) continue;
        hit = ln;
        break;
      }
      if (hit) {
        hit.comps.push(c);
        hit.x0 = Math.min(hit.x0, c.x0);
        hit.x1 = Math.max(hit.x1, c.x1);
        hit.y0 = Math.min(hit.y0, c.y0);
        hit.y1 = Math.max(hit.y1, c.y1);
      } else {
        lines.push({ comps: [c], x0: c.x0, x1: c.x1, y0: c.y0, y1: c.y1 });
      }
    }
    // 2) 行内按 x 排序，间距大于字高就断开
    const out = [];
    for (const ln of lines) {
      const list = ln.comps.slice().sort((a, b) => a.x0 - b.x0);
      let cur = null;
      for (const c of list) {
        const ch = c.y1 - c.y0 + 1;
        if (cur) {
          const prevCH = cur.y1 - cur.y0 + 1;
          const gap = c.x0 - cur.x1 - 1;
          const limit = Math.max(4, Math.min(ch, prevCH) * 0.85);
          if (gap > limit) {
            out.push(cur);
            cur = null;
          }
        }
        if (!cur) {
          cur = { x0: c.x0, x1: c.x1, y0: c.y0, y1: c.y1, n: 1 };
        } else {
          cur.x1 = Math.max(cur.x1, c.x1);
          cur.y0 = Math.min(cur.y0, c.y0);
          cur.y1 = Math.max(cur.y1, c.y1);
          cur.n++;
        }
      }
      if (cur) out.push(cur);
    }
    out.sort((a, b) => (a.y0 - b.y0) || (a.x0 - b.x0));
    // 去掉包含在其它框内的小碎片
    for (let i = out.length - 1; i >= 0; i--) {
      const a = out[i];
      for (let j = 0; j < out.length; j++) {
        if (i === j) continue;
        const b = out[j];
        const inside = a.x0 >= b.x0 - 6 && a.x1 <= b.x1 + 6 && a.y0 >= b.y0 - 6 && a.y1 <= b.y1 + 6;
        if (inside) { out.splice(i, 1); break; }
      }
    }
    return out;
  }

  /** 按笔画密度把框裁到“最密的一行文字”，避免把上下两行字一起裁进来。 */
  function trimBoxY(ink, W, H, box) {
    const y0 = Math.max(0, box.y | 0), y1 = Math.min(H, box.y + box.h);
    const x0 = Math.max(0, box.x | 0), x1 = Math.min(W, box.x + box.w);
    const n = y1 - y0;
    if (n < 8) return box;
    const sums = new Float32Array(n);
    let max = 0;
    for (let y = y0; y < y1; y++) {
      let s = 0;
      const off = y * W;
      for (let x = x0; x < x1; x++) if (ink[off + x]) s++;
      sums[y - y0] = s;
      if (s > max) max = s;
    }
    if (max < 6) return box;
    const thr = max * 0.18;
    let peak = 0;
    for (let i = 1; i < n; i++) if (sums[i] > sums[peak]) peak = i;
    let a = peak, b = peak, miss = 0;
    for (let i = peak - 1; i >= 0; i--) {
      if (sums[i] >= thr) { a = i; miss = 0; } else if (++miss > 2) break;
    }
    miss = 0;
    for (let i = peak + 1; i < n; i++) {
      if (sums[i] >= thr) { b = i; miss = 0; } else if (++miss > 2) break;
    }
    const pad = Math.max(2, Math.round((b - a + 1) * 0.15));
    const ny0 = Math.max(y0, y0 + a - pad), ny1 = Math.min(y1, y0 + b + pad + 1);
    // 只有裁掉的部分几乎没有笔画时才收窄，避免把字切掉一半
    let total = 0, inside = 0;
    for (let i = 0; i < n; i++) {
      total += sums[i];
      if (i >= ny0 - y0 && i < ny1 - y0) inside += sums[i];
    }
    if (ny1 - ny0 >= 10 && total > 0 && inside >= total * 0.8) {
      return { x: box.x, y: ny0, w: box.w, h: ny1 - ny0 };
    }
    return box;
  }

  const UNIT_RE = /(?:cm|mm|厘米|毫米|公分)/i;

  /** 没写单位时，任一边超过 45 厘米基本是识别错（如把“六张”读成“75 5”）。 */
  function plausibleParts(text, parts) {
    if (!parts.length || UNIT_RE.test(text)) return parts;
    return parts.filter(p => p.w <= 45 && p.h <= 45);
  }

  /** 识别通用标注路径，返回 { rows, mode, debug }。 */
  async function recognizeAnnotations(canvas, gm, debug, onProgress) {
    const { W, H } = gm;
    onProgress && onProgress('查找尺寸标注…');
    const mean = localMean(gm.lum, W, H, 6);
    const ink = buildInk(gm, mean);
    const minH = Math.max(10, Math.round(H * 0.024));

    const comps = components(ink, W, H, 12).filter(c => {
      const w = c.x1 - c.x0 + 1, h = c.y1 - c.y0 + 1;
      return h >= Math.max(5, Math.round(minH * 0.4)) && h <= H * 0.3 && w / h <= 14 && w <= W * 0.55;
    });
    debug.comps = comps.length;

    const clusters = clusterComps(comps).filter(cl => {
      const w = cl.x1 - cl.x0 + 1, h = cl.y1 - cl.y0 + 1;
      if (h < minH || h > H * 0.28 || w / h > 26 || w < Math.max(12, h * 1.1)) return false;
      return cl.n >= 2 || h >= minH * 2;
    });
    debug.labels = clusters.length;
    if (!clusters.length) return { rows: [], mode: 'none', debug };

    const worker = await createWorker('chi_sim+eng', onProgress, false);
    let engWorker = null;
    const getEngWorker = async () => {
      if (!engWorker) engWorker = await createWorker('eng', onProgress, false);
      return engWorker;
    };
    const rows = [];
    try {
      onProgress && onProgress('识别标注文字…');
      await worker.setParameters({ tessedit_pageseg_mode: '7' });
      const limit = Math.min(clusters.length, 30);
      for (let i = 0; i < limit; i++) {
        const cl = clusters[i];
        onProgress && onProgress(`识别标注 ${i + 1}/${limit} …`);
        const box = trimBoxY(ink, W, H, {
          x: cl.x0, y: cl.y0, w: cl.x1 - cl.x0 + 1, h: cl.y1 - cl.y0 + 1,
        });
        const s = Math.min(Math.max(2, 200 / box.h), 4, Math.max(1.5, 2000 / box.w));
        // 依次尝试：深色字二值化（最常见）→ 原图 → 浅色字二值化。
        const modes = ['dark', 'raw', 'light'];
        const cands = new Map();
        const texts = [];
        for (let vi = 0; vi < modes.length; vi++) {
          let text = '';
          let conf = 0;
          try {
            const r = await worker.recognize(cropVariant(canvas, box, s, modes[vi]));
            text = (r.data && r.data.text ? r.data.text : '').replace(/\s+/g, ' ').trim();
            conf = (r.data && r.data.confidence) || 0;
          } catch (e) { /* 单块失败不影响其它 */ }
          texts.push(text);
          const parts = plausibleParts(text, global.CardParse.parseLabelText(text));
          if (!parts.length) continue;
          const key = parts.map(p => `${p.w}x${p.h}x${p.qty}`).join('|');
          const rec = cands.get(key) || { parts, count: 0, text, conf };
          rec.count++;
          if (conf > rec.conf) { rec.conf = conf; rec.text = text; }
          cands.set(key, rec);
          // 明确读到“数字 × 数字”，就算读准了，不必再试其它预处理
          const norm = global.CardParse.normalize(text).toUpperCase();
          if (/\d\s*[*X]\s*\d/.test(norm)) break;
        }
        let chosen = { text: '', parts: [] };
        const allDigits = texts.join(' ').replace(/[^0-9]/g, '').length;
        const sepSeen = texts.some(t => /[*xX×]/.test(t));
        if (!cands.size && (allDigits >= 4 || sepSeen)) {
          // 中英混合模型读不出来时，换纯英文模型再试（对圆体数字更稳）
          try {
            const ew = await getEngWorker();
            await ew.setParameters({
              tessedit_pageseg_mode: '7',
              tessedit_char_whitelist: '0123456789xXcmCM.× ',
            });
            const s2 = Math.min(6, s * 1.5);
            const tries = [[s, 'dark'], [s, 'raw'], [s2, 'dark'], [s2, 'raw']];
            for (const [ss, mode] of tries) {
              const r = await ew.recognize(cropVariant(canvas, box, ss, mode));
              const t2 = (r.data && r.data.text ? r.data.text : '').replace(/\s+/g, ' ').trim();
              texts.push(t2);
              const parts = plausibleParts(t2, global.CardParse.parseLabelText(t2));
              if (!parts.length) continue;
              const key = parts.map(p => `${p.w}x${p.h}x${p.qty}`).join('|');
              cands.set(key, { parts, count: 1, text: t2, conf: (r.data && r.data.confidence) || 0 });
              break;
            }
          } catch (e) { /* 忽略 */ }
        }
        if (cands.size) {
          const digits = ps => ps.reduce((sum, p) => sum + String(p.w).length + String(p.h).length, 0);
          const best = [...cands.values()].sort((a, b) => {
            if (b.count !== a.count) return b.count - a.count;
            const d = digits(b.parts) - digits(a.parts);
            if (d !== 0) return d;
            return b.conf - a.conf;
          })[0];
          chosen = { text: best.text, parts: best.parts };
        } else {
          chosen = { text: texts.find(t => t) || '', parts: [] };
        }
        debug.texts.push(chosen.text + (chosen.parts.length ? '' : ' ✗'));
        rows.push({ raw: chosen.text, parts: chosen.parts, box, thumb: thumbOf(canvas, box) });
      }
    } finally {
      await worker.terminate();
      if (engWorker) await engWorker.terminate();
    }
    // 纯数量标注（“六张”“两张”）挂到最近的尺寸行上
    const CN_QTY = /^([一二三四五六七八九十两]{1,3})\s*张$/;
    for (const r of rows) {
      const m = (r.raw || '').trim().match(CN_QTY);
      if (!m || r.parts.length) continue;
      const n = global.CardParse.cnNumber(m[1]);
      if (!(n > 0)) continue;
      let target = null, bestDist = Infinity;
      for (const o of rows) {
        if (o === r || !o.parts.length) continue;
        const dx = Math.max(0, Math.max(o.box.x, r.box.x) - Math.min(o.box.x + o.box.w, r.box.x + r.box.w));
        const dy = Math.max(0, Math.max(o.box.y, r.box.y) - Math.min(o.box.y + o.box.h, r.box.y + r.box.h));
        const dist = Math.hypot(dx, dy);
        const lim = Math.max(o.box.h, r.box.h) * 3.5;
        if (dist <= lim && dist < bestDist) { bestDist = dist; target = o; }
      }
      if (!target) continue;
      target.parts[target.parts.length - 1].qty = n;
      r.consumed = true;
    }

    const finalRows = [];
    for (const r of rows) {
      if (r.consumed) continue;
      if (!r.parts.length) {
        const t = (r.raw || '').trim();
        const groups = t.match(/\d+(?:\.\d+)?/g) || [];
        if (!groups.length) continue; // 没有数字：logo、说明文字
        const hasSep = /[*xX×]/.test(t);
        const hasUnit = /(cm|mm|厘米|毫米|公分)/i.test(t);
        // 只保留“像尺寸”的残片：带乘号/星号，或恰好两组不带单位的数字
        if (!hasSep && !(groups.length === 2 && !hasUnit)) continue;
      }
      finalRows.push({ raw: r.raw, parts: r.parts, qty: 0, thumb: r.thumb });
    }
    return { rows: finalRows, mode: 'generic', debug };
  }

  /* ================= 共用 ================= */

  function collectWords(data) {
    const raw = [];
    const push = w => {
      if (w && w.text && w.bbox) raw.push({ text: String(w.text).trim(), bbox: w.bbox });
    };
    if (!data) return [];
    const walk = node => {
      if (!node || typeof node !== 'object') return;
      if (Array.isArray(node.words)) node.words.forEach(push);
      for (const k of ['blocks', 'paragraphs', 'lines']) {
        if (Array.isArray(node[k])) node[k].forEach(walk);
      }
    };
    walk(data);
    const seen = new Set();
    const out = [];
    for (const w of raw) {
      if (!w.text) continue;
      const key = w.text + '|' + Math.round(w.bbox.x0 / 4) + '|' + Math.round(w.bbox.y0 / 4);
      if (seen.has(key)) continue;
      seen.add(key);
      out.push(w);
    }
    return out;
  }

  /** 按空间邻近把词聚成“一整条标注”。 */
  function clusterWords(words) {
    const ws = words.slice().sort((a, b) => (a.bbox.y0 - b.bbox.y0) || (a.bbox.x0 - b.bbox.x0));
    const clusters = [];
    for (const w of ws) {
      let hit = null;
      for (const cl of clusters) {
        const oy = Math.min(cl.y1, w.bbox.y1) - Math.max(cl.y0, w.bbox.y0);
        const minH = Math.min(cl.y1 - cl.y0, w.bbox.y1 - w.bbox.y0);
        if (oy < minH * 0.25) continue;
        const gapX = Math.max(0, Math.max(cl.x0, w.bbox.x0) - Math.min(cl.x1, w.bbox.x1));
        const maxH = Math.max(cl.y1 - cl.y0, w.bbox.y1 - w.bbox.y0);
        if (gapX <= maxH * 1.5) { hit = cl; break; }
      }
      if (hit) {
        hit.words.push(w);
        hit.x0 = Math.min(hit.x0, w.bbox.x0);
        hit.x1 = Math.max(hit.x1, w.bbox.x1);
        hit.y0 = Math.min(hit.y0, w.bbox.y0);
        hit.y1 = Math.max(hit.y1, w.bbox.y1);
      } else {
        clusters.push({ words: [w], x0: w.bbox.x0, x1: w.bbox.x1, y0: w.bbox.y0, y1: w.bbox.y1 });
      }
    }
    clusters.sort((a, b) => (a.y0 - b.y0) || (a.x0 - b.x0));
    // 去掉包含在其它框内的小碎片
    for (let i = clusters.length - 1; i >= 0; i--) {
      const a = clusters[i];
      for (let j = 0; j < clusters.length; j++) {
        if (i === j) continue;
        const b = clusters[j];
        const inside = a.x0 >= b.x0 - 4 && a.x1 <= b.x1 + 4 && a.y0 >= b.y0 - 4 && a.y1 <= b.y1 + 4;
        if (inside) { clusters.splice(i, 1); break; }
      }
    }
    return clusters;
  }

  /** 裁剪 + 放大，并按 mode 预处理：raw 原样 / bin 固定阈值 / inv 反相 / auto 自适应二值。 */
  function cropVariant(src, box, scale, mode) {
    const pad = Math.max(8, Math.round(Math.max(box.w, box.h) * 0.12));
    const x = Math.max(0, box.x - pad);
    const y = Math.max(0, box.y - pad);
    const w = Math.min(src.width - x, box.w + pad * 2);
    const h = Math.min(src.height - y, box.h + pad * 2);
    const out = makeCanvas(w * scale, h * scale);
    const ctx = out.getContext('2d', { willReadFrequently: true });
    ctx.imageSmoothingEnabled = true;
    ctx.imageSmoothingQuality = 'high';
    ctx.drawImage(src, x, y, w, h, 0, 0, out.width, out.height);
    if (mode === 'bin' || mode === 'inv') {
      const imgData = ctx.getImageData(0, 0, out.width, out.height);
      const d = imgData.data;
      for (let i = 0; i < d.length; i += 4) {
        const l = 0.299 * d[i] + 0.587 * d[i + 1] + 0.114 * d[i + 2];
        const v = mode === 'bin' ? (l < 50 ? 0 : 255) : (255 - l);
        d[i] = v; d[i + 1] = v; d[i + 2] = v; d[i + 3] = 255;
      }
      ctx.putImageData(imgData, 0, 0);
    } else if (mode === 'dark' || mode === 'light') {
      autoBinarize(out, mode);
    }
    return out;
  }

  /** 自适应二值：用边框一圈的亮度中位数当背景，prefer 指定笔画是“比背景暗”还是“比背景亮”。 */
  function autoBinarize(canvas, prefer) {
    const w = canvas.width, h = canvas.height;
    const ctx = canvas.getContext('2d', { willReadFrequently: true });
    const imgData = ctx.getImageData(0, 0, w, h);
    const d = imgData.data;
    const N = w * h;
    const lum = new Uint8Array(N);
    const hist = new Uint32Array(256);
    let ringN = 0;
    const bw = Math.max(2, Math.round(w * 0.12)), bh = Math.max(2, Math.round(h * 0.12));
    for (let y = 0; y < h; y++) {
      const nearEdgeY = y < bh || y >= h - bh;
      for (let x = 0; x < w; x++) {
        const i = y * w + x;
        const l = (0.299 * d[i * 4] + 0.587 * d[i * 4 + 1] + 0.114 * d[i * 4 + 2]) | 0;
        lum[i] = l;
        if (nearEdgeY || x < bw || x >= w - bw) { hist[l]++; ringN++; }
      }
    }
    let acc = 0, median = 128;
    for (let v = 0; v < 256; v++) {
      acc += hist[v];
      if (acc * 2 >= ringN) { median = v; break; }
    }
    const t = prefer === 'dark' ? Math.max(8, median - 55) : Math.min(250, median + 55);
    for (let i = 0; i < N; i++) {
      const ink = prefer === 'dark' ? lum[i] <= t : lum[i] >= t;
      const v = ink ? 0 : 255;
      d[i * 4] = v; d[i * 4 + 1] = v; d[i * 4 + 2] = v; d[i * 4 + 3] = 255;
    }
    ctx.putImageData(imgData, 0, 0);
  }

  function thumbOf(src, box) {
    const pad = Math.max(6, Math.round(Math.max(box.w, box.h) * 0.14));
    const x = Math.max(0, box.x - pad);
    const y = Math.max(0, box.y - pad);
    const w = Math.min(src.width - x, box.w + pad * 2);
    const h = Math.min(src.height - y, box.h + pad * 2);
    const scale = Math.min(1, 240 / w);
    const out = makeCanvas(w * scale, h * scale);
    out.getContext('2d').drawImage(src, x, y, w, h, 0, 0, out.width, out.height);
    return out.toDataURL('image/jpeg', 0.82);
  }

  async function createWorker(lang, onProgress, digitsOnly) {
    if (!global.Tesseract) throw new Error('OCR 库未加载，请检查网络后刷新');
    onProgress && onProgress('加载 OCR 引擎（首次需下载几 MB，稍等）…');
    const worker = await global.Tesseract.createWorker(lang, 1, {
      logger: m => {
        if (!m) return;
        if (m.status === 'loading tesseract core') onProgress && onProgress('下载识别引擎…');
        else if (m.status === 'loading language traineddata') onProgress && onProgress('下载语言数据（首次较慢）…');
        else if (m.status === 'initializing api') onProgress && onProgress('初始化识别…');
      },
    });
    if (digitsOnly) {
      await worker.setParameters({
        tessedit_char_whitelist: '0123456789*xX ',
        tessedit_pageseg_mode: '11',
        preserve_interword_spaces: '1',
        load_system_dawg: '0',
        load_freq_dawg: '0',
      });
    } else {
      await worker.setParameters({
        tessedit_pageseg_mode: '7',
        preserve_interword_spaces: '1',
      });
    }
    return worker;
  }

  function scoreText(text, parts) {
    return parts.length * 10 + (/\*/.test(text) ? 3 : 0) + (/\d/.test(text) ? 1 : 0);
  }

  /** 荧光高亮路径：重建字形 → 找词 → 聚成标注 → 逐条 OCR。 */
  async function recognizeGlow(canvas, gm, glyphs, debug, onProgress) {
    const composed = composeGlyphs(gm, glyphs);
    const worker = await createWorker('eng', onProgress, true);
    const rows = [];
    try {
      onProgress && onProgress('识别标注文字…');
      const res = await worker.recognize(composed);
      const words = collectWords(res.data).filter(w => /[\d*Xx]/.test(w.text));
      const clusters = clusterWords(words).filter(c => {
        const w = c.x1 - c.x0, h = c.y1 - c.y0;
        return w > 20 && h > 12 && w / h < 14;
      });
      debug.labels = clusters.length;

      await worker.setParameters({ tessedit_pageseg_mode: '7' });
      for (let i = 0; i < Math.min(clusters.length, 20); i++) {
        const cl = clusters[i];
        onProgress && onProgress(`识别标注 ${i + 1}/${clusters.length} …`);
        const box = { x: cl.x0, y: cl.y0, w: cl.x1 - cl.x0, h: cl.y1 - cl.y0 };
        // 贴到图片右边缘的框常把边缘杂物读成数字，先往里收一点
        const boxT = (box.x + box.w >= gm.W - 40)
          ? { x: box.x, y: box.y, w: box.w - Math.round(gm.W * 0.02), h: box.h }
          : box;
        const s = Math.min(3, Math.max(1.5, 240 / boxT.h));
        // 字形可能漏掉细笔画（如“1”），放宽一圈再读一次
        const wide = {
          x: Math.max(0, boxT.x - Math.round(boxT.h * 0.15)),
          y: Math.max(0, boxT.y - Math.round(boxT.h * 0.1)),
          w: boxT.w + Math.round(boxT.h * 0.45),
          h: boxT.h + Math.round(boxT.h * 0.2),
        };
        const variants = [
          cropVariant(canvas, wide, s, 'bin'),
          cropVariant(canvas, boxT, s, 'raw'),
          cropVariant(canvas, boxT, s, 'bin'),
          cropVariant(composed, boxT, 2, 'raw'),
        ];
        // 三种预处理各识别一次，按“解析结果”投票，取票数最高者
        const votes = new Map();
        let texts = [];
        let fallback = { text: '', parts: [] };
        for (let vi = 0; vi < variants.length; vi++) {
          let text = '';
          try {
            const r = await worker.recognize(variants[vi]);
            text = (r.data && r.data.text ? r.data.text : '').replace(/\s+/g, ' ').trim();
          } catch (e) { /* 单块失败不影响其它 */ }
          texts.push(text);
          const parts = plausibleParts(text, global.CardParse.parseLabelText(text));
          if (!parts.length) continue;
          const key = parts.map(p => `${p.w}x${p.h}x${p.qty}`).join('|');
          const rec = votes.get(key) || { parts, count: 0, text };
          rec.count += vi === 0 ? 2 : 1; // 放宽框不容易漏细笔画，加权
          if (!rec.text) rec.text = text;
          votes.set(key, rec);
          if (scoreText(text, parts) > scoreText(fallback.text, fallback.parts)) {
            fallback = { text, parts };
          }
        }
        let chosen = fallback;
        if (votes.size) {
          // 票数相同的情况下，优先位数更多的读法（“5*2”多半是漏了“1”）
          const digits = ps => ps.reduce((sum, p) => sum + String(p.w).length + String(p.h).length, 0);
          const qtyOf = ps => ps.reduce((sum, p) => sum + (p.qty || 1), 0);
          const sorted = [...votes.values()].sort((a, b) => {
            if (b.count !== a.count) return b.count - a.count;
            const d = digits(b.parts) - digits(a.parts);
            if (d !== 0) return d;
            const q = qtyOf(b.parts) - qtyOf(a.parts);
            if (q !== 0) return q;
            return String(b.text).length - String(a.text).length;
          });
          chosen = { text: sorted[0].text, parts: sorted[0].parts };
        } else if (!fallback.text) {
          const nonEmpty = texts.find(t => t);
          chosen = { text: nonEmpty || '', parts: [] };
        }
        debug.texts.push(chosen.text + (chosen.parts.length ? '' : ' ✗'));
        rows.push({ raw: chosen.text, parts: chosen.parts, qty: 0, box, thumb: thumbOf(canvas, box) });
      }
    } finally {
      await worker.terminate();
    }

    // 纯数量标注（X2 / X10）挂到最近的尺寸行上
    const qtyRows = rows.filter(r => !r.parts.length && /^[xX]\s*\d{1,3}$/.test((r.raw || '').trim()));
    for (const q of qtyRows) {
      const n = parseInt(q.raw.replace(/[^0-9]/g, ''), 10);
      if (!(n > 0)) continue;
      let target = null, bestDist = Infinity;
      for (const r of rows) {
        if (r === q || (!r.parts.length && !/^\d/.test((r.raw || '').trim()))) continue;
        const dx = Math.max(0, Math.max(r.box.x, q.box.x) - Math.min(r.box.x + r.box.w, q.box.x + q.box.w));
        const dy = Math.max(0, Math.max(r.box.y, q.box.y) - Math.min(r.box.y + r.box.h, q.box.y + q.box.h));
        const dist = Math.hypot(dx, dy);
        const limit = Math.max(r.box.h, q.box.h) * 3.2;
        if (dist <= limit && dist < bestDist) { bestDist = dist; target = r; }
      }
      if (!target) continue;
      if (target.parts.length) target.parts[target.parts.length - 1].qty = n;
      else target.qty = n;
      q.consumed = true;
    }

    const finalRows = [];
    for (const r of rows) {
      if (r.consumed) continue;
      if (!r.parts.length && (r.raw || '').replace(/[^0-9]/g, '').length < 2) continue; // 明显噪声
      finalRows.push({ raw: r.raw, parts: r.parts, qty: r.qty || 1, thumb: r.thumb });
    }

    return { rows: finalRows, mode: 'glow', debug };
  }

  /**
   * 识别一张图。
   * 返回 { rows: [{ raw, parts, qty, thumb }], mode: 'glow' | 'generic' | 'none', debug }
   */
  async function recognize(file, onProgress) {
    const img = await loadImage(file);
    const scale = Math.min(2, Math.max(1, 1600 / img.naturalWidth));
    const canvas = makeCanvas(img.naturalWidth * scale, img.naturalHeight * scale);
    const ctx = canvas.getContext('2d');
    ctx.imageSmoothingEnabled = true;
    ctx.imageSmoothingQuality = 'high';
    ctx.drawImage(img, 0, 0, canvas.width, canvas.height);

    const gm = analyze(canvas);
    const debug = {
      greenRatio: +gm.greenRatio.toFixed(4),
      redRatio: +gm.redRatio.toFixed(4),
      labels: 0,
      texts: [],
    };

    if (gm.greenRatio >= 0.0008) {
      const glyphs = findGlyphs(gm, Math.max(24, Math.round(gm.W / 45)));
      if (glyphs.length >= 6) {
        const res = await recognizeGlow(canvas, gm, glyphs, debug, onProgress);
        if (res.rows.length) return res;
      }
    }
    return recognizeAnnotations(canvas, gm, debug, onProgress);
  }

  global.CardOcr = { recognize };
})(window);
