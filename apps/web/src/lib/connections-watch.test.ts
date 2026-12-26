import { applicationConfigSchema } from "@slashwho/application";
import { expect, it } from "vitest";

import { createConnectionsWatch } from "./connections-watch";
import { runningPollDelaysMs } from "./evidence-run-watch";

function watchAt() {
  let now = 0;
  return {
    watch: createConnectionsWatch(() => now),
    advance: (ms: number) => (now += ms)
  };
}

it("is due on the dossier's backoff while characters are pending", () => {
  const { watch, advance } = watchAt();
  for (const delayMs of [1_000, 2_000, 4_000, 8_000, 10_000, 10_000]) {
    watch.shown(true);
    expect(watch.within(Infinity)).toBe(delayMs);
    advance(delayMs - 1);
    expect(watch.due()).toBe(false);
    advance(1);
    expect(watch.due()).toBe(true);
  }
});

it("shortens another wait to its own, and leaves a shorter one alone", () => {
  const { watch } = watchAt();
  watch.shown(true);
  expect(watch.within(500)).toBe(500);
  expect(watch.within(8_000)).toBe(1_000);
});

it("asks for nothing once the sweep has finished, and starts afresh after", () => {
  const { watch, advance } = watchAt();
  watch.shown(true);
  advance(1_000);
  watch.shown(true);
  watch.shown(false);
  advance(60_000);
  expect(watch.due()).toBe(false);
  expect(watch.within(8_000)).toBe(8_000);
  watch.shown(true);
  expect(watch.within(8_000)).toBe(1_000);
});

it("stays well inside a visitor's public reads beside the evidence watch", () => {
  // Both spend the same per-minute allowance, and this is their busiest minute.
  const { PUBLIC_READS_PER_MINUTE: publicReads } =
    applicationConfigSchema.parse({
      BOT_API_KEY: "b".repeat(32),
      RATE_LIMIT_HASH_SECRET: "r".repeat(32)
    });
  const { watch, advance } = watchAt();
  let fullReads = 0;
  for (let elapsed = 0; elapsed < 60_000;) {
    watch.shown(true);
    fullReads += 1;
    const wait = watch.within(Infinity);
    advance(wait);
    elapsed += wait;
  }
  const progressReads = 60_000 / Math.min(...runningPollDelaysMs);
  expect(fullReads + progressReads).toBeLessThan(publicReads / 2);
});
