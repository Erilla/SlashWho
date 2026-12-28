import { describe, expect, it } from "vitest";

import {
  dossierBossEvidenceCheck,
  dossierCheck,
  dossierRefreshResponseCheck,
  dossierResearchStatusCheck,
  dossierStartResponseCheck,
  dossierTierSearchResponseCheck,
  evidenceRunProgressResponseCheck,
  frozenBossEvidenceCheck,
  recentDossierSearchesResponseCheck,
  safeApiErrorCheck,
  warcraftLogsCharacterResolutionCheck,
  type ResponseCheck
} from "./client";
import {
  applicantDossierSchema,
  dossierBossEvidenceSchema,
  dossierRefreshResponseSchema,
  dossierResearchStatusSchema,
  dossierStartResponseSchema,
  dossierTierSearchResponseSchema,
  evidenceRunProgressResponseSchema,
  frozenBossEvidenceSchema,
  recentDossierSearchesResponseSchema,
  safeApiErrorSchema,
  warcraftLogsCharacterResolutionSchema
} from "./index";
import type { ZodType } from "zod";

/**
 * Holds every browser check to its schema. Each schema is walked beside a value
 * with all its parts, so a part added to a schema fails here until the value,
 * and then the check, has it too.
 */

/** A schema's definition, as far as the walk reads one. */
type Definition = Readonly<{
  type: string;
  shape?: Readonly<Record<string, ZodType>>;
  element?: ZodType;
  innerType?: ZodType;
  options?: readonly ZodType[];
  discriminator?: string;
  values?: readonly unknown[];
  entries?: Readonly<Record<string, unknown>>;
  checks?: readonly Readonly<{ _zod: Readonly<{ def: { check: string } }> }>[];
}>;

function definitionOf(schema: ZodType): Definition {
  return schema.def;
}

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

const firstKill = {
  killedAt: at,
  guild,
  historicWorldRank: 12,
  reportUrl,
  characters: [key],
  parses: [parses],
  hasRoster: true
};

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
          firstKills: [firstKill],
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

const evidence = {
  publishedVersion: "g.example",
  kills: [
    {
      killedAt: at,
      reportUrl,
      reports: [{ reportUrl, source: "guild_log", uploader: "Example", guild }],
      roster: {
        state: "available",
        playerCount: 20,
        roleCounts: { tank: 2, healer: 4, dps: 14 },
        itemLevel: { average: 700.5, min: 690, max: 710 },
        pulledAt: at,
        durationMs: 1,
        deathCount: 0,
        vantusCount: 0,
        members: [
          {
            name: "Examplea",
            realm: "Example Realm",
            region: "eu",
            className: "Mage",
            specName: "Frost",
            role: "dps",
            itemLevel: 700,
            isDossierCharacter: true
          }
        ]
      }
    }
  ],
  wipes: [
    {
      attemptedAt: at,
      reportUrl,
      source: "personal_log",
      uploader: "Example",
      guild,
      characters: [key]
    }
  ]
};
const unavailableRoster = {
  ...evidence,
  kills: [
    {
      ...evidence.kills[0],
      roster: { state: "unavailable", reason: "private" }
    }
  ]
};
const error = { code: "rate_limited", message: "Too many requests." };

type Case = readonly [
  name: string,
  schema: ZodType,
  check: ResponseCheck<unknown>,
  /** Between them, every part of the response. */
  values: readonly unknown[]
];

/** The checks that accept and refuse exactly what their schemas do. */
const exactCases: readonly Case[] = [
  ["error", safeApiErrorSchema, safeApiErrorCheck, [{ error }]],
  [
    "research status",
    dossierResearchStatusSchema,
    dossierResearchStatusCheck,
    [{ status: "failed", error }]
  ],
  [
    "start",
    dossierStartResponseSchema,
    dossierStartResponseCheck,
    [{ kind: "ready" }, { kind: "job", jobId: runId, status: "queued" }]
  ],
  [
    "refresh",
    dossierRefreshResponseSchema,
    dossierRefreshResponseCheck,
    [{ mode: "light", lastCollectedAt: at }]
  ],
  [
    "tier search",
    dossierTierSearchResponseSchema,
    dossierTierSearchResponseCheck,
    [
      {
        state: "searched",
        searchableAgainAt: at,
        characters: [
          {
            key,
            displayName: "Examplea",
            outcome: "settled",
            searchedAt: at,
            searchableAgainAt: at
          }
        ]
      }
    ]
  ],
  [
    "evidence runs",
    evidenceRunProgressResponseSchema,
    evidenceRunProgressResponseCheck,
    [
      {
        runs: [
          {
            id: runId,
            key,
            state: "queued",
            version: "1",
            waitingUntil: at,
            collectionProgress: [
              { id: "publication", state: "limited", limitationCode: "private" }
            ],
            evidenceState: "waiting"
          }
        ]
      }
    ]
  ],
  [
    "recent searches",
    recentDossierSearchesResponseSchema,
    recentDossierSearchesResponseCheck,
    [
      {
        searches: [
          {
            character: key,
            displayName: "Examplea",
            searchedAt: at,
            state: "complete"
          }
        ]
      }
    ]
  ],
  [
    "Warcraft Logs character",
    warcraftLogsCharacterResolutionSchema,
    warcraftLogsCharacterResolutionCheck,
    [{ characterId: 1, ...key }]
  ],
  [
    "boss evidence",
    dossierBossEvidenceSchema,
    dossierBossEvidenceCheck,
    [evidence, unavailableRoster]
  ],
  [
    "frozen boss evidence",
    frozenBossEvidenceSchema,
    frozenBossEvidenceCheck,
    [
      { ...evidence, firstKills: [firstKill] },
      { ...unavailableRoster, firstKills: [firstKill] }
    ]
  ]
];

type Path = readonly (string | number)[];
type Part = Readonly<{ path: Path; name: string; def: Definition }>;

/**
 * Walks the contract beside a value and lists every part of it. A part the
 * value lacks throws, so a new one cannot go untested.
 */
function partsOf(
  contract: ZodType,
  value: unknown,
  path: Path = [],
  name = "response"
): Part[] {
  const def = definitionOf(contract);
  if (value === undefined || value === null)
    throw new Error(`Add ${name} to its value in this test.`);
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

/** The words an enum allows. A state's own literal picks its record instead. */
function wordsOf(def: Definition): readonly unknown[] {
  return def.type === "enum" ? Object.values(def.entries ?? {}) : [];
}

const missing = Symbol("missing");

function withPart(
  path: Path,
  replacement: unknown,
  value: unknown = everyPart
): unknown {
  if (path.length === 0) return replacement === missing ? null : replacement;
  const copy = structuredClone(value);
  let holder = copy as Record<string | number, unknown>;
  for (const step of path.slice(0, -1))
    holder = holder[step] as Record<string | number, unknown>;
  const last = path.at(-1)!;
  if (replacement !== missing) holder[last] = replacement;
  else if (Array.isArray(holder)) holder.splice(Number(last), 1);
  else delete holder[last];
  return copy;
}

function partAt(path: Path, value: unknown): unknown {
  return path.reduce(
    (holder, step) => (holder as Record<string | number, unknown>)[step],
    value
  );
}

/** Values of the wrong kind, tried in place of every part. */
const wrongKinds = [missing, null, "unrecognised", 7, true, [], {}];

/** Near misses, and unusual values that are right, for a string or number. */
const wrongForms = [
  "",
  " ",
  "Example Realm",
  "a".repeat(65),
  "javascript:alert(1)",
  "//example",
  ` ${reportUrl} `,
  runId.toUpperCase(),
  runId.replace("-49b1-", "-09b1-"),
  runId.replace("-9729-", "-c729-"),
  `${runId}0`,
  "00000000-0000-0000-0000-000000000000",
  "ffffffff-ffff-ffff-ffff-ffffffffffff",
  "FFFFFFFF-FFFF-FFFF-FFFF-FFFFFFFFFFFF",
  "2026-01-02",
  "2026-01-02T20:00Z",
  "2026-01-02T20:00:00Z",
  "2026-01-02T20:00:00.123456Z",
  "2026-01-02T20:00:00",
  "2026-01-02T20:00:00+01:00",
  "2026-01-02T24:00:00Z",
  "2026-02-29T20:00:00Z",
  "2024-02-29T20:00:00Z",
  "2026-04-31T20:00:00Z",
  "2026-13-01T20:00:00Z",
  "0000-01-01T00:00:00Z",
  `${at}\n`,
  0,
  -1,
  0.5,
  100.5,
  2 ** 53
];

describe.each(exactCases)(
  "the browser's %s check",
  (_name, schema, check, values) => {
    const accepts = (value: unknown) => check.safeParse(value).success;

    it("accepts what the server sends, and hands it on as it came", () => {
      for (const value of values) {
        expect(schema.parse(value)).toEqual(value);
        const checked = check.safeParse(value);
        expect(checked.success).toBe(true);
        expect(checked.data).toBe(value);
      }
    });

    it("refuses exactly what the schema refuses", () => {
      const disagreements: string[] = [];
      let refused = 0;
      const compare = (value: unknown, name: string) => {
        const accepted = accepts(value);
        if (!accepted) refused += 1;
        if (accepted !== schema.safeParse(value).success)
          disagreements.push(name);
      };
      for (const value of values)
        for (const { path, name, def } of partsOf(schema, value)) {
          for (const replacement of [...wrongKinds, ...wrongForms])
            compare(
              withPart(path, replacement, value),
              `${name} as ${String(replacement)}`
            );
          if (def.shape)
            compare(
              withPart(
                path,
                { ...(partAt(path, value) as object), addedLater: true },
                value
              ),
              `${name} with a key it does not have`
            );
        }
      expect(disagreements).toEqual([]);
      expect(refused).toBeGreaterThan(0);
    });

    it("knows every word the schema does", () => {
      const refused: string[] = [];
      for (const value of values)
        for (const { path, name, def } of partsOf(schema, value))
          for (const word of wordsOf(def))
            if (!accepts(withPart(path, word, value)))
              refused.push(`${name} as ${String(word)}`);
      expect(refused).toEqual([]);
    });

    it("covers every state of the response", () => {
      const seen = new Set(
        values.flatMap((value) => partsOf(schema, value).map((p) => p.name))
      );
      const states = values
        .flatMap((value) => partsOf(schema, value))
        .flatMap(({ name, def }) =>
          (def.options ?? []).map((option) => {
            const state = definitionOf(option).shape![def.discriminator!]!;
            return `${name}(${String(definitionOf(state).values![0])})`;
          })
        )
        // Parse states are covered by the dossier's own test below.
        .filter((name) => !name.includes(".parses[]"));
      expect(states.filter((state) => !seen.has(state))).toEqual([]);
    });
  }
);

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
    // A new kind or rule may be one the check does not apply. Decide on it
    // before adding it to its list.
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
      for (const replacement of wrongKinds) {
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

  it("knows every word the contract does", () => {
    const refused = parts.flatMap(({ path, name, def }) =>
      wordsOf(def)
        .filter((word) => !accepts(withPart(path, word)))
        .map((word) => `${name} as ${String(word)}`)
    );
    expect(refused).toEqual([]);
  });

  it("ignores a field the page does not know, so a deployment can add one", () => {
    expect(accepts({ ...everyPart, addedLater: true })).toBe(true);
  });
});
