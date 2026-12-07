#!/usr/bin/env tsx
// Replay character groups: the pages, the ledger, drift and maintenance,
// read-only (#738).
// Run: corepack pnpm ops:replay-groups   (with DATABASE_URL set; see the runbook)
// Exits 1 on any failure. Never prints a suppressed character's key.
import { createScriptPool } from "../lib/database.mts";
import { loadCharacterGroupsAudit, scriptPoolConfig } from "@slashwho/database";
import {
  applicationConfigSchema,
  replayCharacterGroups
} from "@slashwho/application";
import { requiredEnvironment, runIfMain } from "../lib/cli.mts";

/**
 * The ceiling the web applies, read with the web's own parser so its default
 * and bounds cannot drift from it. Only this key is parsed: the full
 * application config also demands the web's secrets.
 */
export function replayConfig(
  environment: Readonly<Record<string, string | undefined>> = process.env
): { DOSSIER_CHARACTER_CEILING: number } {
  const parsed = applicationConfigSchema
    .pick({ DOSSIER_CHARACTER_CEILING: true })
    .safeParse(environment);
  if (!parsed.success) throw new Error("invalid_dossier_character_ceiling");
  return parsed.data;
}

/**
 * Every session on the replay's pool is read-only, so nothing the replay
 * calls can write whatever it does.
 */
export function replayPoolConfig(connectionString: string): {
  connectionString: string;
  application_name: string;
  options: string;
} {
  return {
    ...scriptPoolConfig(connectionString),
    connectionString,
    options: "-c default_transaction_read_only=on"
  };
}

export async function main(): Promise<void> {
  const config = replayConfig();
  const pool = createScriptPool(
    replayPoolConfig(requiredEnvironment("DATABASE_URL"))
  );
  try {
    const audit = await loadCharacterGroupsAudit(pool);
    const report = replayCharacterGroups(audit, config);
    process.stdout.write(`${JSON.stringify(report, null, 2)}\n`);
    if (report.failures.length > 0) process.exitCode = 1;
  } finally {
    await pool.end();
  }
}

runIfMain(import.meta.url, main, "character_groups_replay_failed");
