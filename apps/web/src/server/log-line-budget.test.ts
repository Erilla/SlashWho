import { expect, it } from "vitest";

import { createLogLineBudget } from "./log-line-budget";

it("writes up to the limit an interval and counts what it did not", () => {
  let at = 1_000;
  const budget = createLogLineBudget({ intervalMs: 60_000, now: () => at });

  expect(budget.take("a", 2)).toEqual({ suppressed: 0 });
  expect(budget.take("a", 2)).toEqual({ suppressed: 0 });
  expect(budget.take("a", 2)).toBeNull();
  expect(budget.take("a", 2)).toBeNull();
  // Another kind is not held up by a flood of this one.
  expect(budget.take("b", 2)).toEqual({ suppressed: 0 });

  at += 59_999;
  expect(budget.take("a", 2)).toBeNull();
  at += 1;
  expect(budget.take("a", 2)).toEqual({ suppressed: 3 });
  expect(budget.take("a", 2)).toEqual({ suppressed: 0 });
});
