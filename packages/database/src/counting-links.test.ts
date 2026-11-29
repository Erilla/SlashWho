import { describe, expect, it } from "vitest";

import {
  COUNTING_LINKS,
  DIRECT_LINKS_FROM,
  OBSERVED_NOT_EXPIRED,
  REJECTED_BETWEEN_IDS,
  REJECTED_BETWEEN_IDS_FOR_REVIEWER
} from "./counting-links";

const sameComponent =
  "NOT EXISTS (SELECT 1 FROM reach same WHERE same.side = 0 AND same.id = $2::uuid)";

describe("counting-links fragments (#903)", () => {
  it("lets only the reviewer's rule link inside one component", () => {
    expect(REJECTED_BETWEEN_IDS_FOR_REVIEWER).toContain(sameComponent);
    expect(REJECTED_BETWEEN_IDS).not.toContain(sameComponent);
    expect(
      REJECTED_BETWEEN_IDS_FOR_REVIEWER.replace(
        `\n    AND ${sameComponent}`,
        ""
      )
    ).toBe(REJECTED_BETWEEN_IDS);
  });

  it("gives a cut's direct links every counting rule but expiry", () => {
    const expiry = OBSERVED_NOT_EXPIRED("connection.observed_at");
    expect(COUNTING_LINKS).toContain(expiry);
    expect(DIRECT_LINKS_FROM).not.toContain(expiry);
    expect(DIRECT_LINKS_FROM).toContain("rejection.kind = 'rejected'");
  });
});
