/** One import: download the repo, build it, start it, copy every page, stop it. */
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { join } from "node:path";
import { captureSite } from "./capture.mjs";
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
 * `job` is updated as it goes (step, log) so Forge can show progress. The snapshot lands in
 * `dir/snapshot.json`, files in `dir/assets`.
 */
export async function runImport(job, { repo, token, ref, maxPages, dir, chromePath, localPath }) {
  const log = (line) => {
    job.log.push(line);
    if (job.log.length > 400) job.log.splice(0, job.log.length - 400);
  };
  const step = (s) => {
    job.step = s;
    log(`— ${s}`);
  };
  mkdirSync(dir, { recursive: true });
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
    const snap = await captureSite({ origin: server.origin, outDir: dir, maxPages, log, chromePath });
    snap.repo = repo ?? localPath;
    snap.framework = info.framework;
    snap.notes = [...notes, `Started with ${server.how}`];
    writeFileSync(join(dir, "snapshot.json"), JSON.stringify(snap));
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
