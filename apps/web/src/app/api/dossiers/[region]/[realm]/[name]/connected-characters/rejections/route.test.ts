import { safeApiErrorSchema } from "@slashwho/contracts";
import type {
  PublicReadAuthorizationResult,
  MeasurementScope
} from "@slashwho/application";
import { beforeEach, describe, expect, it, vi } from "vitest";

const characterUrl = "https://raider.io/characters/eu/silvermoon/other";

let result: unknown;
const calls: { method: string; root: unknown; input: unknown }[] = [];
let admission: PublicReadAuthorizationResult;
const admissionCalls: {
  headers: Pick<Headers, "get">;
  scope?: MeasurementScope | undefined;
}[] = [];
const searches = {
  async authorizeConnectionMutation(
    headers: Pick<Headers, "get">,
    scope?: MeasurementScope
  ) {
    admissionCalls.push({ headers, scope });
    return admission;
  }
};

const dossiers = {
  async rejectConnectedCharacter(root: unknown, input: unknown) {
    calls.push({ method: "reject", root, input });
    return result;
  },
  async undoConnectedCharacterRejection(root: unknown, input: unknown) {
    calls.push({ method: "undo", root, input });
    return result;
  }
};

vi.mock("../../../../../../../../server/container", () => ({
  getContainer: async () => ({ dossiers, searches })
}));

import { DELETE, POST } from "./route";

const characterContext = {
  params: Promise.resolve({ region: "eu", realm: "silvermoon", name: "ryii" })
};

function request(method: "POST" | "DELETE", body: unknown): Request {
  return new Request(
    "https://slashwho.example/api/dossiers/eu/silvermoon/ryii/connected-characters/rejections",
    {
      method,
      headers: {
        "content-type": "application/json",
        "x-real-ip": "203.0.113.8"
      },
      body: JSON.stringify(body)
    }
  );
}

beforeEach(() => {
  result = { kind: "rejected" };
  calls.length = 0;
  admission = { allowed: true };
  admissionCalls.length = 0;
});

describe.each([
  ["POST", POST, "reject", "rejected"],
  ["DELETE", DELETE, "undo", "undone"]
] as const)("%s rejections (#903)", (method, handler, action, done) => {
  it("charges the connection mutation allowance once, then acts, with no-store", async () => {
    result = { kind: done };
    const input = request(method, { characterUrl });
    const response = await handler(input, characterContext);
    expect(response.status).toBe(200);
    expect(response.headers.get("cache-control")).toBe("no-store");
    expect(await response.json()).toEqual({ kind: "ready" });
    expect(admissionCalls).toHaveLength(1);
    expect(admissionCalls[0]?.headers).toBe(input.headers);
    expect(calls).toEqual([
      {
        method: action,
        root: { region: "eu", realm: "silvermoon", name: "ryii" },
        input: { characterUrl }
      }
    ]);
  });

  it("acts on nothing when the allowance refuses", async () => {
    admission = {
      allowed: false,
      limiter: "connection_mutation",
      retryAfterSeconds: 19
    };
    const response = await handler(
      request(method, { characterUrl }),
      characterContext
    );
    expect(response.status).toBe(429);
    expect(response.headers.get("cache-control")).toBe("no-store");
    expect(calls).toEqual([]);
  });

  it("refuses an invalid body without charging", async () => {
    const response = await handler(request(method, {}), characterContext);
    expect(response.status).toBe(400);
    expect(admissionCalls).toEqual([]);
    expect(calls).toEqual([]);
  });

  it("answers a cut that did not split with an id-free 503", async () => {
    result = { kind: "unavailable" };
    const response = await handler(
      request(method, { characterUrl }),
      characterContext
    );
    expect(response.status).toBe(503);
    expect(safeApiErrorSchema.parse(await response.json()).error.code).toBe(
      "connection_rejection_unavailable"
    );
  });
});

it("answers missing identically for reject and undo, so neither is an oracle", async () => {
  result = { kind: "missing" };
  const bodies: unknown[] = [];
  for (const [method, handler] of [
    ["POST", POST],
    ["DELETE", DELETE]
  ] as const) {
    const response = await handler(
      request(method, { characterUrl }),
      characterContext
    );
    expect(response.status).toBe(404);
    expect(response.headers.get("cache-control")).toBe("no-store");
    bodies.push(await response.json());
  }
  expect(bodies[0]).toEqual(bodies[1]);
  expect(safeApiErrorSchema.parse(bodies[0]).error.code).toBe(
    "connection_not_found"
  );
});
