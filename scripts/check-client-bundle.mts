import { join } from "node:path";

import {
  clientBundleProblems,
  dossierPages,
  pageScriptSize,
  readClientBundle
} from "./client-bundle.mts";

// Runs at the end of the web app's `build` script, so it reads the output that
// was just built, in CI's e2e and docker jobs and in the deployed image alike.
const bundle = readClientBundle(join(import.meta.dirname, "../apps/web"));
const problems = clientBundleProblems(bundle);

if (problems.length > 0) {
  console.error("Client bundle check failed:");
  for (const problem of problems) console.error(`  - ${problem}`);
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
