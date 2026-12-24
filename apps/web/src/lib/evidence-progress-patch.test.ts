import { describe, expect, it } from "vitest";
import {
  applicantDossierSchema,
  type ApplicantDossier,
  type EvidenceRunProgressResponse
} from "@slashwho/contracts";
import { patchEvidenceProgress } from "./evidence-progress-patch";

const key = { region: "eu", realm: "silvermoon", name: "subject" } as const;
const alias = { ...key, name: "alias" };
const otherAlias = { ...key, name: "older" };
const phase = { id: "publication", state: "pending" } as const;
function dossier(): ApplicantDossier {
  return {
    root: key,
    publishedVersion: "g.test",
    research: { state: "complete", message: "Complete" },
    characters: [
      {
        key,
        displayName: "Subject",
        className: null,
        source: "raiderio_declared",
        raiderIoUrl: "https://raider.io/characters/eu/silvermoon/subject",
        evidenceState: "waiting",
        collectionProgress: [phase]
      }
    ],
    raids: [],
    cuttingEdges: [],
    limitations: []
  };
}
function run(
  key: EvidenceRunProgressResponse["runs"][number]["key"],
  state: "running" | "queued" | "settled" = "running",
  collectionProgress: EvidenceRunProgressResponse["runs"][number]["collectionProgress"] = [
    { ...phase, state: "active" }
  ]
): EvidenceRunProgressResponse["runs"][number] {
  return {
    id: "10000000-0000-4000-8000-000000000013",
    key,
    state,
    collectionProgress,
    evidenceState:
      state === "running"
        ? "scanning"
        : state === "queued"
          ? "waiting"
          : "complete",
    version: state
  };
}
describe("patchEvidenceProgress", () => {
  it("preserves unavailable and not-applicable parse metrics without inventing zeros", () => {
    const before = dossier();
    before.raids = [
      {
        raidId: "raid",
        raidName: "Raid",
        imageUrl: null,
        cuttingEdge: null,
        bosses: [
          {
            bossId: "boss",
            bossName: "Boss",
            bossOrder: 1,
            imageUrl: null,
            state: "kill",
            latestWipes: [],
            firstKills: [
              {
                killedAt: "2026-10-13T12:00:00.000Z",
                guild: null,
                historicWorldRank: null,
                reportUrl: null,
                characters: [key],
                parses: [
                  {
                    character: "Subject",
                    damage: { state: "unavailable" },
                    healing: { state: "not_applicable" },
                    bossDamage: { state: "unavailable" }
                  }
                ]
              }
            ],
            bestParses: []
          }
        ]
      }
    ];
    const after = patchEvidenceProgress(before, [run(key)]);
    expect(after.raids).toBe(before.raids);
    const boss = after.raids[0]!.bosses[0]!;
    if (boss.state !== "kill") throw new Error("kill_missing");
    expect(boss.firstKills[0]!.parses[0]).toEqual({
      character: "Subject",
      damage: { state: "unavailable" },
      healing: { state: "not_applicable" },
      bossDamage: { state: "unavailable" }
    });
    expect(applicantDossierSchema.safeParse(after).success).toBe(true);
  });
  it("updates only a live row and keeps published evidence by reference", () => {
    const before = dossier();
    const after = patchEvidenceProgress(before, [run(key)]);
    expect(after.characters[0]).toMatchObject({
      evidenceState: "scanning",
      researchState: "gathering",
      collectionProgress: [{ id: "publication", state: "active" }]
    });
    expect(after.raids).toBe(before.raids);
    expect(after.limitations).toBe(before.limitations);
    expect(applicantDossierSchema.safeParse(after).success).toBe(true);
    expect(patchEvidenceProgress(after, [run(key)])).toBe(after);
  });
  it("maps an alias-only collection to its subject", () => {
    const before = dossier();
    before.characters[0]!.warcraftLogsAliases = [alias];
    expect(
      patchEvidenceProgress(before, [run(alias)]).characters[0]
    ).toMatchObject({
      evidenceState: "scanning",
      researchState: "gathering",
      collectionProgress: [{ id: "publication", state: "active" }]
    });
  });
  it("selects the subject before aliases and aliases in identity order", () => {
    const before = dossier();
    before.characters[0]!.warcraftLogsAliases = [alias, otherAlias];
    const subjectRun = run(key, "running", [
      { id: "warcraft_logs_history", state: "active" }
    ]);
    const aliasRun = run(alias, "running", [
      { id: "publication", state: "limited", limitationCode: "rate_limited" }
    ]);
    const olderRun = run(otherAlias);
    expect(
      patchEvidenceProgress(before, [olderRun, aliasRun, subjectRun])
        .characters[0]!.collectionProgress
    ).toEqual([{ id: "warcraft_logs_history", state: "active" }]);
    expect(
      patchEvidenceProgress(before, [olderRun, aliasRun, run(key, "settled")])
        .characters[0]!.collectionProgress
    ).toEqual([
      { id: "publication", state: "limited", limitationCode: "rate_limited" }
    ]);
  });
  it("preserves a multi-identity state while any identity is queued or unknown", () => {
    const before = dossier();
    before.characters[0]!.warcraftLogsAliases = [alias];
    expect(
      patchEvidenceProgress(before, [run(key), run(alias, "queued")])
        .characters[0]!.evidenceState
    ).toBe("waiting");
    expect(
      patchEvidenceProgress(before, [run(key)], true).characters[0]!
        .evidenceState
    ).toBe("waiting");
    expect(
      patchEvidenceProgress(before, [run(key), run(alias)]).characters[0]!
        .evidenceState
    ).toBe("scanning");
  });
  it.each(["complete", "partial", "scanning"] as const)(
    "preserves published or uncertain %s states",
    (state) => {
      const before = dossier();
      before.characters[0]!.evidenceState = state;
      before.characters[0]!.warcraftLogsAliases = [alias];
      expect(
        patchEvidenceProgress(before, [run(key), run(alias, "queued")])
          .characters[0]!.evidenceState
      ).toBe(state);
    }
  );
  it.each([true, false])(
    "preserves empty progress with an existing list: %s",
    (present) => {
      const before = dossier();
      if (!present) delete before.characters[0]!.collectionProgress;
      const after = patchEvidenceProgress(before, [run(key, "running", [])]);
      expect(after.characters[0]!.collectionProgress).toEqual(
        present ? [phase] : undefined
      );
      expect(after.characters[0]!.researchState).toBe("gathering");
      expect(applicantDossierSchema.safeParse(after).success).toBe(true);
    }
  );
  it("does not patch excluded, unknown or settled rows", () => {
    const before = dossier();
    expect(patchEvidenceProgress(before, [run(alias)])).toBe(before);
    expect(patchEvidenceProgress(before, [run(key, "settled")])).toBe(before);
    before.characters[0]!.excluded = true;
    expect(patchEvidenceProgress(before, [run(key)])).toBe(before);
  });

  describe("a tier search in flight (#853)", () => {
    const runId = "10000000-0000-4000-8000-000000000853";
    const until = "2026-12-23T14:30:00.000Z";
    const searching = (): ApplicantDossier => ({
      ...dossier(),
      raids: [
        {
          raidId: "raid",
          raidName: "Raid",
          imageUrl: null,
          cuttingEdge: null,
          bosses: [],
          tierSearch: {
            state: "running",
            searchedAt: "2026-12-23T14:00:00.000Z",
            searchableAgainAt: "2026-12-24T14:00:00.000Z",
            // Past the display cap, so no listed row says what it is doing.
            characters: [
              { key: alias, displayName: "Alias", state: "running", runId }
            ]
          }
        }
      ]
    });
    const progress = (
      state: "running" | "queued" | "settled",
      waitingUntil?: string | null
    ) => ({
      ...run(alias, state),
      id: runId,
      ...(waitingUntil === undefined ? {} : { waitingUntil })
    });
    const search = (value: ApplicantDossier) => value.raids[0]!.tierSearch!;

    it("shows it start waiting, learn its time, and start again", () => {
      // Break caught: the page re-reads in full only when a run ends, so a
      // search put off for an hour read as "Searching" until then.
      const waiting = patchEvidenceProgress(searching(), [
        progress("queued", null)
      ]);
      expect(search(waiting).state).toBe("queued");
      expect(search(waiting).characters[0]).toMatchObject({ state: "waiting" });
      expect(search(waiting).characters[0]).not.toHaveProperty("waitingUntil");
      expect(applicantDossierSchema.safeParse(waiting).success).toBe(true);

      const timed = patchEvidenceProgress(waiting, [progress("queued", until)]);
      expect(search(timed).characters[0]).toMatchObject({
        state: "waiting",
        waitingUntil: until
      });
      expect(patchEvidenceProgress(timed, [progress("queued", until)])).toBe(
        timed
      );

      const again = patchEvidenceProgress(timed, [progress("running")]);
      expect(search(again)).toEqual(search(searching()));

      // The delay is capped below the hour, so one search can wait twice.
      const later = "2026-12-23T15:00:00.000Z";
      const twice = patchEvidenceProgress(again, [progress("queued", later)]);
      expect(search(twice).characters[0]).toMatchObject({
        state: "waiting",
        waitingUntil: later
      });
    });

    it("calls a search claimed again running while it still carries the refusal", () => {
      const waiting = patchEvidenceProgress(searching(), [
        progress("queued", until)
      ]);
      const claimed = patchEvidenceProgress(waiting, [
        { ...progress("queued"), evidenceState: "scanning" as const }
      ]);
      expect(search(claimed)).toEqual(search(searching()));
    });

    it("leaves how a search ended to a full read, and other searches alone", () => {
      const before = searching();
      expect(patchEvidenceProgress(before, [progress("settled")])).toBe(before);
      expect(
        patchEvidenceProgress(before, [
          { ...progress("queued", until), id: run(key).id, key: otherAlias }
        ])
      ).toBe(before);
    });
  });
});
