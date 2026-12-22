/**
 * The importer's web service, called only by Forge (every request carries IMPORTER_SECRET).
 *
 *   POST /jobs                {repo, token, ref?, maxPages?, skip?} → {id}   copy a repo (built here)
 *   POST /jobs                {url, maxPages?, skip?} → {id}           copy a live website as it is
 *   GET  /jobs/:id            progress: {status, step, log, error, framework, pages, files}
 *   GET  /jobs/:id/snapshot   the copied site (JSON)
 *   GET  /jobs/:id/files/:f   one copied picture, font, video or screenshot
 *   POST /render              {html | url, widths?, inspect?} → screenshots and what's on the page
 *                             (Ask Forge's eyes; see render.mjs). Runs alongside imports.
 *   GET  /health              ok
 *
 * One import runs at a time; others wait their turn. Finished imports are deleted after 24 hours.
 */
import { createReadStream, existsSync, readdirSync, rmSync, statSync } from "node:fs";
import { createServer } from "node:http";
import { randomUUID, timingSafeEqual } from "node:crypto";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { runImport } from "./job.mjs";
import { renderPage } from "./render.mjs";
import { publicSite } from "./site-address.mjs";



const SECRET = process.env.IMPORTER_SECRET ?? "";
const PORT = Number(process.env.PORT ?? 8080);
const ROOT = process.env.IMPORT_DIR ?? join(tmpdir(), "forge-imports");
const KEEP_MS = 24 * 60 * 60 * 1000;
if (SECRET.length < 24) {
  console.error("IMPORTER_SECRET must be set (at least 24 characters).");
  process.exit(1);
}

const jobs = new Map();
/** The most pages one copy takes (pages left out with `skip` don't count). */
const MAX_PAGES = 250;
const queue = [];
let busy = false;

async function next() {
  if (busy || !queue.length) return;
  busy = true;
  const { job, input } = queue.shift();
  job.status = "running";
  job.startedAt = Date.now();
  try {
    await runImport(job, { ...input, dir: join(ROOT, job.id), chromePath: process.env.CHROME_PATH });
  } finally {
    job.finishedAt = Date.now();
    busy = false;
    void next();
  }
}

// Old imports are cleared away.
setInterval(() => {
  for (const [id, j] of jobs)
    if (j.finishedAt && Date.now() - j.finishedAt > KEEP_MS) {
      rmSync(join(ROOT, id), { recursive: true, force: true });
      jobs.delete(id);
    }
}, 60 * 60 * 1000).unref();

const authorized = (req) => {
  const got = Buffer.from((req.headers.authorization ?? "").replace(/^Bearer\s+/i, ""));
  const want = Buffer.from(SECRET);
  return got.length === want.length && timingSafeEqual(got, want);
};
const send = (res, code, body) => {
  res.writeHead(code, { "content-type": "application/json" });
  res.end(JSON.stringify(body));
};
const readBody = (req, max = 100_000) =>
  new Promise((ok, fail) => {
    let s = "";
    req.on("data", (c) => {
      s += c;
      if (s.length > max) {
        fail(new Error("Too big"));
        req.destroy();
      }
    });
    req.on("end", () => {
      try {
        ok(JSON.parse(s || "{}"));
      } catch (e) {
        fail(e);
      }
    });
  });

createServer(async (req, res) => {
  const url = new URL(req.url, "http://x");
  if (url.pathname === "/health") return send(res, 200, { ok: true, running: busy, waiting: queue.length });
  if (!authorized(req)) return send(res, 401, { error: "Not allowed" });

  if (req.method === "POST" && url.pathname === "/render") {
    let body;
    try {
      body = await readBody(req, 4_000_000);
    } catch {
      return send(res, 400, { error: "Bad request" });
    }
    try {
      const out = await renderPage({ ...body, chromePath: process.env.CHROME_PATH });
      return send(res, 200, out);
    } catch (e) {
      return send(res, 422, { error: String(e?.message ?? e).slice(0, 300) });
    }
  }

  if (req.method === "POST" && url.pathname === "/jobs") {
    let body;
    try {
      body = await readBody(req);
    } catch {
      return send(res, 400, { error: "Bad request" });
    }
    const maxPages = Math.min(Math.max(Number(body.maxPages) || 30, 1), MAX_PAGES);
    // Paths to leave out, like "/blog" when its posts go into Forge's blog instead.
    const skip = (Array.isArray(body.skip) ? body.skip : [])
      .filter((x) => typeof x === "string" && /^\/[\w\-/]{1,80}$/.test(x))
      .map((x) => x.replace(/\/+$/, ""))
      .slice(0, 10);
    if (typeof body.url === "string") {
      const site = await publicSite(body.url);
      if (!site) return send(res, 400, { error: "That isn't a public website address" });
      const id = randomUUID();
      const job = { id, url: site, status: "waiting", step: "Waiting its turn", log: [], createdAt: Date.now() };
      jobs.set(id, job);
      queue.push({ job, input: { url: site, maxPages, skip } });
      void next();
      return send(res, 202, { id });
    }
    if (typeof body.repo !== "string" || !/^[\w.-]+\/[\w.-]+$/.test(body.repo)) return send(res, 400, { error: "repo must be owner/name" });
    const id = randomUUID();
    const job = { id, repo: body.repo, status: "waiting", step: "Waiting its turn", log: [], createdAt: Date.now() };
    jobs.set(id, job);
    queue.push({
      job,
      input: {
        repo: body.repo,
        token: typeof body.token === "string" ? body.token : undefined,
        ref: typeof body.ref === "string" && /^[\w./-]{1,100}$/.test(body.ref) ? body.ref : undefined,
        maxPages,
        skip,
      },
    });
    void next();
    return send(res, 202, { id });
  }

  const m = url.pathname.match(/^\/jobs\/([0-9a-f-]{36})(?:\/(snapshot|files)(?:\/([0-9a-f]{20}))?)?$/);
  const job = m && jobs.get(m[1]);
  if (!job) return send(res, 404, { error: "No such import" });
  if (!m[2]) {
    const { log, ...rest } = job;
    return send(res, 200, { ...rest, log: log.slice(-40), waitingAhead: queue.findIndex((q) => q.job === job) + 1 || 0 });
  }
  if (job.status !== "done") return send(res, 409, { error: "Not finished" });
  const file = m[2] === "snapshot" ? join(ROOT, job.id, "snapshot.json") : m[3] ? join(ROOT, job.id, "assets", m[3]) : null;
  if (!file || !existsSync(file)) return send(res, 404, { error: "Not found" });
  res.writeHead(200, { "content-type": m[2] === "snapshot" ? "application/json" : "application/octet-stream", "content-length": statSync(file).size });
  createReadStream(file).pipe(res);
}).listen(PORT, () => {
  // Imports left from before a restart can't be resumed.
  if (existsSync(ROOT)) for (const d of readdirSync(ROOT)) rmSync(join(ROOT, d), { recursive: true, force: true });
  console.log(`forge-importer listening on ${PORT}`);
});
