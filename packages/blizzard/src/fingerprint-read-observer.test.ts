import { setTimeout as delay } from "node:timers/promises";

import { describe, expect, it } from "vitest";

import {
  createBlizzardClient,
  type CreateBlizzardClientOptions
} from "./index";
import {
  fingerprintFromBytes,
  type FingerprintParser
} from "./fingerprint-parser";

const key = { region: "eu", realm: "silvermoon", name: "sentinel" } as const;
const small = { achievements: [{ id: 7, completed_timestamp: 70 }] };

/** Parses here, after `wait`, and says how many parses it holds. */
function parserOf(wait?: Promise<void>): FingerprintParser {
  let pending = 0;
  return {
    pendingParses: () => pending,
    async parse(body) {
      pending += 1;
      await wait;
      pending -= 1;
      return fingerprintFromBytes(body);
    }
  };
}

function clientOf(
  read: (init?: RequestInit) => Promise<Response> | Response,
  options: Partial<CreateBlizzardClientOptions> = {}
) {
  let tokens = 0;
  return createBlizzardClient({
    fetch: async (input, init) =>
      new URL(String(input)).pathname === "/token"
        ? Response.json({
            access_token: `t${(tokens += 1)}`,
            expires_in: 86_400
          })
        : read(init),
    clientId: "id",
    clientSecret: "secret",
    fingerprintParser: parserOf(),
    ...options
  });
}

function observer() {
  const stages: string[] = [];
  return {
    stages,
    onRead: {
      sent: () => void stages.push("sent"),
      received: () => void stages.push("received"),
      parsing: () => void stages.push("parsing"),
      queued: (pending: number) => void stages.push(`queued ${pending}`),
      settled: () => void stages.push("settled")
    }
  };
}

const whole = ["sent", "received", "parsing", "queued 1", "settled"];

/** A 200 whose headers arrive and whose body does not. */
const stalledBody = () => new Response(new ReadableStream({}));

describe("the stages of a fingerprint read (#718)", () => {
  it("reports each stage of a read, inside its limiter slot", async () => {
    const { stages, onRead } = observer();
    const client = clientOf(() => Response.json(small), {
      requestLimits: { maxConcurrent: 1, maxPerSecond: 10 }
    });
    await expect(
      client.getAchievementFingerprint(
        key,
        undefined,
        () => void stages.push("charged"),
        async (wait) => {
          const slot = await wait();
          stages.push("slot");
          return slot;
        },
        onRead
      )
    ).resolves.toEqual(new Map([[7, 70]]));
    expect(stages).toEqual(["charged", "slot", ...whole]);
  });

  it("reports only the stages a failed read reached", async () => {
    const refused = observer();
    await expect(
      clientOf(
        () => new Response("", { status: 404 })
      ).getAchievementFingerprint(
        key,
        undefined,
        undefined,
        undefined,
        refused.onRead
      )
    ).rejects.toMatchObject({ kind: "not_found" });
    expect(refused.stages).toEqual(["sent", "settled"]);

    const unreachable = observer();
    await expect(
      clientOf(() => {
        throw new TypeError("fetch failed");
      }).getAchievementFingerprint(
        key,
        undefined,
        undefined,
        undefined,
        unreachable.onRead
      )
    ).rejects.toMatchObject({ kind: "transient" });
    expect(unreachable.stages).toEqual(["sent", "settled"]);

    const malformed = observer();
    await expect(
      clientOf(() => new Response("{ not json")).getAchievementFingerprint(
        key,
        undefined,
        undefined,
        undefined,
        malformed.onRead
      )
    ).rejects.toMatchObject({ kind: "schema_drift" });
    expect(malformed.stages).toEqual(whole);
  });

  it("settles a read whose body stalls when its deadline ends it", async () => {
    const { stages, onRead } = observer();
    await expect(
      clientOf(stalledBody, {
        requestDeadlineMs: 20
      }).getAchievementFingerprint(key, undefined, undefined, undefined, onRead)
    ).rejects.toMatchObject({ kind: "transient", failureCode: "timeout" });
    expect(stages).toEqual(["sent", "received", "settled"]);
  });

  it("settles a cancelled read while its parse is still owed", async () => {
    // Break caught: settling only when the abandoned parse ends would charge
    // the cycle for time it did not wait.
    const { stages, onRead } = observer();
    const cancel = new AbortController();
    let finish = () => {};
    const read = clientOf(() => Response.json(small), {
      fingerprintParser: parserOf(new Promise((resolve) => (finish = resolve)))
    }).getAchievementFingerprint(
      key,
      cancel.signal,
      undefined,
      undefined,
      onRead
    );
    while (!stages.includes("queued 1")) await delay(1);
    cancel.abort(new Error("cancelled"));
    await expect(read).rejects.toThrow("cancelled");
    expect(stages).toEqual(whole);
    finish();
    await delay(1);
    expect(stages).toEqual(whole);
  });

  it("reports nothing sent for a read cancelled before it was", async () => {
    const { stages, onRead } = observer();
    const cancel = new AbortController();
    await expect(
      clientOf(() => Response.json(small)).getAchievementFingerprint(
        key,
        cancel.signal,
        () => cancel.abort(new Error("cancelled")),
        undefined,
        onRead
      )
    ).rejects.toThrow("cancelled");
    expect(stages).not.toContain("sent");
  });

  it("reports a refused token's retry as a request of its own", async () => {
    const { stages, onRead } = observer();
    let reads = 0;
    await clientOf(() =>
      (reads += 1) === 1
        ? new Response("", { status: 401 })
        : Response.json(small)
    ).getAchievementFingerprint(key, undefined, undefined, undefined, onRead);
    expect(stages).toEqual(["sent", "settled", ...whole]);
  });
});
