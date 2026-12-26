import { join } from "node:path";
import { gzipSync } from "node:zlib";

import {
  clientBundleProblems,
  dossierPages,
  pageScriptSize,
  readClientBundle
} from "./client-bundle.mts";
import { demoHtmlProblems, readDemoHtml } from "./demo-html.mts";

// Runs at the end of the web app's `build` script, so it reads the output that
// was just built, in CI's e2e and docker jobs and in the deployed image alike.
const webRoot = join(import.meta.dirname, "../apps/web");
const bundle = readClientBundle(webRoot);
const demoHtml = readDemoHtml(webRoot);
const bundleProblems = clientBundleProblems(bundle);
const problems = [...bundleProblems, ...demoHtmlProblems(demoHtml)];

if (problems.length > 0) {
  console.error("Client bundle check failed:");
  for (const problem of problems) console.error(`  - ${problem}`);
  if (bundleProblems.length > 0)
    console.error(
      "Client modules import @slashwho/domain through its subpaths, such as @slashwho/domain/display-name. The barrel carries every catalogue."
    );
  process.exitCode = 1;
}

for (const page of ["/page", ...dossierPages]) {
  if (!bundle.pages.has(page)) continue;
  const { files, raw, gzip } = pageScriptSize(bundle, page);
  console.log(`${page}: ${files} scripts, ${raw} B raw, ${gzip} B gzip`);
}
if (demoHtml !== null)
  console.log(
    `/demo: ${Buffer.byteLength(demoHtml)} B of HTML, ${gzipSync(demoHtml).length} B gzip`
  );
