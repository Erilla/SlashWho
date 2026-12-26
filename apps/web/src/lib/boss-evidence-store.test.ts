import type {
  ApplicantDossier,
  DossierBossEvidence
} from "@slashwho/contracts";
import { describe, expect, it, vi } from "vitest";

import {
  createBossEvidenceStore,
  type BossEvidenceAnswer,
  type BossRef
} from "./boss-evidence-store";

const ansurek: BossRef = { raidId: "raid", bossId: "ansurek" };
const kyveza: BossRef = { raidId: "raid", bossId: "kyveza" };
const killedAt = "2025-01-14T20:30:00.000Z";
const reportUrl = "https://www.warcraftlogs.com/reports/one#fight=1";

function dossier(publishedVersion: string, kills = [killedAt]) {
  return {
    publishedVersion,
    raids: [
      {
        raidId: "raid",
        bosses: [ansurek, kyveza].map(({ bossId }) => ({
          bossId,
          state: "kill",
          firstKills: kills.map((at) => ({ killedAt: at, reportUrl }))
        }))
      }
    ]
  } as unknown as ApplicantDossier;
}

function evidence(
  publishedVersion: string,
  at = killedAt
): DossierBossEvidence {
  return {
    publishedVersion,
    kills: [
      {
        killedAt: at,
        reportUrl,
        reports: [
          { reportUrl, source: "personal_log", uploader: null, guild: null }
        ],
        roster: { state: "unavailable", reason: "private" }
      }
    ],
    wipes: []
  };
}

/** A store whose reads and re-reads each test answers by hand. */
function setUp() {
  const reads: {
    boss: BossRef;
    version: string;
    signal: AbortSignal;
    answer: (answer: BossEvidenceAnswer) => Promise<void>;
    reject: () => Promise<void>;
  }[] = [];
  const rereads: ((updated: boolean) => Promise<void>)[] = [];
  const settle = () => new Promise<void>((resolve) => setTimeout(resolve, 0));
  const store = createBossEvidenceStore(
    (boss, version, signal) =>
      new Promise((resolve, reject) => {
        reads.push({
          boss,
          version,
          signal,
          answer: (value) => (resolve(value), settle()),
          reject: () => (reject(new Error("offline")), settle())
        });
      }),
    () =>
      new Promise((resolve) => {
        rereads.push((updated) => (resolve(updated), settle()));
      })
  );
  return { store, reads, rereads };
}

const ready = (version: string): BossEvidenceAnswer => ({
  kind: "ready",
  evidence: evidence(version)
});

describe("createBossEvidenceStore", () => {
  it("reads a boss once, when its panel first opens, and tells subscribers", async () => {
    const { store, reads } = setUp();
    const listener = vi.fn();
    store.subscribe(listener);
    store.shown(dossier("g.one"));
    expect(reads).toHaveLength(0);

    const close = store.open(ansurek);
    expect(store.get(ansurek).state).toBe("loading");
    expect(reads[0]).toMatchObject({ boss: ansurek, version: "g.one" });
    listener.mockClear();
    await reads[0]!.answer(ready("g.one"));
    expect(listener).toHaveBeenCalled();
    expect(store.get(ansurek)).toEqual({
      state: "ready",
      evidence: evidence("g.one")
    });

    close();
    store.open(ansurek);
    expect(reads).toHaveLength(1);
  });

  it("offers a failed read again, and reads it when asked", async () => {
    const { store, reads, rereads } = setUp();
    store.shown(dossier("g.one"));
    store.open(ansurek);
    await reads[0]!.reject();
    expect(store.get(ansurek)).toEqual({
      state: "failed",
      retryAt: null,
      rateLimited: false
    });
    expect(rereads).toHaveLength(0);

    store.retry(ansurek);
    expect(store.get(ansurek).state).toBe("loading");
    await reads[1]!.answer(ready("g.one"));
    expect(store.get(ansurek).state).toBe("ready");
  });

  it("keeps when a refused read may be asked for again", async () => {
    const { store, reads } = setUp();
    store.shown(dossier("g.one"));
    store.open(ansurek);
    await reads[0]!.answer({ kind: "rate_limited", retryAt: 1_000 });
    expect(store.get(ansurek)).toEqual({
      state: "failed",
      retryAt: 1_000,
      rateLimited: true
    });
  });

  it("reads the dossier again once for every panel that finds it out of date", async () => {
    const { store, reads, rereads } = setUp();
    store.shown(dossier("g.one"));
    store.open(ansurek);
    store.open(kyveza);
    await reads[0]!.answer({ kind: "stale" });
    await reads[1]!.answer({ kind: "stale" });
    expect(rereads).toHaveLength(1);
    expect(store.get(ansurek)).toEqual({ state: "updating" });
    expect(store.get(kyveza)).toEqual({ state: "updating" });

    store.shown(dossier("g.two"));
    await rereads[0]!(true);
    expect(reads.slice(2).map(({ version }) => version)).toEqual([
      "g.two",
      "g.two"
    ]);
    await reads[2]!.answer(ready("g.two"));
    expect(store.get(ansurek).state).toBe("ready");
  });

  it("stops rather than going round when the new dossier is out of date too", async () => {
    const { store, reads, rereads } = setUp();
    store.shown(dossier("g.one"));
    store.open(ansurek);
    await reads[0]!.answer({ kind: "stale" });
    store.shown(dossier("g.two"));
    await rereads[0]!(true);
    await reads[1]!.answer({ kind: "stale" });
    expect(store.get(ansurek).state).toBe("failed");
    expect(rereads).toHaveLength(1);

    // The visitor's own retry may read the dossier again.
    store.retry(ansurek);
    await reads[2]!.answer({ kind: "stale" });
    expect(rereads).toHaveLength(2);
  });

  it("fails every waiting panel when the dossier could not be read again", async () => {
    const { store, reads, rereads } = setUp();
    store.shown(dossier("g.one"));
    store.open(ansurek);
    await reads[0]!.answer({ kind: "stale" });
    await rereads[0]!(false);
    expect(store.get(ansurek).state).toBe("failed");

    store.retry(ansurek);
    await reads[1]!.answer({ kind: "stale" });
    expect(rereads).toHaveLength(2);
  });

  it.each<[string, DossierBossEvidence]>([
    ["another version", evidence("g.two")],
    ["other kills", evidence("g.one", "2025-01-15T20:30:00.000Z")]
  ])("shows none of an answer about %s", async (_, answer) => {
    const { store, reads, rereads } = setUp();
    store.shown(dossier("g.one"));
    store.open(ansurek);
    await reads[0]!.answer({ kind: "ready", evidence: answer });
    expect(store.get(ansurek)).toEqual({ state: "updating" });
    expect(rereads).toHaveLength(1);
  });

  it("drops rosters, and closed panels, on a re-read of the same version", async () => {
    // Break caught: a roster suppressed since the last read staying on show,
    // because the version does not cover it.
    const { store, reads } = setUp();
    store.shown(dossier("g.one"));
    store.open(ansurek);
    const close = store.open(kyveza);
    await reads[0]!.answer(ready("g.one"));
    await reads[1]!.answer(ready("g.one"));
    close();

    store.shown(dossier("g.one"));
    const { kills, wipes } = evidence("g.one");
    const unrostered = {
      killedAt,
      reportUrl,
      reports: kills[0]!.reports
    };
    expect(store.get(ansurek)).toEqual({
      state: "loading",
      evidence: { kills: [unrostered], wipes }
    });
    expect(reads.slice(2).map(({ boss }) => boss)).toEqual([ansurek]);

    // Reports stay, still without the roster, if that read then fails.
    await reads[2]!.answer({ kind: "failed" });
    expect(store.get(ansurek)).toMatchObject({
      state: "failed",
      evidence: { kills: [unrostered] }
    });

    store.open(kyveza);
    expect(store.get(kyveza)).toEqual({ state: "loading" });
    expect(reads[3]).toMatchObject({ boss: kyveza });
  });

  it("shows nothing of an earlier version while the new one is read", async () => {
    const { store, reads } = setUp();
    store.shown(dossier("g.one"));
    store.open(ansurek);
    await reads[0]!.answer(ready("g.one"));
    store.shown(dossier("g.two"));
    expect(store.get(ansurek)).toEqual({ state: "loading" });
    expect(reads[1]!.version).toBe("g.two");
  });

  it("aborts a read the new dossier overtook, and ignores its answer", async () => {
    const { store, reads } = setUp();
    store.shown(dossier("g.one"));
    store.open(ansurek);
    store.shown(dossier("g.two"));
    expect(reads[0]!.signal.aborted).toBe(true);
    await reads[0]!.answer(ready("g.one"));
    expect(store.get(ansurek)).toEqual({ state: "loading" });
    await reads[1]!.answer(ready("g.two"));
    expect(store.get(ansurek).state).toBe("ready");
  });
});

describe("evidence that carries every kill of a frozen dossier (#837)", () => {
  const later = "2025-01-21T20:30:00.000Z";
  const kill = (at: string) => ({
    killedAt: at,
    guild: null,
    historicWorldRank: null,
    reportUrl,
    characters: [],
    parses: []
  });

  it("is held to the kills it carries, not the few the dossier lists", async () => {
    const { store, reads } = setUp();
    store.shown(dossier("demo"));
    store.open(ansurek);
    const read = {
      ...evidence("demo"),
      kills: [later, killedAt].flatMap((at) => evidence("demo", at).kills),
      firstKills: [kill(later), kill(killedAt)]
    };
    await reads[0]!.answer({ kind: "ready", evidence: read });
    expect(store.get(ansurek)).toEqual({ state: "ready", evidence: read });
  });

  it("is refused when its reports are listed against other kills", async () => {
    const { store, reads } = setUp();
    store.shown(dossier("demo"));
    store.open(ansurek);
    await reads[0]!.answer({
      kind: "ready",
      evidence: { ...evidence("demo"), firstKills: [kill(later)] }
    });
    expect(store.get(ansurek).state).toBe("updating");
  });
});
