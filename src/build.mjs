/**
 * Getting a repo running: clone it, work out how it's built, install, build and start it, and
 * return the address it answers on. Repo code runs with a bare environment (none of this
 * service's secrets), in its own folder, with time limits on every step.
 */
import { spawn } from "node:child_process";
import { createReadStream, existsSync, readFileSync, statSync } from "node:fs";
import { createServer } from "node:http";
import { extname, join, normalize, resolve } from "node:path";

const MIN = 60_000;

/** Only what a build needs; never this service's own secrets. */
function bareEnv(extra = {}) {
  // Network settings (a proxy and its certificates) are passed on; nothing else is.
  const keep = ["PATH", "HOME", "LANG", "TMPDIR", "BUN_INSTALL", "PNPM_HOME", "COREPACK_HOME", "HTTP_PROXY", "HTTPS_PROXY", "NO_PROXY", "http_proxy", "https_proxy", "no_proxy", "NODE_EXTRA_CA_CERTS", "SSL_CERT_FILE", "REQUESTS_CA_BUNDLE", "npm_config_cafile", "npm_config_proxy", "npm_config_https_proxy"];
  const env = Object.fromEntries(keep.filter((k) => process.env[k]).map((k) => [k, process.env[k]]));
  return {
    ...env,
    CI: "1",
    NODE_ENV: "production",
    NEXT_TELEMETRY_DISABLED: "1",
    ASTRO_TELEMETRY_DISABLED: "1",
    // Use the package managers installed here, not the exact versions a repo pins.
    npm_config_manage_package_manager_versions: "false",
    COREPACK_ENABLE_STRICT: "0",
    COREPACK_ENABLE_DOWNLOAD_PROMPT: "0",
    // Apps built with Nitro (TanStack Start, Nuxt, Analog) are built to run on plain Node,
    // whatever host they normally target (often Cloudflare Workers).
    NITRO_PRESET: "node-server",
    ...extra,
  };
}

/** Run a command; resolves with its output, rejects on failure or timeout. */
export function run(cmd, args, { cwd, env, timeout = 10 * MIN, log = () => {} } = {}) {
  return new Promise((ok, fail) => {
    const child = spawn(cmd, args, { cwd, env: env ?? bareEnv(), stdio: ["ignore", "pipe", "pipe"] });
    let out = "";
    const take = (b) => {
      const s = b.toString();
      out = (out + s).slice(-20_000);
      for (const line of s.split("\n")) if (line.trim()) log(line.slice(0, 300));
    };
    child.stdout.on("data", take);
    child.stderr.on("data", take);
    const timer = setTimeout(() => {
      child.kill("SIGKILL");
      fail(new Error(`${cmd} ${args.join(" ")} took longer than ${Math.round(timeout / MIN)} minutes`));
    }, timeout);
    child.on("error", (e) => {
      clearTimeout(timer);
      fail(e);
    });
    child.on("close", (code) => {
      clearTimeout(timer);
      if (code === 0) ok(out);
      else fail(Object.assign(new Error(`${cmd} ${args.join(" ")} failed (exit ${code})`), { output: out }));
    });
  });
}

/** Start a long-running process (a server); returns it so it can be stopped. */
function startProcess(cmd, args, { cwd, env, log }) {
  const child = spawn(cmd, args, { cwd, env, stdio: ["ignore", "pipe", "pipe"], detached: true });
  const take = (b) => b.toString().split("\n").forEach((l) => l.trim() && log(l.slice(0, 300)));
  child.stdout.on("data", take);
  child.stderr.on("data", take);
  return {
    stop: () => {
      try {
        process.kill(-child.pid, "SIGKILL");
      } catch {
        /* already gone */
      }
    },
    exited: () => child.exitCode !== null,
  };
}

/** Clone a repo at a branch (default branch if none), then forget the token. */
export async function cloneRepo({ repo, token, ref, dir, log }) {
  if (!/^[\w.-]+\/[\w.-]+$/.test(repo)) throw new Error("That isn't a GitHub repo name");
  const url = token ? `https://x-access-token:${token}@github.com/${repo}.git` : `https://github.com/${repo}.git`;
  const args = ["clone", "--depth", "1", ...(ref ? ["--branch", ref] : []), url, dir];
  try {
    await run("git", args, { timeout: 5 * MIN, log: () => {} });
  } catch (e) {
    throw new Error(`Couldn't download ${repo}${ref ? ` (${ref})` : ""}. Check the repo name and that Forge's GitHub app can see it.`);
  }
  await run("git", ["-C", dir, "remote", "remove", "origin"], { log: () => {} }).catch(() => {});
  log(`Downloaded ${repo}`);
}

const STATIC_DIRS = ["dist/public", "dist/client", "build/client", ".output/public", "dist", "build", "out", "_site", "public", "docs", "site", "www", "."];

/** How the repo is built, from its files. */
export function detect(dir) {
  const has = (f) => existsSync(join(dir, f));
  let pkg = null;
  try {
    pkg = JSON.parse(readFileSync(join(dir, "package.json"), "utf8"));
  } catch {
    /* not a Node project */
  }
  const deps = { ...(pkg?.dependencies ?? {}), ...(pkg?.devDependencies ?? {}) };
  const pm = has("bun.lock") || has("bun.lockb") ? "bun" : has("pnpm-lock.yaml") ? "pnpm" : has("yarn.lock") ? "yarn" : "npm";
  const framework = deps["next"]
    ? "Next.js"
    : deps["astro"]
      ? "Astro"
      : deps["@tanstack/react-start"]
        ? "TanStack Start"
        : deps["@remix-run/react"] || deps["@react-router/dev"]
          ? "Remix / React Router"
          : deps["gatsby"]
            ? "Gatsby"
            : deps["@sveltejs/kit"]
              ? "SvelteKit"
              : deps["nuxt"]
                ? "Nuxt"
                : deps["@11ty/eleventy"]
                  ? "Eleventy"
                  : deps["vite"]
                    ? deps["react"]
                      ? "React (Vite)"
                      : deps["vue"]
                        ? "Vue (Vite)"
                        : "Vite"
                    : has("hugo.toml") || has("config.toml") || has("hugo.yaml")
                      ? "Hugo"
                      : has("_config.yml") && has("Gemfile")
                        ? "Jekyll"
                        : pkg
                          ? "Node"
                          : "Plain HTML";
  return { pkg, pm, framework, scripts: pkg?.scripts ?? {} };
}

const PM_CMD = {
  bun: { install: ["bun", ["install"]], run: (s) => ["bun", ["run", s]] },
  pnpm: { install: ["pnpm", ["install", "--no-frozen-lockfile"]], run: (s) => ["pnpm", ["run", s]] },
  yarn: { install: ["yarn", ["install"]], run: (s) => ["yarn", ["run", s]] },
  npm: { install: ["npm", ["install", "--no-audit", "--no-fund", "--legacy-peer-deps"]], run: (s) => ["npm", ["run", s]] },
};

/** Install and build. Returns what happened; a failed build isn't fatal if built files exist. */
export async function installAndBuild(dir, info, log) {
  const notes = [];
  if (!info.pkg) {
    if (info.framework === "Hugo") {
      await run("hugo", ["--minify"], { cwd: dir, log }).then(
        () => notes.push("Built with Hugo"),
        () => notes.push("Hugo isn't available here, so the repo's files were used as they are"),
      );
    }
    return notes;
  }
  const pm = PM_CMD[info.pm];
  log(`Installing with ${info.pm}…`);
  await run(pm.install[0], pm.install[1], { cwd: dir, env: bareEnv({ NODE_ENV: "development" }), timeout: 12 * MIN, log });
  if (info.scripts.build) {
    log("Building…");
    const [c, a] = pm.run("build");
    try {
      await run(c, a, { cwd: dir, timeout: 12 * MIN, log });
      notes.push(`Built with "${info.scripts.build}"`);
    } catch (e) {
      notes.push(`The build failed; trying the files the repo already has. (${e.message})`);
    }
  }
  return notes;
}

async function answers(url, ms) {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    try {
      const r = await fetch(url, { redirect: "manual", signal: AbortSignal.timeout(40_000) }); // slow first pages still count
      // A page drawn with a server error (e.g. a database it can't reach) still counts.
      if (r.status >= 300 && r.status < 400) return true;
      const html = await r.text();
      if (/<body|<div/i.test(html) && html.length > 400) return true;
    } catch {
      /* not up yet */
    }
    await new Promise((r) => setTimeout(r, 1000));
  }
  return false;
}

const TYPES = { ".html": "text/html; charset=utf-8", ".js": "text/javascript", ".mjs": "text/javascript", ".css": "text/css", ".json": "application/json", ".svg": "image/svg+xml", ".png": "image/png", ".jpg": "image/jpeg", ".jpeg": "image/jpeg", ".gif": "image/gif", ".webp": "image/webp", ".avif": "image/avif", ".ico": "image/x-icon", ".woff": "font/woff", ".woff2": "font/woff2", ".ttf": "font/ttf", ".otf": "font/otf", ".mp4": "video/mp4", ".webm": "video/webm", ".txt": "text/plain", ".xml": "application/xml", ".pdf": "application/pdf" };

/** A small static file server; unknown paths get the folder's 404.html or, for apps, index.html. */
function serveStatic(root, port) {
  const base = resolve(root);
  const server = createServer((req, res) => {
    const path = decodeURIComponent(new URL(req.url, "http://x").pathname);
    const tryFiles = [path, `${path}.html`, join(path, "index.html")];
    for (const p of tryFiles) {
      const file = normalize(join(base, p));
      if (!file.startsWith(base)) break;
      if (existsSync(file) && statSync(file).isFile()) {
        res.writeHead(200, { "content-type": TYPES[extname(file).toLowerCase()] ?? "application/octet-stream" });
        createReadStream(file).pipe(res);
        return;
      }
    }
    const fallback = [join(base, "200.html"), join(base, "index.html"), join(base, "404.html")].find(existsSync);
    if (fallback && !extname(path)) {
      res.writeHead(fallback.endsWith("404.html") ? 404 : 200, { "content-type": "text/html; charset=utf-8" });
      createReadStream(fallback).pipe(res);
      return;
    }
    res.writeHead(404);
    res.end("Not found");
  });
  return new Promise((ok) => server.listen(port, "127.0.0.1", () => ok({ stop: () => server.close() })));
}

/**
 * Get the site answering on a local port. Tries, in order: the repo's own server (start script or
 * a built server), its built files served as they are, then its preview or dev server.
 */
/**
 * Settings files committed in the repo (.env and friends). Built servers don't read them on their
 * own, but many need them to draw a page (a database address, a public key). Only what the repo
 * itself holds is used; nothing is added from outside.
 */
function repoSettings(dir) {
  const out = {};
  for (const f of [".env", ".env.production", ".env.local", ".env.production.local"]) {
    let text = "";
    try {
      text = readFileSync(join(dir, f), "utf8");
    } catch {
      continue;
    }
    for (const line of text.split(/\r?\n/)) {
      const m = /^\s*(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*)$/.exec(line);
      if (!m) continue;
      let v = m[2].trim();
      if (/^(["']).*\1$/.test(v)) v = v.slice(1, -1);
      else v = v.replace(/\s+#.*$/, "");
      out[m[1]] = v;
    }
  }
  return out;
}

export async function serve(dir, info, port, log) {
  const origin = `http://127.0.0.1:${port}`;
  const env = bareEnv({ ...repoSettings(dir), PORT: String(port), HOST: "127.0.0.1", HOSTNAME: "127.0.0.1", NITRO_PORT: String(port), NITRO_HOST: "127.0.0.1" });
  const tries = [];
  const pm = PM_CMD[info.pm];
  if (info.pkg) {
    if (existsSync(join(dir, ".output/server/index.mjs")))
      tries.push({ how: "its built server", start: () => startProcess("node", [".output/server/index.mjs"], { cwd: dir, env, log }) });
    if (info.scripts.start && !/\bnext\s+dev\b|\bvite\b(?!\s+preview)/.test(info.scripts.start))
      tries.push({ how: `"${info.scripts.start}"`, start: () => startProcess(...pm.run("start"), { cwd: dir, env, log }) });
  }
  for (const d of STATIC_DIRS) {
    const p = join(dir, d);
    if (existsSync(join(p, "index.html")) && !(d === "." && info.pkg && info.scripts.build) && !(d === "public" && info.pkg)) {
      tries.push({ how: `the built files in ${d === "." ? "the repo" : d}`, start: () => serveStatic(p, port) });
      break;
    }
  }
  if (info.pkg && info.scripts.preview)
    tries.push({ how: "its preview server", start: () => startProcess(pm.run("preview")[0], [...pm.run("preview")[1], "--", "--port", String(port), "--host", "127.0.0.1"], { cwd: dir, env, log }) });
  if (info.pkg && info.scripts.dev)
    tries.push({ how: "its development server", start: () => startProcess(pm.run("dev")[0], [...pm.run("dev")[1], "--", "--port", String(port), "--host", "127.0.0.1"], { cwd: dir, env: { ...env, NODE_ENV: "development" }, log }) });

  for (const t of tries) {
    log(`Starting the site with ${t.how}…`);
    const handle = await t.start();
    // Development servers prepare everything on first start, which can take a while.
    if (await answers(`${origin}/`, /development|preview/.test(t.how) ? 150_000 : 60_000)) return { origin, how: t.how, stop: handle.stop };
    handle.stop();
    log(`That didn't answer; trying the next way.`);
  }
  throw new Error("The site wouldn't start. It may need settings or a database this importer doesn't have.");
}
