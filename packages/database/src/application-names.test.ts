import { expect, it } from "vitest";

import {
  DATABASE_APPLICATION_NAMES,
  scriptPoolConfig,
  scriptQueueOptions
} from "./application-names";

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
    migrate: "slashwho-migrate",
    script: "slashwho-script",
    scriptQueue: "slashwho-script-queue"
  });
  // PostgreSQL truncates application_name past 63 bytes.
  for (const name of names) expect(name).toMatch(/^slashwho-[a-z-]{1,54}$/);
});

it("names the operator scripts' pools and queues (#897)", () => {
  // Break caught: an ops run against test or production showed a blank
  // application_name, indistinguishable from a foreign client.
  expect(scriptPoolConfig("postgres://db")).toEqual({
    connectionString: "postgres://db",
    application_name: "slashwho-script"
  });
  expect(scriptQueueOptions("postgres://db")).toEqual({
    connectionString: "postgres://db",
    applicationName: "slashwho-script-queue"
  });
});
