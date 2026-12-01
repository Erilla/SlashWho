import { levelOf, recordingLogger } from "./test-support/recording-logger";
import { expect, it } from "vitest";
import {
  notifyGroupMerges,
  notifyGroupRejoins,
  reportWebRejoins
} from "./group-merge-alert";
it("alerts on observed bridges but keeps manual-only merges in the log", async () => {
  const events: unknown[] = [];
  await notifyGroupMerges(
    {
      notify: async (alert) => {
        events.push(alert);
      }
    },
    [
      { groupSizes: [2, 3], sources: ["fingerprint"], throughObserved: true },
      { groupSizes: [4, 5], sources: [], throughObserved: false }
    ]
  );
  expect(events).toEqual([
    {
      event: "character_groups_merged",
      details: {
        groups: 2,
        group1Size: 2,
        group2Size: 3,
        fingerprintPresent: 1
      }
    }
  ]);
});

it("sends a rejoin as a count, whatever merged, and nothing for none (#903)", async () => {
  const events: unknown[] = [];
  const logged: unknown[] = [];
  const notifier = {
    notify: async (alert: unknown) => {
      events.push(alert);
    }
  };
  const logger = {
    info: (value: Record<string, unknown>) => logged.push(value)
  };
  await notifyGroupRejoins(notifier, 0, "maintenance", logger);
  expect(events).toEqual([]);
  await notifyGroupRejoins(notifier, 2, "notice", logger);
  expect(events).toEqual([
    { event: "character_groups_rejoined", details: { rejoins: 2 } }
  ]);
  expect(logged).toEqual([
    { event: "character_groups_rejoined", stage: "notice", rejoins: 2 }
  ]);
});

it("rethrows a failed rejoin send only when asked, so a notice job retries (#903)", async () => {
  const failing = {
    notify: async () => {
      throw new Error("webhook_delivery_failed");
    }
  };
  await expect(
    notifyGroupRejoins(failing, 1, "maintenance")
  ).resolves.toBeUndefined();
  await expect(
    notifyGroupRejoins(failing, 1, "notice", undefined, { rethrow: true })
  ).rejects.toThrow("webhook_delivery_failed");
});

it("logs a web rejoin before enqueueing it, and logs a failed enqueue without throwing (#903)", async () => {
  const logged: Array<Record<string, unknown>> = [];
  const logger = recordingLogger((value) => logged.push(value));
  const enqueued: number[] = [];
  await reportWebRejoins(0, {
    logger,
    queue: { enqueueGroupRejoinNotice: async (n) => void enqueued.push(n) }
  });
  expect([logged, enqueued]).toEqual([[], []]);
  await reportWebRejoins(2, {
    logger,
    queue: { enqueueGroupRejoinNotice: async (n) => void enqueued.push(n) }
  });
  expect(enqueued).toEqual([2]);
  await expect(
    reportWebRejoins(1, {
      logger,
      queue: {
        enqueueGroupRejoinNotice: async () => {
          throw new Error("queue_down");
        }
      }
    })
  ).resolves.toBeUndefined();
  expect(logged).toEqual([
    { event: "character_groups_rejoined", stage: "web", rejoins: 2 },
    { event: "character_groups_rejoined", stage: "web", rejoins: 1 },
    {
      event: "character_groups_rejoin_notice_failed",
      errorName: "Error",
      errorCode: null
    }
  ]);
  expect(logged.map(levelOf)).toEqual(["info", "info", "warn"]);
});
