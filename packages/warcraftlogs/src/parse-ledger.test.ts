import { describe, expect, it } from "vitest";

import { createParseLedger } from "./parse-ledger";
import type { WarcraftLogsLimitation } from "./types";

const gone: WarcraftLogsLimitation = {
  kind: "limitation",
  code: "parse_unavailable",
  retryable: false
};
const outage: WarcraftLogsLimitation = {
  kind: "limitation",
  code: "parse_unavailable"
};

describe("which limitation the parse ledger keeps for a code (#850)", () => {
  it.each([
    ["first", [gone, outage]],
    ["last", [outage, gone]]
  ])("keeps the retryable one, the gone report raised %s", (_name, raised) => {
    const ledger = createParseLedger();
    for (const limitation of raised) ledger.raise(limitation, "fight_parses");

    expect(ledger.outcome().parseLimitations).toEqual([outage]);
    expect(ledger.outcome().parseLimitation).toEqual(outage);
  });

  it("keeps a zone's retryable failure beside a gone report", () => {
    const ledger = createParseLedger();
    ledger.raiseTier(outage);
    ledger.raise(gone, "fight_parses");

    expect(ledger.outcome().parseLimitations).toEqual([outage]);
  });

  it("keeps the first of any other code", () => {
    const ledger = createParseLedger();
    const first = {
      kind: "limitation",
      code: "parse_rate_limited",
      retryAfterMs: 1_000
    } as const;
    ledger.raise(first, "fight_parses");
    ledger.raise({ ...first, retryAfterMs: 2_000 }, "fight_parses");

    expect(ledger.outcome().parseLimitations).toEqual([first]);
  });
});
