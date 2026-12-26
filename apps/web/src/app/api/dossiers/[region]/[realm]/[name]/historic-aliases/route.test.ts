import { safeApiErrorSchema } from "@slashwho/contracts";
import type { PublicReadAuthorizationResult } from "@slashwho/application";
import { beforeEach, describe, expect, it, vi } from "vitest";

const root = { region: "eu", realm: "silvermoon", name: "ryii" };
const alias = { region: "eu", realm: "old-realm", name: "former" };
const body = { character: root, name: "Former", realm: "old-realm" };

let result: string;
let admission: PublicReadAuthorizationResult;
const steps: unknown[] = [];
const searches = {
  async authorizeConnectionMutation(headers: Pick<Headers, "get">) {
    steps.push(["charge", headers.get("x-real-ip")]);
    return admission;
  }
};
const dossiers = {
  async addHistoricAlias(...args: unknown[]) {
    steps.push(["add", ...args.slice(0, 3)]);
    return result;
  },
  async removeHistoricAlias(...args: unknown[]) {
    steps.push(["remove", ...args.slice(0, 3)]);
    return result;
  }
};

vi.mock("../../../../../../../server/container", () => ({
  getContainer: async () => ({ dossiers, searches })
}));

import { DELETE, POST } from "./route";

const context = { params: Promise.resolve(root) };

function request(method: "POST" | "DELETE", value: unknown): Request {
  return new Request(
    "https://slashwho.example/api/dossiers/eu/silvermoon/ryii/historic-aliases",
    {
      method,
      headers: {
        "content-type": "application/json",
        "x-real-ip": "203.0.113.8"
      },
      body: JSON.stringify(value)
    }
  );
}

beforeEach(() => {
  steps.length = 0;
  admission = { allowed: true };
});

describe.each([
  ["POST", POST, "add", "added", "connection_not_found"],
  ["DELETE", DELETE, "remove", "removed", "historic_alias_not_found"]
] as const)("%s a former name", (method, handler, action, done, notFound) => {
  it("charges the connection mutation allowance once, then acts, with no-store", async () => {
    result = done;
    const response = await handler(request(method, body), context);
    expect(response.status).toBe(200);
    expect(response.headers.get("cache-control")).toBe("no-store");
    expect(await response.json()).toEqual({ kind: "ready" });
    expect(steps).toEqual([
      ["charge", "203.0.113.8"],
      [action, root, root, alias]
    ]);
  });

  it("acts on nothing when the allowance refuses", async () => {
    admission = {
      allowed: false,
      limiter: "connection_mutation",
      retryAfterSeconds: 19
    };
    const response = await handler(request(method, body), context);
    expect(response.status).toBe(429);
    expect(response.headers.get("retry-after")).toBe("19");
    expect(response.headers.get("cache-control")).toBe("no-store");
    expect(steps).toEqual([["charge", "203.0.113.8"]]);
  });

  it("refuses an invalid body without charging", async () => {
    const response = await handler(request(method, {}), context);
    expect(response.status).toBe(400);
    expect(steps).toEqual([]);
  });

  it("answers a missing name with an ordinary not-found", async () => {
    result = "missing";
    const response = await handler(request(method, body), context);
    expect(response.status).toBe(404);
    expect(safeApiErrorSchema.parse(await response.json()).error.code).toBe(
      notFound
    );
  });
});

describe("a former name's realm", () => {
  it.each(["old--realm", "-old-realm", "old-realm-", "-"])(
    "is refused when %s is not a well-formed slug, without charging",
    async (realm) => {
      const response = await POST(request("POST", { ...body, realm }), context);
      expect(response.status).toBe(400);
      expect(safeApiErrorSchema.parse(await response.json()).error.code).toBe(
        "invalid_character_url"
      );
      expect(steps).toEqual([]);
    }
  );

  it("can still be removed when it was stored in another form", async () => {
    result = "removed";
    const response = await DELETE(
      request("DELETE", { ...body, realm: "old--realm" }),
      context
    );
    expect(response.status).toBe(200);
  });
});
