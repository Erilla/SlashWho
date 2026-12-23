import type { ApplicantDossier, DossierTierSearch } from "@slashwho/contracts";
import { describe, expect, it } from "vitest";

import { tierSearchHold } from "./tier-search-hold";

const key = (name: string) => ({
  region: "eu" as const,
  realm: "silvermoon",
  name
});
type Character = ApplicantDossier["characters"][number];
type Dossier = Parameters<typeof tierSearchHold>[0];

const character = (
  name: string,
  evidenceState: Character["evidenceState"],
  more: Partial<Character> = {}
): Character => ({
  key: key(name),
  displayName: name,
  className: null,
  raiderIoUrl: `https://raider.io/characters/eu/silvermoon/${name}`,
  source: "submitted",
  evidenceState,
  ...more
});

const search = (
  state: DossierTierSearch["state"],
  characters: readonly [
    string,
    DossierTierSearch["characters"][number]["state"]
  ][]
): DossierTierSearch => ({
  state,
  searchedAt: "2026-12-23T06:00:00.000Z",
  searchableAgainAt: "2026-12-24T06:00:00.000Z",
  characters: characters.map(([name, characterState]) => ({
    key: key(name),
    displayName: name,
    state: characterState
  }))
});

const raid = (raidId: string, tierSearch?: DossierTierSearch) => ({
  raidId,
  raidName: `Raid ${raidId}`,
  imageUrl: null,
  cuttingEdge: null,
  bosses: [],
  ...(tierSearch ? { tierSearch } : {})
});

const dossier = (
  characters: Character[],
  raids: Dossier["raids"] = [raid("a"), raid("b")],
  limitations: Dossier["limitations"] = []
): Dossier => ({ characters, raids, limitations });

describe("tierSearchHold", () => {
  it.each(["queued", "running"] as const)(
    "holds every other tier while one is %s",
    (state) => {
      const value = dossier(
        [character("main", "complete")],
        [raid("a", search(state, [["main", state]])), raid("b")]
      );
      expect(tierSearchHold(value, "b")).toEqual({
        kind: "other_tier",
        raidName: "Raid a"
      });
      // The tier's own control already says what its search is doing.
      expect(tierSearchHold(value, "a")).toBeNull();
    }
  );

  it("holds a tier only while every character is being collected", () => {
    const busy = [
      character("main", "scanning"),
      character("alt", "complete", { researchState: "gathering" })
    ];
    expect(tierSearchHold(dossier(busy), "a")).toEqual({
      kind: "all_busy",
      count: 2
    });
    expect(
      tierSearchHold(dossier([...busy, character("third", "partial")]), "a")
    ).toBeNull();
    expect(
      tierSearchHold(
        dossier([...busy, character("out", "complete", { excluded: true })]),
        "a"
      )
    ).toEqual({ kind: "all_busy", count: 2 });
  });

  it("counts only the characters a press could still search", () => {
    const value = dossier(
      [
        character("main", "complete"),
        character("alt", "waiting"),
        character("empty", "complete")
      ],
      [
        raid(
          "a",
          search("partly_searched", [
            ["main", "completed"],
            ["alt", "not_searched"],
            ["empty", "no_evidence"]
          ])
        )
      ]
    );
    expect(tierSearchHold(value, "a")).toEqual({ kind: "all_busy", count: 1 });
  });

  it("never takes a character it cannot see to be busy", () => {
    const busy = [character("main", "scanning")];
    // Past the display cap the dossier names a character only here.
    expect(
      tierSearchHold(
        dossier(busy, undefined, [
          {
            source: "warcraft_logs",
            character: key("far"),
            code: "request_cap",
            message: "Not requested.",
            affects: "kill_history",
            recovery: "none",
            observedAt: "2026-12-23T06:00:00.000Z"
          }
        ]),
        "a"
      )
    ).toBeNull();
    expect(
      tierSearchHold(
        dossier(busy, [
          raid(
            "a",
            search("partly_searched", [
              ["main", "not_searched"],
              ["far", "not_searched"]
            ])
          )
        ]),
        "a"
      )
    ).toBeNull();
  });

  it("does not hold on a state nothing keeps current", () => {
    expect(
      tierSearchHold(
        dossier([character("main", undefined, { researchState: "gathering" })]),
        "a"
      )
    ).toBeNull();
    expect(tierSearchHold(dossier([]), "a")).toBeNull();
  });
});
