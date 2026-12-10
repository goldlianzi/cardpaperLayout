/* 解析粘贴进来的 SVG 模板：物理尺寸换算、简单清洗、预览/导出共用的序列化。 */
(function (global) {
  'use strict';
  const PX_PER_MM = 96 / 25.4;

  /** "210mm" / "21cm" / "793" / "595pt" → mm；无法解析返回 null。 */
  function parseLength(v) {
    if (!v) return null;
    const m = String(v).trim().match(/^([+-]?\d*\.?\d+)\s*(mm|cm|in|pt|pc|px)?$/i);
    if (!m) return null;
    const n = parseFloat(m[1]);
    if (!isFinite(n)) return null;
    const u = (m[2] || 'px').toLowerCase();
    if (u === 'mm') return n;
    if (u === 'cm') return n * 10;
    if (u === 'in') return n * 25.4;
    if (u === 'pt') return n * 25.4 / 72;
    if (u === 'pc') return n * 25.4 / 6;
    return n / PX_PER_MM;
  }

  /**
   * 求一页 SVG 的物理尺寸（mm）。
   * - 宽度/高度带单位：按单位换算；
   * - 宽度/高度是不带单位的数字且和 viewBox 尺寸一致：按毫米算（width="210" 这种模板写法）；
   * - 只有 viewBox：按 1 单位 = 1 mm 算（卡纸模板常见写法）。
   */
  function pageSize(svg) {
    const vb = (svg.getAttribute('viewBox') || '').trim().split(/[\s,]+/).map(Number);
    const hasVb = vb.length === 4 && vb.every(Number.isFinite) && vb[2] > 0 && vb[3] > 0;
    const wRaw = (svg.getAttribute('width') || '').trim();
    const hRaw = (svg.getAttribute('height') || '').trim();
    let w = parseLength(wRaw), h = parseLength(hRaw);
    if (hasVb) {
      const bare = /^[+-]?\d*\.?\d+$/;
      if (bare.test(wRaw) && Math.abs(parseFloat(wRaw) - vb[2]) < 0.5) w = vb[2];
      if (bare.test(hRaw) && Math.abs(parseFloat(hRaw) - vb[3]) < 0.5) h = vb[3];
    }
    if (!(w > 0) && hasVb) w = vb[2];
    if (!(h > 0) && hasVb) h = vb[3];
    if (!(w > 0) || !(h > 0)) return null;
    return { wmm: Math.round(w * 10) / 10, hmm: Math.round(h * 10) / 10 };
  }

  /** 去掉会执行或引外链的东西；预览/导出都走 <img>，这里只是保险。 */
  function sanitize(svg) {
    svg.querySelectorAll('script, foreignObject, iframe, object, embed').forEach(n => n.remove());
    svg.querySelectorAll('*').forEach(el => {
      for (const a of Array.from(el.attributes)) {
        const name = a.name.toLowerCase();
        if (name.startsWith('on')) el.removeAttribute(a.name);
        else if ((name === 'href' || name === 'xlink:href') && /^\s*javascript:/i.test(a.value)) el.removeAttribute(a.name);
      }
    });
  }

  function serialize(svg) {
    const clone = svg.cloneNode(true);
    clone.setAttribute('xmlns', 'http://www.w3.org/2000/svg');
    return new XMLSerializer().serializeToString(clone);
  }

  function dataUrl(svgStr) {
    return 'data:image/svg+xml;charset=utf-8,' + encodeURIComponent(svgStr);
  }

  /**
   * 从粘贴文本里找出所有顶层 <svg>，每段算一页。
   * 没有任何 svg 时返回 null（交给原来的文字清单解析）。
   */
  function parse(text) {
    const src = String(text || '');
    if (!/<svg[\s>]/i.test(src)) return null;
    const doc = new DOMParser().parseFromString(src, 'text/html');
    const all = Array.from(doc.querySelectorAll('svg'));
    const tops = all.filter(s => !(s.parentElement && s.parentElement.closest('svg')));
    const pages = [];
    for (const svg of tops) {
      const size = pageSize(svg);
      if (!size) continue;
      sanitize(svg);
      pages.push({ svg: serialize(svg), wmm: size.wmm, hmm: size.hmm });
    }
    return pages;
  }

  global.CardSvgTemplate = { parse, dataUrl, pageSize };
})(window);
