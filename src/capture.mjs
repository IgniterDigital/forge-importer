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
import { measureSections } from "./measure.mjs";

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
  // A quoted address is read whole, to its own closing quote: an inline SVG picture
  // (url("data:image/svg+xml,…filter='url(%23noise)'…")) holds quotes and a url() of its own, and
  // rewriting that inner one broke the picture.
  const fixUrls = (text, base) =>
    text.replace(/url\(\s*(?:"([^"]*)"|'([^']*)'|([^'")\s]+))\s*\)/g, (m, dq, sq, bare) => {
      const u = (dq ?? sq ?? bare ?? "").trim();
      return !u || /^(data:|#|%23)/i.test(u) ? m : `url("${abs(u, base)}")`;
    });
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
  // A moving background the site starts from its own code: that code stays behind, so the film
  // has to say itself that it plays.
  for (const v of document.querySelectorAll("video:not([controls])"))
    if (v.loop || !v.paused) for (const a of ["autoplay", "muted", "loop", "playsinline"]) v.setAttribute(a, "");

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
  // A pop-up left open (a video lightbox opened while the page was explored, a menu backdrop):
  // a screen-covering layer above the page. It's kept, closed, so the copy isn't covered by it.
  for (const el of document.querySelectorAll("body *")) {
    if (!visible(el)) continue;
    const cs = getComputedStyle(el);
    if (cs.position !== "fixed") continue;
    const r = el.getBoundingClientRect();
    // Replayed pop-ups (see probeReveals) stay as they are: Forge opens and closes them.
    if (el.closest("[data-forge-panel]")) continue;
    // Pinned to every edge (inset: 0) is a full-screen layer, even when a moved or animated parent
    // keeps it from covering the screen while the page is copied.
    const pinned = cs.top === "0px" && cs.left === "0px" && cs.right === "0px" && cs.bottom === "0px";
    const covers = pinned || (r.width >= innerWidth * 0.7 && r.height >= innerHeight * 0.7);
    const dialog = el.matches("[role=dialog], dialog, [aria-modal=true]");
    const above = (parseInt(cs.zIndex, 10) || 0) > 0;
    if ((covers && (above || dialog)) || (dialog && r.width >= innerWidth * 0.5)) {
      el.style.setProperty("display", "none");
      el.setAttribute("data-imp-closed", "");
    }
  }
  const main = all("main, [role=main]")[0] ?? null;
  const outside = (el) => !main || !main.contains(el);
  // A header or footer inside a part of the page (an article's own <header>) isn't the site's.
  const inPart = (el) => !!el.parentElement?.closest("article, section, aside, [role=dialog], dialog");
  let header = all("header, [role=banner], body > nav, #root > nav, #root > div > nav").find((el) => outside(el) && top(el) < 200) ?? null;
  // Some builders (Lindo) put the site's header and footer inside <main>: take them from there.
  if (!header && main)
    header = all("header, [role=banner]").find((el) => !inPart(el) && top(el) < 200 && el.getBoundingClientRect().height < 400) ?? null;
  // The site's menu bar further down the page (some home pages open with a big intro above it): the
  // builder's own site-wide header (Lindo marks it "_global_header"), or a header that sticks to
  // the top as the page scrolls. Taken as the site's header, so it isn't copied as page content
  // with Forge's own header added on top.
  if (!header)
    header =
      all('[lindo-section^="_global_header"]')[0] ??
      all("header, [role=banner]").find((el) => {
        if (inPart(el) || el.getBoundingClientRect().height >= 400) return false;
        const pos = getComputedStyle(el).position;
        return pos === "sticky" || pos === "fixed";
      }) ??
      null;
  // A header that sits below a tall opening (a full-screen picture first, the menu bar after it):
  // the first site header that comes before the main content, wherever it is on the page.
  if (!header && main)
    header =
      all("header, [role=banner]").find(
        (el) => outside(el) && !inPart(el) && el.getBoundingClientRect().height < 400 && !!(el.compareDocumentPosition(main) & Node.DOCUMENT_POSITION_FOLLOWING),
      ) ?? null;
  let footers = all("footer, [role=contentinfo]").filter(outside);
  if (!footers.length && main) {
    const end = document.documentElement.scrollHeight;
    footers = all("footer, [role=contentinfo]").filter((el) => !inPart(el) && top(el) + el.getBoundingClientRect().height > end - 600);
  }
  const footer = footers[footers.length - 1] ?? null;

  // Content container: <main>, or the deepest single wrapper that holds the content.
  let container = main;
  // A <main> whose only content is a wrapper holding the site's header and footer too (a React
  // app's page shell): the page's sections are inside that wrapper, beside them.
  if (container) {
    for (;;) {
      const shown = [...container.children].filter((k) => visible(k) && !["STYLE", "LINK", "SCRIPT"].includes(k.tagName) && getComputedStyle(k).position !== "fixed");
      const holders = shown.filter((k) => k !== header && k !== footer && (k.contains(header) || k.contains(footer)));
      if (holders.length === 1 && shown.every((k) => k === holders[0] || k === header || k === footer)) container = holders[0];
      else break;
    }
  }
  if (!container) {
    container = document.body;
    for (;;) {
      // Fixed layers (a promo bar, a chat button) float over the page: they're not its content.
      const kids = [...container.children].filter((k) => visible(k) && k !== header && k !== footer && !k.contains(header) && !k.contains(footer) && getComputedStyle(k).position !== "fixed");
      const holders = [...container.children].filter((k) => visible(k) && (k.contains(header) || k.contains(footer)));
      if (kids.length === 1 && !holders.length) container = kids[0];
      else if (!kids.length && holders.length === 1) container = holders[0];
      else break;
    }
  }
  // Within the container, step into lone wrappers so each real section stands alone.
  const sectionKids = (el) => [...el.children].filter((k) => visible(k) && k !== header && k !== footer && !k.contains(header) && !k.contains(footer) && !["STYLE", "LINK"].includes(k.tagName) && getComputedStyle(k).position !== "fixed");
  let kids = sectionKids(container);
  // Page builders (Elementor and friends) wrap the page's sections in several wrappers, one inside
  // the next. Follow a chain of lone wrappers down to the first one that holds several parts
  // stacked one under the other: those are the page's sections. (Parts side by side are the
  // columns of one section, which stays whole.)
  const stacked = (list) => {
    const w = Math.max(...list.map((k) => k.getBoundingClientRect().width));
    let bottom = -Infinity;
    for (const k of list) {
      const r = k.getBoundingClientRect();
      if (r.top < bottom - 4 || r.width < w * 0.6) return false;
      bottom = r.bottom;
    }
    return true;
  };
  const sectionsWithin = (el) => {
    let cur = el;
    for (let depth = 0; depth < 10; depth++) {
      const k = sectionKids(cur);
      if (k.length > 1) return stacked(k) ? cur : null;
      if (k.length !== 1) return null;
      cur = k[0];
    }
    return null;
  };
  while (kids.length === 1) {
    const inner = sectionsWithin(kids[0]);
    if (!inner) break;
    container = inner;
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
  // Parts of the page that sit outside its main content: a full-screen opening above the header,
  // a band between the content and the footer. They are sections of the page like the rest.
  if (main && sections.length) {
    const taken = (el) => el === header || el === footer || el.contains(header) || el.contains(footer) || (header && header.contains(el)) || (footer && footer.contains(el));
    const part = (el) =>
      visible(el) &&
      !["STYLE", "LINK", "SCRIPT", "NOSCRIPT"].includes(el.tagName) &&
      !taken(el) &&
      !el.matches("header, footer, nav, [role=banner], [role=contentinfo], [role=dialog], dialog, [aria-modal=true]") &&
      !el.hasAttribute("data-imp-closed") &&
      getComputedStyle(el).position !== "fixed" &&
      el.getBoundingClientRect().height > 160 &&
      el.getBoundingClientRect().width >= innerWidth * 0.6;
    const before = [];
    const after = [];
    for (let n = main; n && n !== document.body; n = n.parentElement) {
      const sibs = [...(n.parentElement?.children ?? [])];
      const at = sibs.indexOf(n);
      before.unshift(...sibs.slice(0, at).filter(part));
      after.push(...sibs.slice(at + 1).filter(part));
    }
    sections.unshift(...before);
    sections.push(...after);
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
  // A second header the theme shows on smaller screens in place of the first (hidden at this
  // width) is part of the site's header too. Without it a phone gets no header at all.
  const phoneHeaders = header
    ? [...document.querySelectorAll("header, [role=banner]")].filter(
        (el) => el !== header && !header.contains(el) && !el.contains(header) && outside(el) && !inPart(el) && !visible(el) && el.querySelector("a, button") && !el.closest("[data-imp]"),
      )
    : [];
  phoneHeaders.forEach((el) => el.setAttribute("data-imp", "header-phone"));
  const headerPiece = () => {
    const p = piece(header, "header");
    if (!above.length && !phoneHeaders.length) return p;
    const s = shell(header);
    return { ...p, html: s.open + above.join("") + header.outerHTML + phoneHeaders.map((el) => el.outerHTML).join("") + s.close };
  };
  // Buttons that float over every page (a round logo link, a chat or call button) sit outside the
  // header, footer and content. They go with the footer, so they come back on every page.
  const inPieces = (el) => [header, footer, ...sections].some((p) => p && (p.contains(el) || el.contains(p)));
  const floats = all("body *").filter((el) => {
    if (inPieces(el) || !visible(el) || ["SCRIPT", "STYLE", "LINK", "IFRAME"].includes(el.tagName)) return false;
    if (el.closest("[role=dialog], dialog, [aria-modal=true], [data-sonner-toaster]")) return false;
    const cs = getComputedStyle(el);
    if (cs.position !== "fixed") return false;
    const r = el.getBoundingClientRect();
    if (r.width <= 0 || r.height <= 0) return false;
    // A bar along the bottom of the screen (a promo or "book now" bar).
    if (r.height <= 200 && r.bottom >= innerHeight - 8 && r.width >= innerWidth * 0.6) return true;
    // Small, and not a full-width bar or a cover over the page.
    return r.width <= 320 && r.height <= 320;
  });
  // Only the outermost of nested floating parts.
  const floating = floats.filter((el) => !floats.some((o) => o !== el && o.contains(el)));
  floating.forEach((el) => el.setAttribute("data-imp", "floating"));
  const footerPiece = () => {
    const p = piece(footer, "footer");
    if (!floating.length) return p;
    const s = shell(footer);
    return { ...p, html: s.open + footer.outerHTML + floating.map((el) => el.outerHTML).join("") + s.close };
  };
  const out = {
    header: header ? headerPiece() : null,
    footer: footer ? footerPiece() : null,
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
 * Many headers change once the page is scrolled: a clear bar turns solid, links change color, the
 * bar gets slimmer. The site's own script does that, and it stays behind. So each piece of the
 * header is read at the top of the page and again further down, and what changed is written on it
 * (data-forge-scrolled) for Forge to do the same, with how far down it starts
 * (data-forge-scrolled-at). Runs in the page; `phone`: a second look at phone width, for sizes that
 * change differently there (data-forge-scrolled-phone).
 */
async function readScrolled(phone) {
  const wait = (ms) => new Promise((r) => setTimeout(r, ms));
  const PROPS = [
    "background-color", "background-image", "backdrop-filter", "box-shadow", "color", "opacity", "visibility", "display", "filter",
    "fill", "stroke", "position", "top", "transform", "font-size", "letter-spacing", "height", "min-height", "max-height", "width", "max-width",
    ...["top", "right", "bottom", "left"].flatMap((s) => [`border-${s}-color`, `border-${s}-width`, `border-${s}-style`, `padding-${s}`, `margin-${s}`]),
    "border-top-left-radius", "border-top-right-radius", "border-bottom-right-radius", "border-bottom-left-radius",
  ];
  const SIZES = /^(top|height|min-|max-|width|padding|margin|font-size|letter-spacing|transform)/;
  const HANDED = /^(color|visibility|fill|stroke|font-size|letter-spacing)$/;
  const main = document.querySelector("main, [role=main]");
  const bar = [...document.querySelectorAll('header, [role=banner], [lindo-section^="_global_header"], body > nav, #root > nav, #root > div > nav')].find((el) => {
    const r = el.getBoundingClientRect();
    return r.width > 0 && r.height > 0 && r.top < 200 && !el.closest("footer, article");
  });
  if (!bar || document.documentElement.scrollHeight < innerHeight * 1.5) return 0;
  const pieces = [bar, ...bar.querySelectorAll("*")].filter((e) => !e.parentElement?.closest("svg") && !/^(SCRIPT|STYLE|BR)$/.test(e.tagName)).slice(0, 600);
  // The bar may be held by a wrapper that is the part that changes.
  for (let p = bar.parentElement, i = 0; p && p !== document.body && i < 3 && !p.contains(main) && p.getBoundingClientRect().height < 400; p = p.parentElement, i++) pieces.unshift(p);
  const read = () =>
    pieces.map((e) => {
      const cs = getComputedStyle(e);
      const map = e.computedStyleMap?.();
      return Object.fromEntries(PROPS.map((p) => {
        let v;
        try {
          v = map?.get(p)?.toString();
        } catch {
          /* not one this browser lists */
        }
        // Colors are read the plain way, so "currentcolor" and variables come out as colors.
        return [p, v && !/color|image|shadow|filter|fill|stroke/.test(p) ? v : cs.getPropertyValue(p).trim()];
      }));
    });
  const marks = () => [document.documentElement, document.body, ...pieces].map((e) => `${e.getAttribute("class")}|${e.getAttribute("style")}|${[...e.attributes].length}`).join("\n");
  const go = async (y, ms) => {
    scrollTo({ top: y, behavior: "instant" });
    await wait(ms);
  };
  await go(0, 700);
  const [topMarks, top] = [marks(), read()];
  let at = 40;
  let last = 0;
  for (const y of [5, 20, 40, 60, 80, 100, 150, 200, 300, 500, innerHeight, innerHeight + 120]) {
    await go(y, 110);
    if (marks() !== topMarks) {
      at = last;
      break;
    }
    last = y;
  }
  // Well past it, then a little back up: some headers hide on the way down and show on the way up.
  await go(Math.max(700, at + 300), 250);
  await go(Math.max(640, at + 240), 1000);
  const down = read();
  const r = bar.getBoundingClientRect();
  const follows = r.bottom > 4 && r.top < innerHeight / 2 && r.height > 4;
  await go(0, 900);
  if (!follows) return 0;
  let n = 0;
  pieces.forEach((e, i) => {
    const [a, b] = [top[i], down[i]];
    const up = pieces.indexOf(e.parentElement);
    const changed = PROPS.filter((p) => {
      if (a[p] === b[p]) return false;
      // Handed down from the piece around it, which already says so.
      if (HANDED.test(p) && up >= 0 && top[up][p] === a[p] && down[up][p] === b[p]) return false;
      const side = /^border-(top|right|bottom|left)-(color|style)$/.exec(p);
      if (side && [a, b].every((x) => x[`border-${side[1]}-width`] === "0px" || x[`border-${side[1]}-style`] === "none")) return false;
      return true;
    });
    if (phone) {
      // Only sizes are read again: a color is a color.
      const had = e.getAttribute("data-forge-scrolled");
      if (!had || b["display"] === "none") return;
      const other = had.split(";").flatMap((d) => {
        const p = d.slice(0, d.indexOf(":"));
        return SIZES.test(p) && b[p] !== d.slice(d.indexOf(":") + 1) && !b[p].includes(";") ? [`${p}:${b[p]}`] : [];
      });
      if (other.length) e.setAttribute("data-forge-scrolled-phone", other.join(";"));
      return;
    }
    // (A picture written into the style itself holds semicolons: too much to carry over.)
    const said = changed.filter((p) => !b[p].includes(";")).map((p) => `${p}:${b[p]}`);
    if (!said.length) return;
    e.setAttribute("data-forge-scrolled", said.join(";"));
    n++;
  });
  if (n) bar.setAttribute("data-forge-scrolled-at", String(at));
  return n;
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
        // "Close" or "×" only closes a real pop-up (a dialog, something covering a good part of
        // the screen, or a cookie or sign-up box). A site's own promo bar is part of the site.
        if (want === choices[2]) {
          const r = box.getBoundingClientRect();
          const big = r.width * r.height >= innerWidth * innerHeight * 0.25;
          const dialogish = box.matches("[role=dialog], dialog, [aria-modal=true]");
          const asks = /cookie|consent|privacy|newsletter|subscribe|sign ?up|e-?mail|discount|% off|coupon/i.test(box.innerText || "");
          if (!big && !dialogish && !asks) continue;
        }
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

/**
 * Runs in the page. Many sites only draw a drop-down menu, a phone menu or an accordion answer
 * while it is open (React and friends), so a plain copy has nothing to open. This opens each one
 * the way a visitor would (hover in the header, click elsewhere), keeps a copy of what appeared,
 * closes it again, and marks the trigger:
 *   data-forge-hover="r1" / data-forge-toggle="r1"  on what opens it
 *   data-forge-panel="r1"                           on the hidden copy of what it opens
 * Forge's own small script then opens and closes the copies. Copies are put into the page by
 * plantReveals() once all probing is done. `where`: "header" | "header-phone" | "main".
 */
async function probeReveals(where) {
  const S = (window.__forgeReveal ??= { n: 0, plant: [] });
  const wait = (ms) => new Promise((r) => setTimeout(r, ms));
  const visible = (el) => {
    const r = el.getBoundingClientRect();
    const cs = getComputedStyle(el);
    return r.width > 0 && r.height > 0 && cs.visibility !== "hidden" && cs.display !== "none";
  };
  const addTo = (el, attr, id) => el.setAttribute(attr, [el.getAttribute(attr), id].filter(Boolean).join(" "));
  const dropFrom = (attr, id) => {
    for (const el of document.querySelectorAll(`[${attr}~="${id}"]`)) {
      const rest = el.getAttribute(attr).split(" ").filter((x) => x !== id).join(" ");
      if (rest) el.setAttribute(attr, rest);
      else el.removeAttribute(attr);
    }
  };
  const watch = () => {
    const added = [];
    const mo = new MutationObserver((ms) => {
      for (const m of ms) for (const a of m.addedNodes) if (a.nodeType === 1) added.push(a);
    });
    mo.observe(document.body, { childList: true, subtree: true });
    return () => {
      mo.disconnect();
      return added;
    };
  };
  const tops = (added, el) =>
    added.filter(
      (a) =>
        a.isConnected &&
        !el.contains(a) &&
        !/^(SCRIPT|STYLE|LINK|SVG|PATH)$/i.test(a.tagName) &&
        !a.closest("svg") &&
        !added.some((b) => b !== a && b.contains(a)) &&
        visible(a),
    );
  const fire = (el, kind, on) => {
    if (kind === "click") return el.click();
    el.dispatchEvent(new MouseEvent(on ? "mouseover" : "mouseout", { bubbles: true, cancelable: true, view: window, relatedTarget: on ? null : document.body }));
  };
  const header = document.querySelector("header, [role=banner]") ?? document.querySelector("nav");
  // Many themes (most WordPress ones) keep a second header for phones beside the first, and show
  // one or the other by screen width: the one showing now is the one to open menus in.
  const headers = [...document.querySelectorAll("header, [role=banner]")].filter((h) => !h.closest("main, article, section, aside") && visible(h));
  const shownHeaders = headers.length ? headers : header ? [header] : [];
  const footer = document.querySelector("footer, [role=contentinfo]");
  // A full-screen layer: a dialog, or something fixed to every edge of the screen.
  const isPopup = (t) => {
    if (t.matches("[role=dialog], dialog, [aria-modal=true]")) return true;
    const cs = getComputedStyle(t);
    return cs.position === "fixed" && cs.top === "0px" && cs.left === "0px" && cs.right === "0px" && cs.bottom === "0px";
  };
  const marked = (el) => el.hasAttribute("data-forge-toggle") || el.closest("[data-forge-hover]") || el.closest("[data-forge-panel]");
  const DENY = /\b(next|prev|previous|submit|send|search|play|pause|subscribe|sign|log ?in|add to|buy|share|copy|accept|reject|close|dismiss|hide)\b/i;
  // A link that goes nowhere (no address, "#", javascript:) is a button drawn as a link: the usual
  // menu button of a WordPress theme.
  const noAddress = (a) => /^(#|javascript:.*)?$/i.test((a.getAttribute("href") ?? "").trim());
  const clickable = (root, links = false) =>
    [...root.querySelectorAll("button, [role=button], [aria-expanded], [aria-haspopup]" + (links ? ", a" : ""))].filter(
      (el) =>
        visible(el) &&
        !marked(el) &&
        (el.tagName !== "A" || (noAddress(el) && !(el.innerText || "").trim())) &&
        !el.closest("form, [role=tablist]") &&
        !(el.parentElement?.closest("a[href]")) &&
        (el.tagName === "A" || !el.closest("a[href]")) &&
        el.getAttribute("type") !== "submit" &&
        !el.disabled &&
        (el.querySelector("svg, img, i") || el.hasAttribute("aria-expanded") || el.hasAttribute("aria-haspopup") || el.hasAttribute("aria-controls")) &&
        !DENY.test((el.innerText || el.getAttribute("aria-label") || "").slice(0, 80)),
    );

  // `existing`: also notice something already in the page that the click un-hides (headers only).
  const reveal = async (el, kind, depth, existing = false) => {
    if (!el.isConnected || marked(el)) return false;
    const before = location.href;
    // What is in the page but hidden, near the button (its header, or the block around it).
    const near = el.closest("header, [role=banner], nav, section, footer") ?? el.parentElement;
    const hiddenBefore = existing && kind === "click" && depth === 0 && near ? [...near.querySelectorAll("nav, ul, div, aside")].filter((x) => !visible(x) && !x.closest("svg, [data-forge-panel]")).slice(0, 400) : [];
    let stop = watch();
    fire(el, kind, true);
    await wait(380);
    const opened = tops(stop(), el);
    if (location.href !== before) {
      history.back();
      await wait(700);
      return false;
    }
    // Nothing new was drawn, but something that was already there and hidden may now show (a
    // phone menu a theme keeps in the page and slides open).
    if (!opened.length && kind === "click" && hiddenBefore.length) {
      await wait(600); // let it finish sliding open
      const now = hiddenBefore.filter((x) => x.isConnected && visible(x) && !el.contains(x) && !x.contains(el));
      const shown = now.filter((x) => !now.some((o) => o !== x && o.contains(x)) && x.getBoundingClientRect().height > 20 && (x.innerText || "").trim());
      if (shown.length && shown.length <= 2) {
        const id = "r" + ++S.n;
        const records = shown.map((t, k) => {
          const key = `${id}.${k}`;
          addTo(t, "data-forge-after", key);
          const copy = t.cloneNode(true);
          copy.removeAttribute("id");
          copy.removeAttribute("data-forge-after");
          // As it stands open: the theme's script set these while sliding it open.
          copy.style.setProperty("display", getComputedStyle(t).display);
          for (const p of ["height", "overflow", "opacity", "visibility", "padding-top", "padding-bottom", "margin-top", "margin-bottom"]) copy.style.removeProperty(p);
          copy.setAttribute("data-forge-panel", id);
          return { key, node: copy };
        });
        addTo(el, "data-forge-toggle", id);
        fire(el, "click", false);
        await wait(900);
        if (shown.some((t) => visible(t))) {
          // It doesn't close again the way a menu does: not ours to replay.
          dropFrom("data-forge-toggle", id);
          for (const r of records) dropFrom("data-forge-after", r.key);
          return false;
        }
        S.plant.push(...records);
        return true;
      }
    }
    if (!opened.length) {
      // Nothing new was drawn. Put a click back as it was (it may have switched something on).
      fire(el, kind, false);
      await wait(150);
      return false;
    }
    const id = "r" + ++S.n;
    // Things that open inside what just opened (a phone menu's own sub-menus).
    if (depth < 1) for (const t of opened) for (const b of clickable(t).slice(0, 12)) await reveal(b, "click", depth + 1);
    const records = opened.map((t, k) => {
      const key = `${id}.${k}`;
      const prev = t.previousElementSibling;
      if (prev) addTo(prev, "data-forge-after", key);
      else if (t.parentElement) addTo(t.parentElement, "data-forge-in", key);
      const copy = t.cloneNode(true);
      copy.setAttribute("data-forge-panel", id);
      return { key, node: copy };
    });
    const zone = kind === "hover" && opened[0].parentElement?.contains(el) ? opened[0].parentElement : el;
    addTo(zone, kind === "hover" ? "data-forge-hover" : "data-forge-toggle", id);

    stop = watch();
    fire(el, kind, false);
    await wait(380);
    if (opened.some((t) => t.isConnected) && kind === "click") {
      document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
      await wait(300);
    }
    const reopened = tops(stop(), el);
    // A pop-up the button opened (a video lightbox) that the site's own code won't close here:
    // kept where it is, marked so Forge opens it from the button and closes it again.
    const popups = kind === "click" ? opened.filter((t) => t.isConnected && isPopup(t)) : [];
    if (popups.length) {
      for (const t of popups) {
        t.setAttribute("data-forge-panel", id);
        t.setAttribute("data-forge-modal", "");
      }
      addTo(el, "data-forge-toggle", id);
      return true;
    }
    if (opened.some((t) => t.isConnected) || reopened.length) {
      // It didn't close like a menu does (a slider, a tab, a pop-up): not ours to replay.
      dropFrom("data-forge-hover", id);
      dropFrom("data-forge-toggle", id);
      for (const r of records) {
        dropFrom("data-forge-after", r.key);
        dropFrom("data-forge-in", r.key);
      }
      return false;
    }
    S.plant.push(...records);
    return true;
  };

  let found = 0;
  if (where === "header" && header) {
    // Hover: anything in the header with a little arrow or icon beside its words.
    const hover = [...new Set([...header.querySelectorAll("svg, [aria-haspopup]")].map((x) => (x.tagName.toLowerCase() === "svg" ? x.parentElement : x)))]
      .filter((el) => el && visible(el) && (el.innerText || "").trim() && (el.innerText || "").length < 60)
      .slice(0, 16);
    for (const el of hover) if (await reveal(el, "hover", 0)) found++;
    for (const el of clickable(header).slice(0, 10)) if (await reveal(el, "click", 0, true)) found++;
  } else if (where === "header-phone" && shownHeaders.length) {
    for (const h of shownHeaders) for (const el of clickable(h, true).slice(0, 6)) if (await reveal(el, "click", 0, true)) found++;
  } else if (where === "main") {
    const list = clickable(document.body).filter((el) => !(header && header.contains(el)) && !(footer && footer.contains(el)));
    for (const el of list.slice(0, 40)) if (await reveal(el, "click", 0)) found++;
  }
  return found;
}

/** Runs in the page: puts the copies probeReveals made where each one appeared, closed. */
function plantReveals() {
  const S = window.__forgeReveal;
  if (!S?.plant.length) return 0;
  let n = 0;
  // Outer copies first: a menu's sub-menus are placed inside its copy.
  for (const r of [...S.plant].reverse()) {
    const after = document.querySelector(`[data-forge-after~="${r.key}"]`);
    const into = after ? null : document.querySelector(`[data-forge-in~="${r.key}"]`);
    if (after) after.after(r.node);
    else if (into) into.prepend(r.node);
    else continue;
    n++;
  }
  S.plant = [];
  // Closed until opened. The same rule ships with Forge's pages.
  const st = document.createElement("style");
  st.textContent = "[data-forge-panel]:not([data-open]){display:none!important}";
  document.head.append(st);
  return n;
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

/** Which pages are copied first when there's a limit: the lower, the sooner. */
const RANK = { menu: 1, home: 2, listed: 3, linked: 4, post: 5 };
/** An address that reads like one blog post, or a list of them. */
const POSTISH = /^\/(blog|news|posts?|articles?|category|tag|author)\/.|\/\d{4}\/\d{2}(\/|$)/i;

/** Runs in the page: the same-site links in its menus, in order. */
function menuLinks() {
  const out = [];
  for (const a of document.querySelectorAll("header a[href], nav a[href], [role=navigation] a[href]")) {
    if (a.closest("footer")) continue;
    const u = new URL(a.href, location.href);
    if (u.origin === location.origin) out.push(u.pathname);
  }
  return out;
}

/**
 * The pages a site lists for search engines. WordPress and others split the list: the sitemap
 * names more sitemaps, for pages, posts, categories and so on, which are read too. Everything is
 * asked for at the site's own address, whatever address the file writes.
 */
export async function sitemapPages(ctx, origin) {
  const read = async (path) => {
    try {
      const r = await ctx.request.get(origin + path, { timeout: 8000 });
      return r.ok() ? await r.text() : "";
    } catch {
      return "";
    }
  };
  const locs = (xml) =>
    [...xml.matchAll(/<loc>\s*(?:<!\[CDATA\[)?\s*([^<\]]+?)\s*(?:\]\]>)?\s*<\/loc>/g)].flatMap((m) => {
      try {
        const u = new URL(m[1].replace(/&amp;/g, "&"));
        return [u.pathname + u.search];
      } catch {
        return [];
      }
    });
  let xml = "";
  for (const path of ["/sitemap.xml", "/sitemap_index.xml", "/wp-sitemap.xml"]) {
    xml = await read(path);
    if (/<(urlset|sitemapindex)/.test(xml)) break;
  }
  if (!/<sitemapindex/.test(xml)) return locs(xml).map((path) => ({ path, post: false }));
  const out = [];
  const isPost = (p) => /post|categor|tag|author|news|blog|product/i.test(p) && !/page/i.test(p);
  const lists = locs(xml).sort((a, b) => isPost(a) - isPost(b));
  for (const list of lists.slice(0, 20))
    for (const path of locs(await read(list))) out.push({ path, post: isPost(list) });
  return out;
}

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
export async function captureSite({ origin, outDir, maxPages = 30, log = () => {}, onPage = () => {}, chromePath, skip = [] }) {
  // Parts of the site Forge brings in another way (a blog's posts go into Forge's blog).
  const skipped = (p) => skip.some((s) => p === s || p.startsWith(`${s}/`));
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
    // What's waiting to be copied, the pages that matter most first (see RANK).
    const queue = new Map([["/", 0]]);
    const taken = new Set();
    const add = (p, rank) => {
      if (!p || taken.has(p) || SKIP_PATH.test(p) || SKIP_EXT.test(p) || skipped(p)) return;
      queue.set(p, Math.min(queue.get(p) ?? 99, rank));
    };
    const next = () => {
      let best = null;
      for (const [p, rank] of queue) if (best === null || rank < queue.get(best)) best = p;
      queue.delete(best);
      taken.add(best);
      return best;
    };
    // Pages listed in a sitemap are found too.
    const posts = new Set();
    for (const { path, post } of await sitemapPages(ctx, origin)) {
      const p = normalPath(path);
      if (post && p) posts.add(p);
      add(p, post ? RANK.post : RANK.listed);
    }
    const rankOf = (p, rank) => (posts.has(p) || POSTISH.test(p) ? RANK.post : rank);
    const pages = [];
    const serverErrors = [];
    let css = [];
    const external = new Set();
    while (queue.size && pages.length < maxPages) {
      const path = next();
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
        const scrolled = pages.length ? 0 : await page.evaluate(readScrolled, false).catch(() => 0);
        if (scrolled) log("  kept how the header changes on scrolling");
        const shotDesktop = await page.screenshot({ fullPage: true, type: "jpeg", quality: 60 });
        save(`shot:${path}:desktop`, shotDesktop, "image/jpeg");
        // Menus, drop-downs and accordions that are only drawn while open (see probeReveals).
        // The header is taken from the first page, so its menus are opened there only.
        const first = !pages.length;
        const probe = (where) => page.evaluate(probeReveals, where).catch(() => 0);
        let reveals = first ? await probe("header") : 0;
        reveals += await probe("main");
        await page.setViewportSize({ width: 390, height: 844 });
        await page.waitForTimeout(500);
        const shotPhone = await page.screenshot({ fullPage: true, type: "jpeg", quality: 60 });
        save(`shot:${path}:phone`, shotPhone, "image/jpeg");
        if (first) reveals += await probe("header-phone");
        if (first && scrolled) await page.evaluate(readScrolled, true).catch(() => 0);
        await page.setViewportSize({ width: 1440, height: 900 });
        await page.waitForTimeout(400);
        const menu = first ? await page.evaluate(menuLinks).catch(() => []) : [];
        const planted = await page.evaluate(plantReveals).catch(() => 0);
        if (planted) log(`  kept ${planted} menu${planted === 1 ? "" : "s"} and drop-down${planted === 1 ? "" : "s"} that open on hover or click`);
        const data = await page.evaluate(extract);
        if (data.notFound && path !== "/") {
          log("  skipped (it's a \"page not found\" screen)");
          continue;
        }
        // What the browser drew, per section and screen size, for Forge's "convert to blocks".
        const measured = await measureSections(page, data.regions).catch(() => 0);
        if (measured) log(`  measured ${measured} of ${data.regions.sections.length} section${data.regions.sections.length === 1 ? "" : "s"}`);
        css = mergeRules(css, data.css.flatMap((s) => s.rules));
        data.external.forEach((h) => external.add(h));
        // The menu decides which pages matter: it names them, in order.
        if (first) for (const l of menu) add(normalPath(l), RANK.menu);
        for (const l of data.links) {
          const p = normalPath(l);
          if (p) add(p, rankOf(p, first ? RANK.home : RANK.linked));
        }
        const { css: _c, external: _e, links: _l, ...rest } = data;
        onPage(pages.length + 1);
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
