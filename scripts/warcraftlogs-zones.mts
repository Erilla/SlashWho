export type GeneratedWarcraftLogsEncounter = Readonly<{
  id: number;
  name: string;
}>;

export type GeneratedWarcraftLogsZone = Readonly<{
  id: number;
  name: string;
  encounters: readonly GeneratedWarcraftLogsEncounter[];
}>;

/**
 * Every zone Warcraft Logs lists, with its encounters' own ids and names.
 *
 * Encounter ids are the game's, not the Journal's -- Warcraft Logs serves
 * `journalID` as 0 -- so the snapshot keeps the names the domain joins on and
 * stores no join of its own. The domain resolves each pair exactly as it
 * resolves a kill in that zone.
 */
export const warcraftLogsZonesQuery = `
  query WarcraftLogsZones {
    worldData { zones { id name encounters { id name } } }
  }
`;

function record(value: unknown): Record<string, unknown> | null {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

function positiveInteger(value: unknown): number | null {
  return typeof value === "number" && Number.isSafeInteger(value) && value > 0
    ? value
    : null;
}

function nonEmptyName(value: unknown): string | null {
  return typeof value === "string" && value.trim() ? value.trim() : null;
}

export function normalizeWarcraftLogsZone(
  value: unknown
): GeneratedWarcraftLogsZone | null {
  const zone = record(value);
  const id = positiveInteger(zone?.id);
  const name = nonEmptyName(zone?.name);
  if (!id || !name || !Array.isArray(zone?.encounters)) return null;
  const encounters = new Map<number, GeneratedWarcraftLogsEncounter>();
  for (const item of zone.encounters) {
    const encounter = record(item);
    const encounterId = positiveInteger(encounter?.id);
    const encounterName = nonEmptyName(encounter?.name);
    // A malformed encounter is dropped alone; an unnamed one could only ever
    // be joined by a guess.
    if (encounterId && encounterName) {
      encounters.set(encounterId, { id: encounterId, name: encounterName });
    }
  }
  if (encounters.size === 0) return null;
  return {
    id,
    name,
    encounters: [...encounters.values()].sort((a, b) => a.id - b.id)
  };
}

export function normalizeWarcraftLogsZones(
  payload: unknown
): readonly GeneratedWarcraftLogsZone[] {
  const zones = record(record(record(payload)?.data)?.worldData)?.zones;
  if (!Array.isArray(zones)) throw new Error("warcraftlogs_zones_drift");
  const normalized = new Map<number, GeneratedWarcraftLogsZone>();
  for (const value of zones) {
    const zone = normalizeWarcraftLogsZone(value);
    if (zone) normalized.set(zone.id, zone);
  }
  return [...normalized.values()].sort((a, b) => a.id - b.id);
}

export type FetchWarcraftLogsZonesOptions = Readonly<{
  fetch: typeof globalThis.fetch;
  baseUrl: URL;
  clientId: string;
  clientSecret: string;
}>;

export async function fetchWarcraftLogsZones(
  options: FetchWarcraftLogsZonesOptions
): Promise<readonly GeneratedWarcraftLogsZone[]> {
  const tokenResponse = await options.fetch(
    new URL("/oauth/token", options.baseUrl),
    {
      method: "POST",
      headers: {
        "Content-Type": "application/x-www-form-urlencoded",
        Authorization: `Basic ${Buffer.from(
          `${options.clientId}:${options.clientSecret}`
        ).toString("base64")}`
      },
      body: "grant_type=client_credentials"
    }
  );
  const token = record(
    await tokenResponse.json().catch(() => null)
  )?.access_token;
  if (!tokenResponse.ok || typeof token !== "string" || !token) {
    throw new Error("warcraftlogs_token_failed");
  }
  const response = await options.fetch(
    new URL("/api/v2/client", options.baseUrl),
    {
      method: "POST",
      headers: {
        Authorization: `Bearer ${token}`,
        Accept: "application/json",
        "Content-Type": "application/json"
      },
      body: JSON.stringify({ query: warcraftLogsZonesQuery, variables: {} })
    }
  );
  if (!response.ok) throw new Error("warcraftlogs_zones_failed");
  const zones = normalizeWarcraftLogsZones(await response.json());
  if (zones.length === 0) throw new Error("warcraftlogs_zones_empty");
  return zones;
}
