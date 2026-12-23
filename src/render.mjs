/**
 * Ask Forge's eyes: draws a page in a real browser and reports what's there.
 *
 *   renderPage({ html | url, widths, inspect }) →
 *     { shots: [{ width, height, jpeg }], pages: [{ width, info, points, selectors }] }
 *
 * - html: a whole page Forge built (its <base> points at Forge, so pictures and styles load).
 * - url: a public website (the original a site was copied from), to compare against.
 * - info: what usually explains "it looks wrong": the page height, sideways scrolling, whether the
 *   page can scroll at all, big layers covering the screen (an open pop-up, a dark overlay),
 *   videos and frames, console errors.
 * - inspect.points: what's at a spot ({x, y} in page pixels at that width), top layer first.
 * - inspect.selectors: elements matching a CSS selector, with their final styles and the page's
 *   own style rules that apply to them.
 *
 * One browser is kept running and shared; at most two pages are drawn at once.
 */
import { chromium } from "playwright-core";
import { publicSite } from "./site-address.mjs";
import { videoFrame } from "./video-frame.mjs";

const MAX_SHOT_HEIGHT = 2600;
let browser = null;
// The page's own requests may only reach public addresses (never Railway's private network).
const hostOk = new Map();
async function publicHost(u) {
  const key = `${u.protocol}//${u.host}`;
  if (!hostOk.has(key)) {
    hostOk.set(key, publicSite(key).then((x) => !!x).catch(() => false));
    if (hostOk.size > 500) hostOk.delete(hostOk.keys().next().value);
  }
  return hostOk.get(key);
}
let running = 0;
const waiting = [];

async function getBrowser(chromePath) {
  if (browser?.isConnected()) return browser;
  browser = await chromium.launch({
    executablePath: chromePath,
    args: ["--no-sandbox", "--disable-dev-shm-usage"],
  });
  return browser;
}

async function slot() {
  if (running < 2) {
    running++;
    return;
  }
  await new Promise((ok) => waiting.push(ok));
  running++;
}
function release() {
  running--;
  waiting.shift()?.();
}

/** Runs inside the page: a short, useful description of an element. */
function describeInPage(el) {
  const cs = getComputedStyle(el);
  const r = el.getBoundingClientRect();
  const owner = (attr) => el.closest(`[${attr}]`)?.getAttribute(attr) ?? null;
  const cls = typeof el.className === "string" ? el.className : el.getAttribute("class") ?? "";
  const rules = [];
  for (const sheet of Array.from(document.styleSheets)) {
    let list;
    try {
      list = sheet.cssRules;
    } catch {
      continue; // Forge's own stylesheet (another address) can't be read; the site's styles can.
    }
    const walk = (rs, media) => {
      for (const rule of Array.from(rs)) {
        if (rules.length >= 12) return;
        if (rule.selectorText) {
          let hit = false;
          try {
            hit = el.matches(rule.selectorText);
          } catch {
            /* a selector this browser can't test */
          }
          if (hit) rules.push(`${media ? `@media ${media} ` : ""}${rule.cssText}`.slice(0, 300));
        } else if (rule.cssRules) {
          const m = rule.media?.mediaText ?? rule.conditionText ?? "";
          if (!rule.media || window.matchMedia(m).matches) walk(rule.cssRules, m);
        }
      }
    };
    walk(list, "");
  }
  return {
    tag: el.tagName.toLowerCase(),
    id: el.id || null,
    classes: cls.trim().split(/\s+/).filter(Boolean).slice(0, 12),
    section: owner("data-forge-section"),
    element: owner("data-forge-element"),
    field: owner("data-forge-field"),
    text: (el.innerText ?? "").replace(/\s+/g, " ").trim().slice(0, 80),
    rect: { x: Math.round(r.x), y: Math.round(r.y + scrollY), w: Math.round(r.width), h: Math.round(r.height) },
    style: {
      display: cs.display,
      position: cs.position,
      zIndex: cs.zIndex,
      opacity: cs.opacity,
      visibility: cs.visibility,
      background: `${cs.backgroundColor} ${cs.backgroundImage === "none" ? "" : cs.backgroundImage.slice(0, 120)}`.trim(),
      color: cs.color,
      font: `${cs.fontWeight} ${cs.fontSize}/${cs.lineHeight} ${cs.fontFamily.slice(0, 60)}`,
      textTransform: cs.textTransform,
      letterSpacing: cs.letterSpacing,
      margin: cs.margin,
      padding: cs.padding,
      overflow: cs.overflow,
      pointerEvents: cs.pointerEvents,
      filter: cs.filter === "none" ? "" : cs.filter,
      mixBlendMode: cs.mixBlendMode === "normal" ? "" : cs.mixBlendMode,
    },
    rules,
  };
}

/** Runs inside the page: the page-wide facts. */
function pageInfoInPage() {
  const vw = innerWidth;
  const vh = innerHeight;
  const doc = document.documentElement;
  const body = document.body;
  const bcs = getComputedStyle(body);
  const hcs = getComputedStyle(doc);
  const covers = [];
  for (const el of Array.from(document.querySelectorAll("body *"))) {
    const cs = getComputedStyle(el);
    if (cs.position !== "fixed" && cs.position !== "absolute") continue;
    if (cs.display === "none" || cs.visibility === "hidden" || Number(cs.opacity) < 0.05) continue;
    const r = el.getBoundingClientRect();
    const area = (Math.min(r.right, vw) - Math.max(r.left, 0)) * (Math.min(r.bottom, vh) - Math.max(r.top, 0));
    if (area < vw * vh * 0.4) continue;
    const tinted = cs.backgroundColor !== "rgba(0, 0, 0, 0)" || cs.backgroundImage !== "none";
    if (!tinted && cs.position === "absolute") continue;
    covers.push({
      tag: el.tagName.toLowerCase(),
      classes: (typeof el.className === "string" ? el.className : "").trim().split(/\s+/).slice(0, 8),
      section: el.closest("[data-forge-section]")?.getAttribute("data-forge-section") ?? null,
      position: cs.position,
      background: `${cs.backgroundColor} ${cs.backgroundImage === "none" ? "" : cs.backgroundImage.slice(0, 80)}`.trim(),
      opacity: cs.opacity,
      zIndex: cs.zIndex,
      coversScreen: Math.round((area / (vw * vh)) * 100) + "%",
    });
    if (covers.length >= 8) break;
  }
  const media = Array.from(document.querySelectorAll("video, iframe, [data-youtube-id], [data-vimeo-id]"))
    .slice(0, 10)
    .map((el) => ({
      tag: el.tagName.toLowerCase(),
      src: (el.getAttribute("src") ?? el.getAttribute("data-youtube-id") ?? el.getAttribute("data-vimeo-id") ?? "").slice(0, 120),
    }));
  const broken = Array.from(document.images)
    .filter((i) => i.complete && i.naturalWidth === 0 && i.getAttribute("src"))
    .slice(0, 10)
    .map((i) => i.getAttribute("src").slice(0, 160));
  return {
    title: document.title,
    height: doc.scrollHeight,
    scrollsSideways: doc.scrollWidth > vw + 1,
    canScroll: !(["hidden", "clip"].includes(bcs.overflowY) || ["hidden", "clip"].includes(hcs.overflowY)) || doc.scrollHeight <= vh,
    bodyStyle: body.getAttribute("style") ?? "",
    bodyClasses: body.className,
    coveringLayers: covers,
    media,
    brokenImages: broken,
  };
}

/**
 * Runs inside the page: the videos that show in the top `height` pixels, each given a moment to
 * show a frame. One that does is stopped a little way in, so the picture doesn't catch an opening
 * fade from black. Those still empty are returned (marked with data-shot-video) to be filled in.
 */
async function settleVideosInPage({ height, waitMs }) {
  const seen = Array.from(document.querySelectorAll("video")).filter((v) => {
    const cs = getComputedStyle(v);
    const r = v.getBoundingClientRect();
    const top = r.top + scrollY;
    return cs.display !== "none" && cs.visibility !== "hidden" && r.width > 40 && r.height > 40 && top < height && top + r.height > 0;
  });
  const till = Date.now() + waitMs;
  const hasFrame = (v) => v.readyState >= 2 && v.videoWidth > 0;
  for (const v of seen) {
    if (v.preload !== "auto") v.preload = "auto";
    if (v.readyState === 0 && !v.error) try { v.load(); } catch { /* nothing to load */ }
  }
  const gaveUp = (v) => !!v.error || v.networkState === 3;
  while (Date.now() < till && seen.some((v) => !hasFrame(v) && !gaveUp(v))) await new Promise((r) => setTimeout(r, 100));
  const empty = [];
  let n = 0;
  for (const v of seen) {
    if (hasFrame(v)) {
      const to = Math.min(1, (Number.isFinite(v.duration) ? v.duration : 0) / 4);
      if (to > 0 && v.currentTime < to) {
        v.pause();
        await new Promise((r) => {
          const t = setTimeout(r, 1500);
          v.addEventListener("seeked", () => (clearTimeout(t), r()), { once: true });
          v.currentTime = to;
        });
      }
      continue;
    }
    if (v.poster) continue;
    const src = v.currentSrc || v.src || v.querySelector("source[src]")?.src || "";
    if (!src || n >= 2) continue;
    v.setAttribute("data-shot-video", String(n++));
    empty.push({ mark: v.getAttribute("data-shot-video"), src });
  }
  return empty;
}

/**
 * still: a preview picture instead (site cards): just the top `height` pixels at half size, with no
 * scrolling through the page and nothing inspected.
 *
 * @param {{ html?: string, url?: string, widths?: number[], inspect?: { points?: {x:number,y:number,width?:number}[], selectors?: string[] }, still?: { height?: number }, chromePath?: string }} input
 */
export async function renderPage(input) {
  let target = null;
  if (input.url) {
    target = await publicSite(input.url);
    if (!target) throw new Error("That isn't a public website address");
  } else if (typeof input.html !== "string" || !input.html.trim()) throw new Error("Send html or url");
  const widths = (Array.isArray(input.widths) && input.widths.length ? input.widths : [1280, 390])
    .map((w) => Math.min(Math.max(Math.round(Number(w)) || 1280, 320), 1920))
    .slice(0, 2);
  const still = input.still ? Math.min(Math.max(Math.round(Number(input.still.height)) || 800, 300), 1600) : 0;
  const points = still ? [] : (input.inspect?.points ?? []).slice(0, 8);
  const selectors = (still ? [] : input.inspect?.selectors ?? [])
    .filter((s) => typeof s === "string" && s.length < 200)
    .slice(0, 6);

  await slot();
  const b = await getBrowser(input.chromePath);
  const shots = [];
  const pages = [];
  try {
    for (const width of widths) {
      const ctx = await b.newContext({
        viewport: { width, height: still || 900 },
        deviceScaleFactor: still ? 0.5 : 1,
        reducedMotion: "reduce",
      });
      const errors = [];
      try {
        await ctx.route("**/*", async (route) => {
          const u = new URL(route.request().url());
          if (u.protocol === "data:" || u.protocol === "blob:") return route.continue();
          if ((u.protocol === "https:" || u.protocol === "http:") && (await publicHost(u))) return route.continue();
          return route.abort();
        });
        const page = await ctx.newPage();
        page.on("pageerror", (e) => errors.length < 6 && errors.push(String(e.message).slice(0, 200)));
        page.on("console", (m) => m.type() === "error" && errors.length < 6 && errors.push(m.text().slice(0, 200)));
        if (target) await page.goto(target, { waitUntil: "load", timeout: 30_000 });
        else await page.setContent(input.html, { waitUntil: "load", timeout: 30_000 });
        // "Less motion" keeps the picture steady, but Forge's hero then swaps its video for the
        // stand-in picture (or nothing). A preview should show what visitors see.
        if (still)
          await page
            .addStyleTag({ content: ".fx-hero-video{display:block!important}.fx-hero-poster{display:none!important}" })
            .catch(() => {});
        // Let scripts, fonts and reveal effects settle; then show everything that reveals on scroll.
        await page.evaluate(() => document.fonts?.ready).catch(() => {});
        if (!still) await page.evaluate(async () => {
          for (let y = 0; y < document.documentElement.scrollHeight; y += 700) {
            scrollTo(0, y);
            await new Promise((r) => setTimeout(r, 60));
          }
          scrollTo(0, 0);
        });
        await page.waitForTimeout(500);
        // Background videos: wait for a frame, and fetch one ourselves for any that stay empty.
        const shotHeight = still || MAX_SHOT_HEIGHT;
        const empty = await page
          .evaluate(settleVideosInPage, { height: shotHeight, waitMs: still ? 5000 : 2500 })
          .catch(() => []);
        for (const v of empty) {
          const frame = await videoFrame(v.src, { width });
          if (!frame) continue;
          await page
            .evaluate(
              async ({ mark, url }) => {
                const el = document.querySelector(`video[data-shot-video="${mark}"]`);
                if (!el) return;
                await new Promise((r) => {
                  const i = new Image();
                  i.onload = i.onerror = r;
                  i.src = url;
                });
                el.poster = url;
              },
              { mark: v.mark, url: `data:image/jpeg;base64,${frame.toString("base64")}` },
            )
            .catch(() => {});
        }
        if (empty.length) await page.waitForTimeout(150);
        const info = await page.evaluate(pageInfoInPage);
        const atPoints = [];
        for (const p of points.filter((p) => !p.width || p.width === width)) {
          atPoints.push({
            at: { x: p.x, y: p.y, width },
            layers: await page.evaluate(
              ({ x, y, describe }) => {
                // eslint-disable-next-line no-new-func
                const d = new Function(`return (${describe})`)();
                scrollTo(0, Math.max(0, y - 300));
                const list = document.elementsFromPoint(x, y - scrollY).slice(0, 4).map(d);
                scrollTo(0, 0);
                return list;
              },
              { x: Number(p.x) || 0, y: Number(p.y) || 0, describe: describeInPage.toString() },
            ),
          });
        }
        const matched = [];
        for (const sel of selectors) {
          matched.push({
            selector: sel,
            matches: await page
              .evaluate(
                ({ sel, describe }) => {
                  const d = new Function(`return (${describe})`)();
                  const all = Array.from(document.querySelectorAll(sel));
                  return { count: all.length, first: all.slice(0, 3).map(d) };
                },
                { sel, describe: describeInPage.toString() },
              )
              .catch((e) => ({ error: String(e.message).slice(0, 160) })),
          });
        }
        const height = still || Math.min(info.height, MAX_SHOT_HEIGHT);
        const jpeg = await page.screenshot({
          type: "jpeg",
          quality: still ? 72 : 55,
          clip: { x: 0, y: 0, width, height },
          fullPage: true,
        });
        shots.push({ width, height, fullHeight: info.height, jpeg: jpeg.toString("base64") });
        pages.push({ width, info: { ...info, errors }, points: atPoints, selectors: matched });
      } finally {
        await ctx.close();
      }
    }
  } finally {
    release();
  }
  return { shots, pages };
}
