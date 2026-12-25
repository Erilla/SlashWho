import { expect, it } from "vitest";

import committed from "../packages/domain/src/raid-lookup.generated.json" with { type: "json" };
import { buildRaidLookup } from "./raid-lookup.mts";

it("is what `corepack pnpm generate:raid-lookup` writes", () => {
  expect(committed).toEqual(buildRaidLookup());
});
