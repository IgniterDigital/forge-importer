/** One import: download the repo, build it, start it, copy every page, stop it. */
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { join } from "node:path";
import { captureSite } from "./capture.mjs";
import { publicSite } from "./site-address.mjs";
import { cloneRepo, detect, installAndBuild, serve } from "./build.mjs";

const freePort = () =>
  new Promise((ok, fail) => {
    const s = createServer();
    s.listen(0, "127.0.0.1", () => {
      const { port } = s.address();
      s.close(() => ok(port));
    });
    s.on("error", fail);
  });

/**
 * The snapshot Forge reads, without each section's measurements. Forge doesn't use them (it
 * measures in the editor), and they are most of a snapshot's size: with them a copy of a hundred
 * pages is too large for Forge to load. They are kept beside it in `measurements.json`.
 */
function writeSnapshot(dir, snap) {
  const measurements = {};
  for (const p of snap.pages)
    for (const s of p.regions?.sections ?? []) {
      if (s.measure === undefined) continue;
      (measurements[p.path] ??= {})[s.name] = s.measure;
      delete s.measure;
    }
  writeFileSync(join(dir, "measurements.json"), JSON.stringify(measurements));
  writeFileSync(join(dir, "snapshot.json"), JSON.stringify(snap));
}

/**
 * `job` is updated as it goes (step, log) so Forge can show progress. The snapshot lands in
 * `dir/snapshot.json`, files in `dir/assets`.
 */
export async function runImport(job, { repo, token, ref, url, skip, maxPages, dir, chromePath, localPath }) {
  const log = (line) => {
    job.log.push(line);
    if (job.log.length > 400) job.log.splice(0, job.log.length - 400);
  };
  const step = (s) => {
    job.step = s;
    log(`— ${s}`);
  };
  mkdirSync(dir, { recursive: true });
  // A live website: nothing to build, its pages are copied straight from where they're hosted.
  if (url) {
    try {
      step("Opening the website");
      // Where it really lives (acme.com may send visitors to www.acme.com), so its links match.
      const res = await fetch(url, { redirect: "follow", signal: AbortSignal.timeout(20_000) }).catch(() => null);
      // IMPORTER_ALLOW_LOCAL is only for trying the importer on a local copy, never set in hosting.
      const origin = res?.url
        ? process.env.IMPORTER_ALLOW_LOCAL === "1"
          ? new URL(res.url).origin
          : await publicSite(res.url)
        : url;
      if (!origin) throw new Error("The website sent Forge to an address it can't open");
      if (res?.body) await res.body.cancel().catch(() => {});
      log(`Copying ${origin}`);
      step("Copying every page");
      const snap = await captureSite({ origin, outDir: dir, maxPages, log, onPage: (n) => (job.pages = n), chromePath, skip: skip ?? [] });
      if (!snap.pages.length) throw new Error(`No pages could be opened on ${origin}`);
      // A site Forge already publishes: copying it would copy Forge's own markup.
      if (snap.pages.some((p) => /data-forge-(main|section|region)=/.test(JSON.stringify(p.regions))))
        throw new Error(`${origin} is already a Forge site, so there's no original to copy from there`);
      snap.repo = undefined;
      snap.framework = "website";
      snap.notes = [`Copied from ${origin}`];
      writeSnapshot(dir, snap);
      job.framework = "website";
      job.pages = snap.pages.length;
      job.files = Object.keys(snap.assets).length;
      step("Done");
      job.status = "done";
    } catch (e) {
      job.status = "failed";
      job.error = e.message;
      log(`Failed: ${e.message}`);
    }
    return;
  }
  const src = localPath ?? join(dir, "repo");
  let server;
  try {
    if (!localPath) {
      step("Downloading the repo");
      await cloneRepo({ repo, token, ref, dir: src, log });
    }
    const info = detect(src);
    job.framework = info.framework;
    step(`Building (${info.framework})`);
    const notes = await installAndBuild(src, info, log);
    step("Starting the site");
    server = await serve(src, info, await freePort(), log);
    step("Copying every page");
    const snap = await captureSite({ origin: server.origin, outDir: dir, maxPages, log, onPage: (n) => (job.pages = n), chromePath, skip: skip ?? [] });
    snap.repo = repo ?? localPath;
    snap.framework = info.framework;
    snap.notes = [...notes, `Started with ${server.how}`];
    writeSnapshot(dir, snap);
    job.pages = snap.pages.length;
    job.files = Object.keys(snap.assets).length;
    step("Done");
    job.status = "done";
  } catch (e) {
    job.status = "failed";
    job.error = e.message;
    log(`Failed: ${e.message}`);
  } finally {
    server?.stop();
    // The repo's code isn't kept once it has been copied.
    if (!localPath) rmSync(src, { recursive: true, force: true });
  }
}
