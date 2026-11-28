import { requiredEnvironment, runIfMain } from "./lib/cli.mts";
import { writeSnapshot } from "./lib/snapshot.mts";
import { fetchWarcraftLogsZones } from "./warcraftlogs-zones.mts";

async function main() {
  const output = requiredEnvironment("SLASHWHO_WARCRAFT_LOGS_ZONES_OUTPUT");
  const zones = await fetchWarcraftLogsZones({
    fetch,
    // Not WARCRAFT_LOGS_BASE_URL: a development .env points that at the local
    // fake, whose zones must never become the committed snapshot.
    baseUrl: new URL(
      process.env.SLASHWHO_WARCRAFT_LOGS_BASE_URL?.trim() ||
        "https://www.warcraftlogs.com"
    ),
    clientId: requiredEnvironment("WARCRAFT_LOGS_CLIENT_ID"),
    clientSecret: requiredEnvironment("WARCRAFT_LOGS_CLIENT_SECRET")
  });
  const outputPath = await writeSnapshot(output, {
    source: "warcraftlogs-world-data-zones",
    generatedAt: new Date().toISOString(),
    zones
  });
  console.log(JSON.stringify({ output: outputPath, zoneCount: zones.length }));
}

runIfMain(import.meta.url, main, "warcraftlogs_zones_failed");
