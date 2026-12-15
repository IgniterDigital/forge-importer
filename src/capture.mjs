/**
 * Copying a running site exactly: every page is opened in a headless browser, scrolled so lazy
 * pictures and animations settle, then its markup is split into header, sections and footer. The
 * CSS the pages actually use is kept with its media queries (so the copy stays responsive), and
 * every picture, font and video it needs is saved.
 */
import { createHash } from "node:crypto";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { chromium } from "playwright-core";

const SKIP_PATH = /\/(admin|login|logout|signin|sign-in|signup|sign-up|auth|account|dashboard|api|cart|checkout|wp-admin|wp-login)(\/|$)/i;
const SKIP_EXT = /\.(pdf|zip|png|jpe?g|gif|webp|avif|svg|mp4|webm|mp3|docx?|xlsx?|pptx?|xml|txt|json|ics)$/i;
const ASSET_TYPES = /^(image|font|video|audio)\/|^application\/(font|x-font|vnd\.ms-fontobject|octet-stream)/;
const MAX_ASSET = 100 * 1024 * 1024; // Forge media takes files up to 100 MB

/** Runs in the page: tidy the DOM, split it into regions and sections, gather the CSS rules used. */
function extract() {
  const abs = (u, base = location.href) => {
    try {
      return new URL(u, base).href;
    } catch {
      return u;
    }
  };
  const local = (u) => {
    try {
      const x = new URL(u, location.href);
      return x.origin === location.origin ? x.pathname + x.search + x.hash : x.href;
    } catch {
      return u;
    }
  };
  const fixUrls = (text, base) =>
    text.replace(/url\(\s*(['"]?)([^'")]+)\1\s*\)/g, (m, q, u) => (u.startsWith("data:") || u.startsWith("#") ? m : `url("${abs(u, base)}")`));
  const report = [];
  const note = (kind, detail) => report.push({ kind, detail: String(detail).slice(0, 200) });

  // ---- Finished state: animations at their end, lazy pictures loaded.
  for (const el of document.querySelectorAll("*")) {
    const cs = getComputedStyle(el);
    if (cs.opacity === "0" && el.style.opacity === "0" && el.getBoundingClientRect().height > 0) el.style.opacity = "1";
    if (el.style.transform && /translate|scale/.test(el.style.transform) && el.style.opacity === "1") el.style.transform = "none";
  }

  // Pictures the site itself couldn't show (a file stored somewhere this copy can't reach).
  for (const img of document.images)
    if (img.complete && img.naturalWidth === 0 && img.getAttribute("src") && img.getBoundingClientRect().width > 0)
      note("missing-image", `A picture didn't load on the original site (${img.alt || img.currentSrc || img.src}). Add it in the editor.`);

  // Video settings a site sets from code (React sets "muted" that way) are written onto the tag,
  // or a copied background video would never start: browsers only autoplay muted videos.
  for (const v of document.querySelectorAll("video")) {
    for (const [prop, attr] of [["muted", "muted"], ["autoplay", "autoplay"], ["loop", "loop"], ["playsInline", "playsinline"], ["controls", "controls"]])
      if (v[prop]) v.setAttribute(attr, "");
  }

  // ---- Tidy: nothing that runs code; absolute media URLs; site links as paths.
  const doomed = document.querySelectorAll("script, noscript, template, link[rel=preload], link[rel=modulepreload], [data-imp-popup]");
  doomed.forEach((n) => n.remove());
  for (const f of document.querySelectorAll("iframe")) {
    const src = f.getAttribute("src") ?? "";
    note("iframe", /google\.[^/]+\/maps|maps\.google/.test(src) ? `Google map: ${src}` : /youtube|vimeo/.test(src) ? `Video: ${src}` : `Embedded page: ${src}`);
    f.setAttribute("data-imp-iframe", abs(src));
  }
  for (const c of document.querySelectorAll("canvas")) note("canvas", c.className || "canvas");
  for (const pic of document.querySelectorAll("picture")) {
    const img = pic.querySelector("img");
    if (img) pic.replaceWith(img);
  }
  for (const img of document.querySelectorAll("img")) {
    const src = img.currentSrc || img.getAttribute("src") || "";
    if (src) img.setAttribute("src", abs(src));
    img.removeAttribute("srcset");
    img.removeAttribute("sizes");
    img.removeAttribute("data-src");
    if (img.getAttribute("loading") === "lazy") img.removeAttribute("loading");
  }
  for (const el of document.querySelectorAll("video[src], video[poster], source[src], audio[src], image[href], use[href]")) {
    for (const a of ["src", "poster", "href"]) {
      const v = el.getAttribute(a);
      if (v && !v.startsWith("#") && !v.startsWith("data:")) el.setAttribute(a, abs(v));
    }
  }
  for (const el of document.querySelectorAll("[style*='url(']")) el.setAttribute("style", fixUrls(el.getAttribute("style"), location.href));
  for (const a of document.querySelectorAll("a[href]")) {
    const h = a.getAttribute("href");
    if (/^(mailto:|tel:|sms:|#|javascript:)/i.test(h)) continue;
    a.setAttribute("href", local(h));
  }
  for (const f of document.querySelectorAll("form")) note("form", f.getAttribute("action") || "form on this page");

  // ---- Regions: header, main content, footer.
  const visible = (el) => {
    const r = el.getBoundingClientRect();
    return r.height > 4 && r.width > 4 && getComputedStyle(el).display !== "none";
  };
  const top = (el) => el.getBoundingClientRect().top + scrollY;
  const all = (sel) => [...document.querySelectorAll(sel)].filter(visible);
  const main = all("main, [role=main]")[0] ?? null;
  const outside = (el) => !main || !main.contains(el);
  const header = all("header, [role=banner], body > nav, #root > nav, #root > div > nav").find((el) => outside(el) && top(el) < 200) ?? null;
  const footers = all("footer, [role=contentinfo]").filter(outside);
  const footer = footers[footers.length - 1] ?? null;

  // Content container: <main>, or the deepest single wrapper that holds the content.
  let container = main;
  if (!container) {
    container = document.body;
    for (;;) {
      const kids = [...container.children].filter((k) => visible(k) && k !== header && k !== footer && !k.contains(header) && !k.contains(footer));
      const holders = [...container.children].filter((k) => visible(k) && (k.contains(header) || k.contains(footer)));
      if (kids.length === 1 && !holders.length) container = kids[0];
      else if (!kids.length && holders.length === 1) container = holders[0];
      else break;
    }
  }
  // Within the container, step into lone wrappers so each real section stands alone.
  const sectionKids = (el) => [...el.children].filter((k) => visible(k) && k !== header && k !== footer && !k.contains(header) && !k.contains(footer) && !["STYLE", "LINK"].includes(k.tagName));
  let kids = sectionKids(container);
  while (kids.length === 1 && kids[0].children.length > 1 && sectionKids(kids[0]).length > 1) {
    container = kids[0];
    kids = sectionKids(container);
  }
  // A very tall block made of several tall parts is split into those parts.
  const sections = [];
  for (const k of kids) {
    const h = k.getBoundingClientRect().height;
    const parts = sectionKids(k).filter((p) => p.getBoundingClientRect().height > 160);
    if (h > innerHeight * 2.5 && parts.length > 1 && parts.length === sectionKids(k).length) parts.forEach((p) => sections.push(p));
    else sections.push(k);
  }

  // Each piece keeps the wrappers above it (their classes carry backgrounds, fonts, widths).
  const shell = (el) => {
    const chain = [];
    for (let p = el.parentElement; p && p !== document.body && p !== document.documentElement; p = p.parentElement) chain.unshift(p);
    const openTag = (p) => {
      const c = p.cloneNode(false);
      c.removeAttribute("id");
      return c.outerHTML.replace(/<\/[a-z0-9-]+>$/i, "");
    };
    return { open: chain.map(openTag).join(""), close: chain.map((p) => `</${p.tagName.toLowerCase()}>`).reverse().join("") };
  };
  const piece = (el, name) => {
    el.setAttribute("data-imp", name);
    const s = shell(el);
    const r = el.getBoundingClientRect();
    return { name, html: s.open + el.outerHTML + s.close, height: Math.round(r.height), top: Math.round(r.top + scrollY), tag: el.tagName.toLowerCase(), id: el.id || "" };
  };
  // Thin bars above the header (a notice strip, a top contact bar) belong with the header.
  const above = [];
  if (header)
    for (let n = header; n && n !== document.body; n = n.parentElement) {
      if (main && n.contains(main)) break;
      for (let s = n.previousElementSibling; s; s = s.previousElementSibling) {
        if (!visible(s) || ["STYLE", "LINK", "SCRIPT"].includes(s.tagName) || (main && s.contains(main))) continue;
        if (s.getBoundingClientRect().height > 160 || getComputedStyle(s).position === "fixed") continue;
        s.setAttribute("data-imp", "above-header");
        above.unshift(s.outerHTML);
      }
    }
  const headerPiece = () => {
    const p = piece(header, "header");
    if (!above.length) return p;
    const s = shell(header);
    return { ...p, html: s.open + above.join("") + header.outerHTML + s.close };
  };
  const out = {
    header: header ? headerPiece() : null,
    footer: footer ? piece(footer, "footer") : null,
    sections: sections.map((s, i) => piece(s, `s${i}`)),
  };
  // Fixed/sticky headers.
  if (header) {
    const pos = getComputedStyle(header).position;
    if (pos === "fixed" || pos === "sticky") out.header.position = pos;
  }

  // ---- CSS: every rule, with which ones this page uses.
  // (Cookie banners and other pop-ups were closed before this runs: see closePopups.)
  const STRIP = /::?(before|after|placeholder|selection|marker|first-letter|first-line|backdrop|file-selector-button|-webkit-[a-z-]+|-moz-[a-z-]+)|:(hover|focus|focus-visible|focus-within|active|visited|link|target|checked|disabled|enabled|indeterminate|placeholder-shown|autofill|open|popover-open|user-invalid|invalid|valid|required|optional)\b/g;
  const used = (sel) => {
    const parts = sel.split(",");
    for (const raw of parts) {
      const s = raw.replace(STRIP, "").replace(/:is\(\)|:where\(\)|:not\(\)/g, "").trim();
      if (!s || /^(\*|html|body|:root|:host)$/.test(s)) return true;
      try {
        if (document.querySelector(s)) return true;
      } catch {
        return true; // a selector this browser can't test: keep it
      }
    }
    return false;
  };
  const rules = [];
  const walk = (list, base) => {
    const outRules = [];
    for (const r of list) {
      if (r.type === 1) {
        outRules.push({ t: "s", css: fixUrls(r.cssText, base), u: used(r.selectorText) });
      } else if (r.type === 3) {
        if (r.styleSheet) {
          try {
            outRules.push(...walk(r.styleSheet.cssRules, r.styleSheet.href || base));
          } catch {
            outRules.push({ t: "x", href: abs(r.href, base) });
          }
        }
      } else if (r.cssRules) {
        // @media, @supports, @layer {…}, @container: keep the wrapper, filter the inside.
        const prelude = r.cssText.slice(0, r.cssText.indexOf("{")).trim();
        outRules.push({ t: "g", prelude, rules: walk(r.cssRules, base) });
      } else {
        // @font-face, @keyframes, @property, @layer a,b; etc.: kept as they are.
        outRules.push({ t: "a", css: fixUrls(r.cssText, base) });
      }
    }
    return outRules;
  };
  const external = [];
  for (const sheet of document.styleSheets) {
    try {
      rules.push({ sheet: sheet.href || "inline", rules: walk(sheet.cssRules, sheet.href || location.href) });
    } catch {
      if (sheet.href) external.push(sheet.href);
    }
  }

  // ---- A "page not found" screen served as a normal page.
  const words = (main ?? container ?? document.body).innerText.replace(/\s+/g, " ").trim();
  const notFound = words.length < 700 && /\b404\b|page not found|not be found|doesn['’]t exist|does not exist|no longer available/i.test(words);

  // ---- Page details.
  const meta = (n) => document.querySelector(`meta[name="${n}"], meta[property="${n}"]`)?.getAttribute("content") ?? "";
  const icon = document.querySelector("link[rel~=icon]")?.getAttribute("href");
  const links = [...document.querySelectorAll("a[href]")].map((a) => a.getAttribute("href")).filter((h) => h.startsWith("/"));
  return {
    notFound,
    title: document.title,
    description: meta("description"),
    ogImage: meta("og:image") ? abs(meta("og:image")) : "",
    icon: icon ? abs(icon) : "",
    lang: document.documentElement.lang || "",
    htmlClass: document.documentElement.className || "",
    htmlStyle: document.documentElement.getAttribute("style") || "",
    bodyClass: document.body.className || "",
    bodyStyle: document.body.getAttribute("style") || "",
    regions: out,
    css: rules,
    external,
    links,
    report,
  };
}

/** Scroll down the whole page in steps (so lazy content and scroll animations run), then back up. */
async function settle(page) {
  await page.evaluate(async () => {
    const step = Math.max(300, Math.floor(innerHeight * 0.8));
    for (let y = 0; y < document.documentElement.scrollHeight && y < 40_000; y += step) {
      scrollTo(0, y);
      await new Promise((r) => setTimeout(r, 120));
    }
    scrollTo(0, document.documentElement.scrollHeight);
    await new Promise((r) => setTimeout(r, 400));
    scrollTo(0, 0);
  });
  await page.waitForLoadState("networkidle", { timeout: 15_000 }).catch(() => {});
  await page.evaluate(() => Promise.all([...document.images].filter((i) => !i.complete).map((i) => new Promise((r) => { i.onload = i.onerror = r; setTimeout(r, 5000); }))));
  await page.evaluate(() => document.fonts?.ready);
  await page.waitForTimeout(600);
}

/**
 * Close cookie banners, sign-up pop-ups and other overlays so they don't end up in the copy.
 * The most private choice ("Reject" / "Necessary only") is clicked first; the site's own answer is
 * remembered, so later pages open without it. Overlays that can't be closed are hidden.
 * Returns what it closed, for the import report.
 */
async function closePopups(page) {
  const closed = await page.evaluate(() => {
    const visible = (el) => {
      const r = el.getBoundingClientRect();
      const cs = getComputedStyle(el);
      return r.width > 0 && r.height > 0 && cs.visibility !== "hidden" && cs.display !== "none" && cs.opacity !== "0";
    };
    const floating = (el) => {
      for (let n = el; n && n !== document.body; n = n.parentElement) {
        const cs = getComputedStyle(n);
        if (cs.position === "fixed" || cs.position === "sticky" || n.getAttribute("role") === "dialog" || n.tagName === "DIALOG" || n.getAttribute("aria-modal") === "true") return n;
      }
      return null;
    };
    const header = document.querySelector("header");
    const choices = [
      /^(reject|decline|deny|refuse)( all)?( cookies)?$|necessary only|only (necessary|essential)|essential only|continue without/i,
      /^(accept|allow|agree|i agree|ok|okay|got it|understood|continue)( all)?( cookies)?[.!]?$/i,
      /^(close|dismiss|no,? thanks|not now|maybe later|×|✕|x)$/i,
    ];
    const out = [];
    for (const want of choices) {
      for (const el of document.querySelectorAll("button, a, [role=button], input[type=button], input[type=submit]")) {
        const label = (el.innerText || el.value || el.getAttribute("aria-label") || "").replace(/\s+/g, " ").trim();
        if (!label || label.length > 40 || !want.test(label) || !visible(el)) continue;
        const box = floating(el);
        if (!box || (header && header.contains(el))) continue;
        el.click();
        out.push(label);
        break;
      }
      if (out.length) break;
    }
    // Anything still covering most of the screen is hidden.
    for (const el of document.body.querySelectorAll("*")) {
      const cs = getComputedStyle(el);
      if (cs.position !== "fixed" || el.hasAttribute("data-imp-popup") || !visible(el) || (header && (header.contains(el) || el.contains(header)))) continue;
      const r = el.getBoundingClientRect();
      if (r.width * r.height > innerWidth * innerHeight * 0.4 || /cookie|consent|gdpr|newsletter|popup|modal/i.test(el.className + " " + el.id)) {
        // Hidden, not removed: removing a node the site's own code manages can crash the page.
        // It is left out of the copy in extract().
        el.setAttribute("data-imp-popup", "");
        el.style.setProperty("display", "none", "important");
        out.push("overlay");
      }
    }
    document.documentElement.style.removeProperty("overflow");
    document.body.style.removeProperty("overflow");
    return out;
  });
  if (closed.length) await page.waitForTimeout(500);
  return closed;
}

const normalPath = (p) => {
  try {
    const u = new URL(p, "http://x");
    let path = u.pathname.replace(/\/index\.html?$/, "/").replace(/\.html?$/, "");
    if (path.length > 1) path = path.replace(/\/+$/, "");
    return path || "/";
  } catch {
    return null;
  }
};

/**
 * Merge one page's rule list into the site-wide one: union of "used". A rule seen for the first
 * time goes right after the rule it followed on this page, so the order the cascade depends on
 * survives sites that load different stylesheets on different pages.
 */
function mergeRules(into, list) {
  // A group's key counts repeats: a stylesheet can hold the same @media block twice (Tailwind
  // does), and merging the second into the first would move its rules ahead of others.
  const keys = (arr) => {
    const seen = new Map();
    return arr.map((r) => {
      const base = r.t === "g" ? `g:${r.prelude}` : r.t === "x" ? `x:${r.href}` : `${r.t}:${r.css}`;
      const n = seen.get(base) ?? 0;
      seen.set(base, n + 1);
      return r.t === "g" ? `${base}#${n}` : base;
    });
  };
  const known = new Map(keys(into).map((k, i) => [k, into[i]]));
  const listKeys = keys(list);
  let i = 0;
  const key = () => listKeys[i++];
  let after = null; // the merged entry the previous rule of this page maps to
  for (const r of list) {
    const k = key();
    let have = known.get(k);
    if (!have) {
      have = r.t === "g" ? { ...r, rules: mergeRules([], r.rules) } : { ...r };
      const at = after ? into.indexOf(after) + 1 : 0;
      into.splice(at, 0, have);
      known.set(k, have);
    } else {
      if (r.t === "s") have.u = have.u || r.u;
      if (r.t === "g") mergeRules(have.rules, r.rules);
    }
    after = have;
  }
  return into;
}

/** The kept CSS as text: used rules, at-rules, and groups that still hold something. */
function cssText(list) {
  const out = [];
  for (const r of list) {
    if (r.t === "s" && r.u) out.push(r.css);
    else if (r.t === "a") out.push(r.css);
    else if (r.t === "g") {
      const inner = cssText(r.rules);
      if (inner.trim()) out.push(`${r.prelude}{${inner}}`);
    }
  }
  return out.join("\n");
}

/**
 * Copy the site at `origin`. Returns the snapshot Forge imports; pictures, fonts and screenshots
 * are written to `outDir/assets`.
 */
export async function captureSite({ origin, outDir, maxPages = 30, log = () => {}, chromePath }) {
  const assetsDir = join(outDir, "assets");
  mkdirSync(assetsDir, { recursive: true });
  const browser = await chromium.launch({ executablePath: chromePath, args: ["--no-sandbox", "--disable-dev-shm-usage"] });
  const assets = new Map(); // url -> { file, type, bytes }
  const save = (url, body, type) => {
    if (assets.has(url) || !body?.length || body.length > MAX_ASSET) return;
    const hash = createHash("sha1").update(url).digest("hex").slice(0, 20);
    writeFileSync(join(assetsDir, hash), body);
    assets.set(url, { file: hash, type, bytes: body.length });
  };
  try {
    const ctx = await browser.newContext({ viewport: { width: 1440, height: 900 }, deviceScaleFactor: 1, ignoreHTTPSErrors: true });
    ctx.on("response", async (res) => {
      const type = (res.headers()["content-type"] ?? "").split(";")[0].trim();
      // Only whole files: a video streams in pieces (206), and a piece saved as the file is broken.
      if (!ASSET_TYPES.test(type) || res.status() !== 200) return;
      try {
        save(res.url(), await res.body(), type);
      } catch {
        /* streamed or gone */
      }
    });
    const page = await ctx.newPage();
    const queue = ["/"];
    const seen = new Set(["/"]);
    // Pages listed in a sitemap are found too.
    try {
      const sm = await ctx.request.get(`${origin}/sitemap.xml`, { timeout: 8000 });
      if (sm.ok())
        for (const m of (await sm.text()).matchAll(/<loc>\s*([^<]+?)\s*<\/loc>/g)) {
          const p = normalPath(new URL(m[1]).pathname);
          if (p && !seen.has(p) && !SKIP_PATH.test(p) && !SKIP_EXT.test(p)) {
            seen.add(p);
            queue.push(p);
          }
        }
    } catch {
      /* no sitemap */
    }
    const pages = [];
    const serverErrors = [];
    let css = [];
    const external = new Set();
    while (queue.length && pages.length < maxPages) {
      const path = queue.shift();
      log(`Copying ${path}`);
      try {
        const res = await page.goto(origin + path, { waitUntil: "networkidle", timeout: 45_000 });
        if (!res) continue;
        if (res.status() >= 400) {
          // Kept if the page was still drawn (a server error on one part of it); skipped if not.
          const words = await page.evaluate(() => document.body?.innerText?.length ?? 0).catch(() => 0);
          if (res.status() < 500 || words < 200) {
            log(`  skipped (${res.status()})`);
            continue;
          }
          serverErrors.push(path);
        }
        const finalPath = normalPath(new URL(page.url()).pathname);
        if (finalPath !== path && pages.some((p) => p.path === finalPath)) continue;
        await page.waitForTimeout(800); // banners often appear a moment after loading
        const popups = await closePopups(page);
        if (popups.length) log(`  closed a pop-up (${popups.join(", ")})`);
        await settle(page);
        await closePopups(page);
        const shotDesktop = await page.screenshot({ fullPage: true, type: "jpeg", quality: 60 });
        save(`shot:${path}:desktop`, shotDesktop, "image/jpeg");
        await page.setViewportSize({ width: 390, height: 844 });
        await page.waitForTimeout(500);
        const shotPhone = await page.screenshot({ fullPage: true, type: "jpeg", quality: 60 });
        save(`shot:${path}:phone`, shotPhone, "image/jpeg");
        await page.setViewportSize({ width: 1440, height: 900 });
        await page.waitForTimeout(400);
        const data = await page.evaluate(extract);
        if (data.notFound && path !== "/") {
          log("  skipped (it's a \"page not found\" screen)");
          continue;
        }
        css = mergeRules(css, data.css.flatMap((s) => s.rules));
        data.external.forEach((h) => external.add(h));
        for (const l of data.links) {
          const p = normalPath(l);
          if (p && !seen.has(p) && !SKIP_PATH.test(p) && !SKIP_EXT.test(p)) {
            seen.add(p);
            queue.push(p);
          }
        }
        const { css: _c, external: _e, links: _l, ...rest } = data;
        pages.push({ path: finalPath ?? path, ...rest, shots: { desktop: `shot:${path}:desktop`, phone: `shot:${path}:phone` } });
      } catch (e) {
        log(`  couldn't copy ${path}: ${e.message.split("\n")[0]}`);
      }
    }
    if (!pages.length) throw new Error("No pages could be opened");

    // Stylesheets from other sites (e.g. Google Fonts) are fetched and kept whole.
    let extCss = "";
    for (const href of external) {
      try {
        const r = await ctx.request.get(href, { timeout: 15_000 });
        if (r.ok()) extCss += `\n/* ${href} */\n` + (await r.text()).replace(/url\(\s*(['"]?)([^'")]+)\1\s*\)/g, (m, q, u) => (u.startsWith("data:") ? m : `url("${new URL(u, href).href}")`));
      } catch {
        /* skip */
      }
    }
    const allCss = (extCss + "\n" + cssText(css)).replace(/@import[^;]+;/g, "");

    // Every file the copy points at, downloaded if the browser didn't already.
    const wanted = new Set();
    const scan = (text) => {
      // url("…"), url('…'), url(…) and, inside style attributes, url(&quot;…&quot;)
      for (const m of text.matchAll(/url\(\s*(?:&quot;|["'])?(https?:[^"')&]+(?:&amp;[^"')&]+)*)(?:&quot;|["'])?\s*\)/g))
        wanted.add(m[1].replace(/&amp;/g, "&"));
      for (const m of text.matchAll(/\s(?:src|poster|href)="(https?:[^"]+)"/g)) if (!/^https?:\/\/[^/]+\/?$/.test(m[1])) wanted.add(m[1].replace(/&amp;/g, "&"));
    };
    scan(allCss);
    for (const p of pages) {
      for (const r of [p.regions.header, p.regions.footer, ...p.regions.sections]) if (r) scan(r.html);
      for (const u of [p.ogImage, p.icon]) if (u) wanted.add(u);
    }
    for (const url of wanted) {
      if (assets.has(url) || !/\.(png|jpe?g|gif|webp|avif|svg|ico|woff2?|ttf|otf|eot|mp4|webm|mp3)(\?|$)/i.test(url)) continue;
      try {
        const r = await ctx.request.get(url, { timeout: 20_000 });
        if (r.ok()) save(url, await r.body(), (r.headers()["content-type"] ?? "").split(";")[0]);
      } catch {
        /* unreachable */
      }
    }
    const assetList = Object.fromEntries([...assets].map(([url, a]) => [url, a]));
    log(`Copied ${pages.length} page${pages.length === 1 ? "" : "s"} and ${assets.size} files`);
    if (serverErrors.length)
      pages[0].report.push({ kind: "server", detail: `These pages had a server error while copying, so parts that need the site's database or settings may be missing: ${serverErrors.join(", ")}` });
    return { origin, pages, css: allCss, assets: assetList };
  } finally {
    await browser.close();
  }
}
