#!/usr/bin/env node
/** Try an import from the command line: node src/cli.mjs <owner/repo | ./folder | https://site> <outDir> [maxPages] [skip,paths] */
import { existsSync } from "node:fs";
import { resolve } from "node:path";
import { runImport } from "./job.mjs";

const [target, out = "./out", max = "30", skip = ""] = process.argv.slice(2);
if (!target) {
  console.error("Usage: node src/cli.mjs <owner/repo | ./folder> <outDir> [maxPages]");
  process.exit(1);
}
const url = /^https?:\/\//.test(target) ? target : undefined;
const local = !url && existsSync(target) ? resolve(target) : undefined;
const job = { status: "running", step: "", log: new Proxy([], { set(t, k, v) { if (k !== "length") console.log(v); t[k] = v; return true; } }) };
await runImport(job, {
  repo: local || url ? undefined : target,
  url,
  token: process.env.GITHUB_TOKEN,
  localPath: local,
  maxPages: Number(max),
  skip: skip.split(",").filter(Boolean),
  dir: resolve(out),
  chromePath: process.env.CHROME_PATH,
});
console.log(job.status, job.error ?? `${job.pages} pages, ${job.files} files`);
process.exit(job.status === "done" ? 0 : 1);
