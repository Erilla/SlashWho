import { applicantDossierSchema } from "@slashwho/contracts";
import { describe, expect, it, vi } from "vitest";

import demoDossier from "../app/demo/ryii-dossier.json";
import {
  definitionOf,
  dossierCheck,
  type Contract,
  type ContractDefinition
} from "./dossier-check";

const key = { region: "eu", realm: "example-realm", name: "examplea" };
const guild = { name: "Example Guild", region: "eu", realm: "example-realm" };
const at = "2026-01-02T20:00:00.000Z";
const reportUrl = "https://www.warcraftlogs.com/reports/example";
const imageUrl = "https://render.example/image.jpg";
const runId = "ca3ccfdf-1e8b-49b1-9729-459f42a104c0";
const parses = {
  character: "Examplea",
  spec: { name: "Frost", iconUrl: imageUrl },
  loggedAs: key,
  damage: { state: "available", percentile: 0, reportUrl },
  healing: { state: "not_applicable" },
  bossDamage: { state: "unavailable" }
};
const wipe = { attemptedAt: at, reportUrl, characters: [key] };
const boss = { bossId: "one", bossName: "One", bossOrder: 1, imageUrl };

/** A dossier with every part the contract has, at least once. */
const everyPart = {
  root: key,
  publishedVersion: "g.example",
  groupStale: false,
  rejected: [
    {
      characterUrl: "https://raider.io/characters/eu/example-realm/exampleb",
      displayName: "Exampleb"
    }
  ],
  research: { state: "complete", message: "Research is complete." },
  characters: [
    {
      key,
      displayName: "Examplea",
      className: "Mage",
      raiderIoUrl: "https://raider.io/characters/eu/example-realm/examplea",
      historicAliases: [key],
      warcraftLogsAliases: [key],
      guild,
      source: "submitted",
      hasManualConnection: true,
      origin: "application",
      evidenceState: "partial",
      evidenceResumesAt: at,
      excluded: true,
      collectionProgress: [
        { id: "publication", state: "limited", limitationCode: "private" }
      ],
      researchState: "complete"
    }
  ],
  raids: [
    {
      raidId: "example-raid",
      raidName: "Example Raid",
      imageUrl,
      cuttingEdge: true,
      bosses: [
        {
          ...boss,
          state: "kill",
          firstKills: [
            {
              killedAt: at,
              guild,
              historicWorldRank: 12,
              reportUrl,
              characters: [key],
              parses: [parses],
              hasRoster: true
            }
          ],
          bestParses: [parses],
          latestWipes: [wipe]
        },
        { ...boss, state: "wipe", wipe, latestWipes: [wipe] },
        { ...boss, state: "no_logs" },
        { ...boss, state: "incomplete" }
      ],
      tierSearch: {
        state: "searched",
        searchedAt: at,
        searchableAgainAt: at,
        characters: [
          {
            key,
            displayName: "Examplea",
            state: "waiting",
            waitingUntil: at,
            runId,
            searchedAt: at,
            searchableAgainAt: at
          }
        ]
      }
    }
  ],
  cuttingEdges: [
    {
      achievementId: "1",
      achievementName: "Cutting Edge: Example",
      description: "Defeat the example boss.",
      iconUrl: imageUrl,
      completedAt: at
    }
  ],
  limitations: [
    {
      source: "warcraft_logs",
      character: key,
      code: "private",
      message: "Some reports are private.",
      affects: "parses",
      recovery: "none",
      encounters: [{ raidName: "Example Raid", bossName: "One", kills: 1 }],
      observedAt: at,
      retryAt: at
    }
  ],
  guildHistory: [
    { guild, nights: [{ date: "2026-01-02", characters: [key] }] }
  ],
  killedWith: [
    {
      date: "2026-01-02",
      kills: [
        {
          raidName: "Example Raid",
          bossName: "One",
          killedAt: at,
          guild,
          characters: [key],
          loggedNights: [{ character: key, guild }],
          log: "read",
          logUrl: "https://raider.io/raid-logged-encounters/example/1"
        }
      ]
    }
  ],
  lastCollectedAt: at,
  evidenceRunIds: [runId],
  connectionsPending: true
};

type Path = readonly (string | number)[];
type Part = Readonly<{ path: Path; name: string; def: ContractDefinition }>;

/**
 * Walks the contract beside a value and lists every part of it. A part the
 * value lacks throws, so a new one cannot go untested.
 */
function partsOf(
  contract: Contract,
  value: unknown,
  path: Path = [],
  name = "dossier"
): Part[] {
  const def = definitionOf(contract);
  if (value === undefined || value === null)
    throw new Error(`Add ${name} to everyPart in this test.`);
  const here = { path, name, def };
  if (def.innerType)
    return [here, ...partsOf(def.innerType, value, path, name)];
  if (def.element) {
    const [first] = value as unknown[];
    return [
      here,
      ...partsOf(def.element, first, [...path, 0], `${name}[]`),
      // A list of a union holds each of its states, so visit them all.
      ...(definitionOf(def.element).options
        ? (value as unknown[])
            .slice(1)
            .flatMap((item, index) =>
              partsOf(def.element!, item, [...path, index + 1], `${name}[]`)
            )
        : [])
    ];
  }
  const record = value as Record<string, unknown>;
  if (def.options) {
    const state = record[def.discriminator!];
    const option = def.options.find((candidate) =>
      definitionOf(
        definitionOf(candidate).shape![def.discriminator!]!
      ).values!.includes(state)
    )!;
    return [here, ...partsOf(option, value, path, `${name}(${String(state)})`)];
  }
  return [
    here,
    ...Object.entries(def.shape ?? {}).flatMap(([field, inner]) =>
      partsOf(inner, record[field], [...path, field], `${name}.${field}`)
    )
  ];
}

const missing = Symbol("missing");

function withPart(path: Path, replacement: unknown): unknown {
  if (path.length === 0) return replacement === missing ? null : replacement;
  const copy = structuredClone(everyPart);
  let holder = copy as unknown as Record<string | number, unknown>;
  for (const step of path.slice(0, -1))
    holder = holder[step] as Record<string | number, unknown>;
  const last = path.at(-1)!;
  if (replacement !== missing) holder[last] = replacement;
  else if (Array.isArray(holder)) holder.splice(Number(last), 1);
  else delete holder[last];
  return copy;
}

const accepts = (value: unknown) => dossierCheck.safeParse(value).success;

describe("the browser's dossier check", () => {
  const parts = partsOf(applicantDossierSchema, everyPart);

  it("covers the whole contract with kinds and rules it was written for", () => {
    expect(applicantDossierSchema.safeParse(everyPart).error).toBeUndefined();
    const states = parts.flatMap(({ name }) => name.match(/\(\w+\)$/) ?? []);
    expect(new Set(states)).toEqual(
      new Set([
        "(available)",
        "(not_applicable)",
        "(unavailable)",
        "(kill)",
        "(wipe)",
        "(no_logs)",
        "(incomplete)"
      ])
    );
    // A new kind falls back to the full schema for that part, and a new rule is
    // not applied here at all. Decide on either before adding it to its list.
    expect(new Set(parts.map(({ def }) => def.type))).toEqual(
      new Set([
        "object",
        "array",
        "union",
        "optional",
        "nullable",
        "enum",
        "literal",
        "string",
        "number",
        "boolean"
      ])
    );
    const rules = parts.flatMap(({ def }) =>
      (def.checks ?? []).map(({ _zod }) => `${def.type} ${_zod.def.check}`)
    );
    expect(new Set(rules)).toEqual(
      new Set([
        "array min_length",
        "string min_length",
        "string string_format",
        "number greater_than",
        "number less_than",
        "number number_format"
      ])
    );
  });

  it("refuses what the contract refuses, but for the form of a value", () => {
    const disagreements: string[] = [];
    let refused = 0;
    for (const { path, name } of parts)
      for (const replacement of [
        missing,
        null,
        "unrecognised",
        7,
        true,
        [],
        {}
      ]) {
        const value = withPart(path, replacement);
        const full = applicantDossierSchema.safeParse(value);
        const accepted = accepts(value);
        if (!accepted) refused += 1;
        const onlyForm =
          !full.success &&
          full.error.issues.every(
            (issue) =>
              issue.code === "invalid_format" ||
              ((issue.code === "too_small" || issue.code === "too_big") &&
                issue.origin !== "array")
          );
        if (accepted !== (full.success || onlyForm))
          disagreements.push(`${name} as ${String(replacement)}`);
      }
    expect(disagreements).toEqual([]);
    expect(refused).toBeGreaterThan(parts.length);
  });

  it("accepts the frozen demo dossier, as the contract does", () => {
    const parsed = applicantDossierSchema.parse(demoDossier);
    const checked = dossierCheck.safeParse(demoDossier);
    expect(checked.success).toBe(true);
    // The same object, equal to the copy the full schema makes.
    expect(checked.data).toBe(demoDossier);
    expect(parsed).toEqual(demoDossier);
  });

  it("does not run the full contract", () => {
    const full = vi.spyOn(applicantDossierSchema, "safeParse");
    expect(accepts(everyPart)).toBe(true);
    expect(full).not.toHaveBeenCalled();
    full.mockRestore();
  });

  it.each([
    ["nothing", null],
    ["a list", []],
    ["an empty object", {}],
    ["text", "dossier"],
    [
      "an error",
      { error: { code: "discovery_not_ready", message: "Not ready." } }
    ],
    ["a research answer", { kind: "ready" }]
  ])("refuses %s", (_name, value) => {
    expect(accepts(value)).toBe(false);
  });

  it.each([
    ["a parse", ["raids", 0, "bosses", 0, "bestParses", 0, "damage", "state"]],
    ["a boss", ["raids", 0, "bosses", 2, "state"]],
    ["a character's evidence", ["characters", 0, "evidenceState"]],
    ["research", ["research", "state"]]
  ])("refuses a state %s does not have yet", (_name, path) => {
    expect(accepts(withPart(path, "withheld"))).toBe(false);
  });

  it("refuses an available parse without its percentile", () => {
    const damage = ["raids", 0, "bosses", 0, "bestParses", 0, "damage"];
    expect(accepts(withPart([...damage, "percentile"], missing))).toBe(false);
    expect(accepts(withPart([...damage, "percentile"], null))).toBe(false);
    expect(accepts(withPart([...damage, "percentile"], 0))).toBe(true);
  });

  it("ignores a field the page does not know, so a deployment can add one", () => {
    expect(accepts({ ...everyPart, addedLater: true })).toBe(true);
  });
});
