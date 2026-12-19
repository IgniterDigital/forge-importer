# forge-importer

Builds a website from a GitHub repo, opens every page in a headless browser and hands
[Forge](https://github.com/IgniterDigital/forge-by-igniter-digital) an exact snapshot, which Forge
turns into editable pages.

- `src/build.mjs` downloads the repo, works out how it's built, installs, builds and starts it.
  Repo code runs with a bare environment: none of this service's secrets reach it.
- `src/capture.mjs` copies every page: markup split into header, sections and footer, the CSS the
  pages use (with media queries, so the copy stays responsive), pictures, fonts and screenshots.
- `src/measure.mjs` measures each section as the browser drew it (structure, sizes, colors and type
  styles at computer, tablet and phone width), saved as `measure` on the section in the snapshot.
  Forge uses it to rebuild a copied section from its own blocks with the same look.
- `src/server.mjs` is the web service Forge calls. One import at a time; results kept 24 hours.

## Running on Railway

Deploy this repo as a service (it has a Dockerfile). Set one variable:

- `IMPORTER_SECRET`: a long random string. Put the same value in Forge's Lovable Secrets as
  `IMPORTER_SECRET`, and the service's address as `IMPORTER_URL`.

## Trying it locally

```
npm install
CHROME_PATH=/usr/bin/google-chrome node src/cli.mjs ./path/to/repo /tmp/out 10
CHROME_PATH=/usr/bin/google-chrome GITHUB_TOKEN=… node src/cli.mjs owner/repo /tmp/out 10
```
