import { dossierLimitationCodeSchema } from "@slashwho/contracts";
import { describe, expect, it } from "vitest";

import { collectionProgress } from "./collection-progress";
import {
  contractLimitation,
  contractLimitationCode,
  mergeLimitations
} from "./dossier-limitations";

const character = { region: "eu", realm: "silvermoon", name: "ryii" } as const;

describe("contractLimitationCode", () => {
  it("names every contract code as itself", () => {
    for (const code of dossierLimitationCodeSchema.options) {
      expect(contractLimitationCode(code)).toBe(code);
    }
  });

  it("reads the stored schema_drift spelling as schema_changed", () => {
    expect(contractLimitationCode("schema_drift")).toBe("schema_changed");
  });

  it("names no code the contract does not", () => {
    expect(contractLimitationCode("made_up_code")).toBeNull();
    // An inherited property is not a recorded code.
    expect(contractLimitationCode("toString")).toBeNull();
  });
});

describe("contractLimitation", () => {
  it("explains the upstream history ceiling without promising a retry", () => {
    const result = contractLimitation({
      source: "warcraft_logs",
      character,
      code: "history_limit"
    });
    expect(result).toMatchObject({
      code: "history_limit",
      affects: "kill_history",
      recovery: "none"
    });
    expect(result.message).toMatch(/Warcraft Logs.*limits.*recent.*history/i);
    expect(result.message).toMatch(/partial.*older kills or wipes/i);
  });
  it("fails on an unknown code by name, before the dossier schema sees it", () => {
    expect(() =>
      contractLimitation({
        source: "warcraft_logs",
        character,
        code: "made_up_code"
      })
    ).toThrow("unknown_limitation_code:made_up_code");
  });

  it("maps a recorded code at the boundary", () => {
    expect(
      contractLimitation({
        source: "blizzard",
        character,
        code: "schema_drift",
        observedAt: "2026-09-26T00:00:00.000Z"
      })
    ).toMatchObject({
      code: "schema_changed",
      affects: "cutting_edge",
      recovery: "none"
    });
  });
});

describe("mergeLimitations", () => {
  const gone = {
    source: "warcraft_logs",
    character,
    code: "parse_unavailable",
    observedAt: "2026-12-23T10:00:00.000Z",
    recovery: "none"
  } as const;
  const outage = {
    source: "warcraft_logs",
    character,
    code: "parse_unavailable",
    observedAt: "2026-12-23T11:00:00.000Z",
    retryAt: "2026-12-23T11:15:00.000Z"
  } as const;

  it.each([
    ["first", [gone, outage]],
    ["last", [outage, gone]]
  ])("keeps the retry one name has, the other %s (#850)", (_name, items) => {
    // Break caught: a deleted report under one name hid the retry another
    // name's outage had scheduled.
    const merged = mergeLimitations(items);
    expect(merged).toHaveLength(1);
    expect(merged[0]).toMatchObject({
      observedAt: items[0]!.observedAt,
      retryAt: outage.retryAt
    });
    expect(contractLimitation(merged[0]!).recovery).toBe("automatic");
  });

  it("promises no retry when no name has one", () => {
    expect(mergeLimitations([gone, gone])).toMatchObject([
      { recovery: "none" }
    ]);
  });
});

describe("collectionProgress", () => {
  it("keeps a step whose code the contract does not name, without the code", () => {
    expect(
      collectionProgress([
        {
          id: "warcraft_logs_history",
          state: "limited",
          limitationCode: "made_up_code"
        }
      ] as Parameters<typeof collectionProgress>[0])
    ).toEqual([{ id: "warcraft_logs_history", state: "limited" }]);
  });
});
