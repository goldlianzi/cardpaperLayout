/* 多纸张二维排样（MaxRects 装箱）+ 自动分页。所有单位：mm。 */
(function (global) {
  'use strict';
  const EPS = 1e-6;

  function cmp(a, b) {
    for (let i = 0; i < a.length; i++) {
      if (a[i] < b[i] - EPS) return -1;
      if (a[i] > b[i] + EPS) return 1;
    }
    return 0;
  }

  function contains(outer, inner) {
    return inner.x >= outer.x - EPS && inner.y >= outer.y - EPS &&
      inner.x + inner.w <= outer.x + outer.w + EPS &&
      inner.y + inner.h <= outer.y + outer.h + EPS;
  }

  function sameRect(a, b) {
    return Math.abs(a.x - b.x) < EPS && Math.abs(a.y - b.y) < EPS &&
      Math.abs(a.w - b.w) < EPS && Math.abs(a.h - b.h) < EPS;
  }

  function pruneFree(rects) {
    const out = [];
    for (let i = 0; i < rects.length; i++) {
      const a = rects[i];
      if (a.w <= EPS || a.h <= EPS) continue;
      let redundant = false;
      for (let j = 0; j < rects.length; j++) {
        if (i === j) continue;
        const b = rects[j];
        if (b.w <= EPS || b.h <= EPS) continue;
        if (contains(b, a)) {
          // 完全相同则保留靠前的，避免互相删除
          if (!sameRect(a, b)) { redundant = true; break; }
          if (j < i) { redundant = true; break; }
        }
      }
      if (!redundant) out.push(a);
    }
    return out;
  }

  function PagePacker(w, h) {
    this.free = [{ x: 0, y: 0, w: w, h: h }];
  }

  /* 在空闲矩形中为 w×h 找一个最佳位置（Best Short Side Fit） */
  PagePacker.prototype.evaluate = function (w, h) {
    let best = null;
    for (const fr of this.free) {
      const leftoverW = fr.w - w;
      const leftoverH = fr.h - h;
      if (leftoverW >= -EPS && leftoverH >= -EPS) {
        const s = [Math.min(leftoverW, leftoverH), Math.max(leftoverW, leftoverH), fr.y + h, fr.x];
        if (!best || cmp(s, best.s) < 0) {
          best = { s, x: fr.x, y: fr.y };
        }
      }
    }
    return best;
  };

  PagePacker.prototype.commit = function (rect) {
    const next = [];
    for (const fr of this.free) {
      const noOverlap =
        rect.x >= fr.x + fr.w - EPS || fr.x >= rect.x + rect.w - EPS ||
        rect.y >= fr.y + fr.h - EPS || fr.y >= rect.y + rect.h - EPS;
      if (noOverlap) { next.push(fr); continue; }
      if (rect.x > fr.x + EPS) next.push({ x: fr.x, y: fr.y, w: rect.x - fr.x, h: fr.h });
      if (rect.x + rect.w < fr.x + fr.w - EPS) next.push({ x: rect.x + rect.w, y: fr.y, w: fr.x + fr.w - (rect.x + rect.w), h: fr.h });
      if (rect.y > fr.y + EPS) next.push({ x: fr.x, y: fr.y, w: fr.w, h: rect.y - fr.y });
      if (rect.y + rect.h < fr.y + fr.h - EPS) next.push({ x: fr.x, y: rect.y + rect.h, w: fr.w, h: fr.y + fr.h - (rect.y + rect.h) });
    }
    this.free = pruneFree(next);
  };

  /**
   * 排版入口。
   * @param {Array} instances [{ w, h, rotatable, ref }] 原始尺寸（mm）
   * @param {Object} opts { pageW, pageH, margin, gap, allowRotate }
   */
  function layout(instances, opts) {
    const pageW = opts.pageW, pageH = opts.pageH;
    const margin = opts.margin, gap = opts.gap;
    const usableW = pageW - margin * 2;
    const usableH = pageH - margin * 2;

    const oversized = [];
    const queue = [];
    for (const it of instances) {
      const rot = !!opts.allowRotate && Math.abs(it.w - it.h) > 0.01;
      const fitW = it.w + gap, fitH = it.h + gap;
      const fits =
        (fitW <= usableW + EPS && fitH <= usableH + EPS) ||
        (rot && fitH <= usableW + EPS && fitW <= usableH + EPS);
      if (!fits) { oversized.push(it); continue; }
      queue.push({ ref: it.ref, instanceIndex: it.instanceIndex, w: it.w, h: it.h, rot });
    }

    queue.sort((a, b) => {
      const d = Math.max(b.w, b.h) - Math.max(a.w, a.h);
      if (Math.abs(d) > EPS) return d;
      return b.w * b.h - a.w * a.h;
    });

    const pages = [];
    let guard = 0;
    while (queue.length && guard++ < 300) {
      const packer = new PagePacker(usableW, usableH);
      const placed = [];
      const rest = [];
      for (const it of queue) {
        let best = null;
        const orients = [[it.w, it.h, false]];
        if (it.rot) orients.push([it.h, it.w, true]);
        for (const o of orients) {
          const cand = packer.evaluate(o[0] + gap, o[1] + gap);
          if (cand && (!best || cmp(cand.s, best.s) < 0)) {
            best = { s: cand.s, x: cand.x, y: cand.y, fitW: o[0] + gap, fitH: o[1] + gap, ow: o[0], oh: o[1], rot: o[2] };
          }
        }
        if (best) {
          packer.commit({ x: best.x, y: best.y, w: best.fitW, h: best.fitH });
          placed.push({
            ref: it.ref,
            instanceIndex: it.instanceIndex,
            x: best.x + margin,
            y: best.y + margin,
            w: best.ow,
            h: best.oh,
            rotated: best.rot,
          });
        } else {
          rest.push(it);
        }
      }
      if (!placed.length) { oversized.push(...rest.map(r => ({ ref: r.ref, w: r.w, h: r.h }))); break; }
      pages.push({ items: placed, free: packer.free.map(r => ({ x: r.x, y: r.y, w: r.w, h: r.h })) });
      queue.length = 0;
      queue.push(...rest);
    }

    const usableArea = usableW * usableH;
    for (const pg of pages) {
      pg.area = pg.items.reduce((s, it) => s + it.w * it.h, 0);
      pg.usableArea = usableArea;
    }
    return { pages, oversized, usable: { w: usableW, h: usableH }, margin, gap };
  }

  global.CardPacker = { layout };
})(window);
