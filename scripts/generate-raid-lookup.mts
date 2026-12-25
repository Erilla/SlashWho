import { writeFile } from "node:fs/promises";
import { join } from "node:path";

import { format } from "prettier";

import { runIfMain } from "./lib/cli.mts";
import { buildRaidLookup } from "./raid-lookup.mts";

/**
 * Writes the browser's raid lookup. It reads only the committed catalogues, so
 * it needs no credentials and gives the same file every time; run it after any
 * of the raid, content-window or Warcraft Logs zone generators.
 */
async function main() {
  const output = join(
    import.meta.dirname,
    "../packages/domain/src/raid-lookup.generated.json"
  );
  const lookup = buildRaidLookup();
  await writeFile(
    output,
    await format(JSON.stringify(lookup), { parser: "json" }),
    "utf8"
  );
  console.log(JSON.stringify({ output, raidCount: lookup.raids.length }));
}

runIfMain(import.meta.url, main, "raid_lookup_failed");
