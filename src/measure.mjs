/**
 * Measuring a copied section, so Forge can rebuild it from its own blocks with the same look.
 *
 * The copy itself keeps the original markup. This adds, for each section, what a browser actually
 * drew: the section's structure (columns and the pieces in them: headings, text, buttons,
 * pictures, icons) and each piece's size, position, colors and type styles at three screen widths.
 * Forge's converter writes those numbers into layout blocks (exact sizes and colors) and checks
 * the result against the copy. Nothing here changes the page.
 */

/** Screen widths measured: Forge's computer, tablet and phone layouts. */
export const SCREENS = { desktop: 1440, tablet: 820, phone: 390 };
export const MEASURE_VERSION = 1;

/**
 * Runs in the page. `names` are the data-imp names of the sections (set by extract()).
 * mode "walk": decide each section's structure (at the widest screen) → { name: structure }.
 * mode "measure": read sizes and styles for those structures at the current width.
 */
function inPage({ mode, names, structures }) {
  const cs = (e) => getComputedStyle(e);
  const vis = (e) => {
    const r = e.getBoundingClientRect(),
      s = cs(e);
    return r.width > 0 && r.height > 0 && s.display !== "none" && s.visibility !== "hidden";
  };
  const abs = (e) => ["absolute", "fixed"].includes(cs(e).position);
  const kids = (e) => [...e.children].filter((c) => vis(c) && !abs(c));
  const hasText = (e) => e.textContent.trim().length > 0;
  const px = (v) => parseFloat(v) || 0;
  const cv = document.createElement("canvas");
  cv.width = cv.height = 1;
  const cx = cv.getContext("2d", { willReadFrequently: true });
  const rgba = (c) => {
    cx.clearRect(0, 0, 1, 1);
    cx.fillStyle = "rgba(0,0,0,0)";
    cx.fillStyle = c;
    cx.fillRect(0, 0, 1, 1);
    const d = cx.getImageData(0, 0, 1, 1).data;
    return [d[0], d[1], d[2], d[3]];
  };
  const boxed = (e) => {
    const s = cs(e);
    return rgba(s.backgroundColor)[3] > 0 || px(s.borderTopWidth) > 0;
  };
  const isBtn = (e) => /^(a|button)$/i.test(e.tagName) && boxed(e) && px(cs(e).paddingLeft) > 0;
  const kind = (e) => {
    const t = e.tagName.toLowerCase();
    if (/^h[1-6]$/.test(t)) return "heading";
    if (t === "img") return "image";
    if (t === "form") return "form";
    if (t === "a" || t === "button") return isBtn(e) ? "button" : "link";
    if (t === "svg") return "icon";
    if (!hasText(e))
      return e.querySelector("svg") && !e.querySelector("img,form")
        ? "icon"
        : e.children.length === 0 && boxed(e)
          ? "bar"
          : e.children.length === 0
            ? "skip"
            : null;
    if ([...e.children].every((c) => /^(span|strong|em|b|i|br|u|small|forge-text)$/i.test(c.tagName) || (c.tagName === "A" && cs(c).display === "inline")))
      return "text";
    return null;
  };
  const pathOf = (root, e) => {
    const p = [];
    for (let n = e; n !== root; n = n.parentElement) p.unshift([...n.parentElement.children].indexOf(n));
    return p;
  };
  const at = (root, p) => p.reduce((n, i) => n.children[i], root);
  const isRow = (e) => {
    const k = kids(e);
    if (k.length < 2 || !/grid|flex/.test(cs(e).display)) return false;
    if (k.every((c) => ["button", "link"].includes(kind(c)))) return false;
    const a = k[0].getBoundingClientRect(),
      b = k[1].getBoundingClientRect();
    return b.left >= a.right - 1;
  };
  const walk = (root) => {
    const columns = [];
    let loose = null;
    let bg = null;
    for (const img of root.querySelectorAll("img"))
      if (abs(img) && img.getBoundingClientRect().height >= root.getBoundingClientRect().height - 2) bg = pathOf(root, img);
    const leaves = (e, out) => {
      const k = kind(e);
      if (k === "skip") return;
      if (k) return void out.push({ kind: k, path: pathOf(root, e) });
      const ks = kids(e);
      if (ks.length && ks.every((c) => kind(c) === "button"))
        return void out.push({ kind: "buttons", path: pathOf(root, e), items: ks.map((c) => pathOf(root, c)) });
      for (const c of ks) leaves(c, out);
    };
    const top = (e) => {
      const k = kind(e);
      if (!k && isRow(e)) {
        loose = null;
        for (const c of kids(e)) {
          const col = { path: pathOf(root, c), row: pathOf(root, e), leaves: [] };
          leaves(c, col.leaves);
          columns.push(col);
        }
        return;
      }
      if (!k && kids(e).some((c) => !kind(c) && (isRow(c) || kids(c).some((g) => !kind(g))))) {
        for (const c of kids(e)) top(c);
        return;
      }
      if (!loose) columns.push((loose = { path: null, leaves: [] }));
      leaves(e, loose.leaves);
    };
    let c = root;
    while (kids(c).length === 1 && !kind(kids(c)[0]) && !isRow(kids(c)[0])) c = kids(c)[0];
    for (const k of kids(c)) top(k);
    return { bg, container: pathOf(root, c), columns };
  };
  const measure = (root, st) => {
    const box = (e) => {
      const r = e.getBoundingClientRect(),
        s = cs(e);
      return {
        x: r.left,
        y: r.top + scrollY,
        w: r.width,
        h: r.height,
        bg: rgba(s.backgroundColor),
        pad: [s.paddingTop, s.paddingRight, s.paddingBottom, s.paddingLeft].map(px),
        radius: px(s.borderTopLeftRadius),
        bw: [s.borderTopWidth, s.borderRightWidth, s.borderBottomWidth, s.borderLeftWidth].map(px),
        bc: rgba(s.borderTopColor),
        shadow: s.boxShadow,
        display: s.display,
        dir: s.flexDirection,
        gap: [px(s.rowGap), px(s.columnGap)],
        maxw: s.maxWidth,
        opacity: s.opacity,
      };
    };
    const text = (e) => {
      let t = e;
      while (t.children.length === 1 && ![...t.childNodes].some((n) => n.nodeType === 3 && n.textContent.trim())) t = t.children[0];
      const s = cs(t);
      return {
        size: px(s.fontSize),
        weight: +s.fontWeight,
        color: rgba(s.color),
        lh: s.lineHeight === "normal" ? 1.2 : px(s.lineHeight) / px(s.fontSize),
        ls: s.letterSpacing === "normal" ? 0 : px(s.letterSpacing) / px(s.fontSize),
        tt: s.textTransform,
        align: s.textAlign,
        font: s.fontFamily.split(",")[0].replace(/["']/g, "").trim(),
        deco: s.textDecorationLine,
        ws: s.whiteSpace,
      };
    };
    const leaf = (l, colEl) => {
      const e = at(root, l.path);
      let mw = Infinity;
      for (let n = e; n && n !== colEl && n !== root; n = n.parentElement) {
        const m = cs(n).maxWidth;
        if (m.endsWith("px")) mw = Math.min(mw, px(m));
      }
      const o = {
        ...l,
        tag: e.tagName.toLowerCase(),
        box: box(e),
        text: text(e),
        inner: (e.innerText || "").trim(),
        mw: mw === Infinity ? null : mw,
        href: e.getAttribute("href"),
      };
      if (l.items)
        o.items = l.items.map((p) => {
          const b = at(root, p);
          return { box: box(b), text: text(b), label: b.innerText.trim(), href: b.getAttribute("href") };
        });
      if (l.kind === "button") o.items = [{ box: box(e), text: text(e), label: e.innerText.trim(), href: e.getAttribute("href") }];
      if (l.kind === "icon") {
        const svg = e.tagName.toLowerCase() === "svg" ? e : e.querySelector("svg");
        const c = svg.cloneNode(true);
        [...c.attributes].forEach((a) => /^(class|ln-|lindo-|data-)/.test(a.name) && c.removeAttribute(a.name));
        o.svg = c.outerHTML;
        o.svgBox = box(svg);
        o.svgColor = rgba(cs(svg).color);
      }
      if (l.kind === "image") {
        o.src = e.getAttribute("src");
        o.alt = e.getAttribute("alt") || "";
      }
      return o;
    };
    const only = kids(root);
    const sec = root.tagName === "SECTION" ? root : only.length === 1 && only[0].tagName === "SECTION" ? only[0] : root;
    const bgEl = st.bg && at(root, st.bg);
    let wrap = sec;
    for (let n = sec; n; n = kids(n).length === 1 ? kids(n)[0] : null) {
      const q = cs(n);
      if (px(q.paddingLeft) > 0 || q.maxWidth.endsWith("px")) {
        wrap = n;
        break;
      }
    }
    return {
      section: box(sec),
      container: box(wrap),
      bg: bgEl ? { src: bgEl.getAttribute("src"), alt: bgEl.getAttribute("alt") || "" } : null,
      columns: st.columns.map((c) => {
        const colEl = c.path ? at(root, c.path) : null;
        return { box: colEl ? box(colEl) : null, row: c.row ? box(at(root, c.row)) : null, leaves: c.leaves.map((l) => leaf(l, colEl)) };
      }),
    };
  };

  const out = {};
  for (const name of names) {
    const root = document.querySelector(`[data-imp="${name}"]`);
    if (!root) continue;
    try {
      if (mode === "walk") out[name] = walk(root);
      else if (structures[name]) out[name] = measure(root, structures[name]);
    } catch (e) {
      out[name] = { error: String(e?.message ?? e) };
    }
  }
  return out;
}

/**
 * Measure every section of the page that extract() just split up. Adds `measure` to each section
 * region: { v, structure, screens: { desktop, tablet, phone } }. A section that can't be measured
 * is left without it; copying never fails because of measuring. Leaves the window at 1440 wide.
 */
export async function measureSections(page, regions) {
  const names = regions.sections.map((s) => s.name);
  if (!names.length) return 0;
  const structures = await page.evaluate(inPage, { mode: "walk", names });
  const screens = {};
  for (const [screen, width] of Object.entries(SCREENS)) {
    if (width !== 1440) {
      await page.setViewportSize({ width, height: 900 });
      await page.waitForTimeout(350);
    }
    screens[screen] = await page.evaluate(inPage, { mode: "measure", names, structures });
  }
  await page.setViewportSize({ width: 1440, height: 900 });
  await page.waitForTimeout(300);
  let done = 0;
  for (const s of regions.sections) {
    const st = structures[s.name];
    if (!st || st.error || !st.columns?.length) continue;
    const per = Object.fromEntries(Object.keys(SCREENS).map((k) => [k, screens[k]?.[s.name]]));
    if (Object.values(per).some((m) => !m || m.error)) continue;
    s.measure = { v: MEASURE_VERSION, structure: st, screens: per };
    done++;
  }
  return done;
}
