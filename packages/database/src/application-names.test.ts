import { expect, it } from "vitest";

import { DATABASE_APPLICATION_NAMES } from "./application-names";

it("gives every pool and queue its own application_name (#897)", () => {
  // Break caught: two clients sharing a name, as the worker's pool and its
  // pg-boss once did, cannot be told apart in pg_stat_activity.
  const names = Object.values(DATABASE_APPLICATION_NAMES);
  expect(new Set(names).size).toBe(names.length);
  expect(DATABASE_APPLICATION_NAMES).toEqual({
    web: "slashwho-web",
    webQueue: "slashwho-web-queue",
    worker: "slashwho-worker",
    workerQueue: "slashwho-worker-queue",
    migrate: "slashwho-migrate"
  });
  // PostgreSQL truncates application_name past 63 bytes.
  for (const name of names) expect(name).toMatch(/^slashwho-[a-z-]{1,54}$/);
});
