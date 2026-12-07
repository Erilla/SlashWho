import { expect, it, vi } from "vitest";

import { createWebLogger } from "./logger";
import { logWebStart } from "./web-start";

it("marks a web start with one record of the process's age (#865)", () => {
  // Break caught: forty web starts on test left no structured record, so a
  // restart could not be told from a quiet spell.
  const logger = { info: vi.fn() };

  logWebStart(logger, 1.2345);

  expect(logger.info).toHaveBeenCalledExactlyOnceWith({
    event: "web_started",
    uptimeMs: 1235
  });
});

it("keeps every web_started field through the web logger's allowlist (#865)", () => {
  // Break caught: a field missing from the allowlist is dropped before
  // serialization, leaving a record with no timing.
  const lines: string[] = [];
  const logger = createWebLogger({ write: (line: string) => lines.push(line) });

  logWebStart(logger, 2);

  expect(JSON.parse(lines[0]!)).toMatchObject({
    event: "web_started",
    uptimeMs: 2000
  });
  expect(JSON.parse(lines[0]!)).not.toHaveProperty("droppedFields");
});
