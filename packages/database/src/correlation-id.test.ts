import { describe, expect, it } from "vitest";

import { runCorrelationId } from "./correlation-id";

describe("runCorrelationId", () => {
  it("keeps a uuid", () => {
    expect(runCorrelationId("0f8fad5b-d9cb-469f-a165-70867728950e")).toBe(
      "0f8fad5b-d9cb-469f-a165-70867728950e"
    );
  });

  it.each([undefined, null, "", "not-a-uuid", "0f8fad5b-d9cb-469f-a165"])(
    "writes null for %s",
    (value) => {
      expect(runCorrelationId(value)).toBeNull();
    }
  );
});
