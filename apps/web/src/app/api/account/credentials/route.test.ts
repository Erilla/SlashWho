import { beforeEach, expect, it, vi } from "vitest";
import {
  heldBody,
  operatorMutation
} from "../../../../server/operator-auth-test-fixture";

const state = vi.hoisted(() => ({
  available: true,
  authenticate: vi.fn(),
  summary: vi.fn(),
  replace: vi.fn(),
  remove: vi.fn()
}));
vi.mock("../../../../server/container", () => ({
  getContainer: async () => ({
    accountOrigin: "https://slashwho.example",
    accountAuth: state,
    accountCredentials: state.available ? state : null
  })
}));
import { GET, PUT, DELETE } from "./route";

beforeEach(() => {
  vi.clearAllMocks();
  state.available = true;
  state.authenticate.mockResolvedValue({
    sessionId: "session",
    principal: {
      kind: "account",
      accountId: "alice",
      email: "a@example.test",
      role: "user",
      passwordChangeRequired: false
    }
  });
  state.summary.mockResolvedValue([
    {
      provider: "warcraftlogs",
      present: true,
      version: 1,
      updatedAt: new Date()
    }
  ]);
  state.replace.mockResolvedValue("saved");
  state.remove.mockResolvedValue(true);
});

it("deletes only the current provider version", async () => {
  const request = () =>
    operatorMutation(
      {
        provider: "warcraftlogs",
        expectedVersion: 1,
        expectedAccountEmail: "a@example.test"
      },
      {},
      "DELETE"
    );
  expect((await DELETE(request())).status).toBe(200);
  expect(state.remove).toHaveBeenCalledWith(
    { accountId: "alice", sessionId: "session" },
    "warcraftlogs",
    1,
    expect.anything()
  );
  state.remove.mockResolvedValue(false);
  expect((await DELETE(request())).status).toBe(409);
});

it("fails clearly without encryption configuration", async () => {
  state.available = false;
  expect(
    (await GET(new Request("https://slashwho.example/api/account/credentials")))
      .status
  ).toBe(503);
  expect(
    (
      await PUT(
        operatorMutation(
          {
            provider: "raiderio",
            values: { accessKey: "key" },
            replace: false,
            expectedVersion: 0,
            expectedAccountEmail: "a@example.test"
          },
          {},
          "PUT"
        )
      )
    ).status
  ).toBe(503);
});

it("returns only account credential metadata", async () => {
  const result = await GET(
    new Request("https://slashwho.example/api/account/credentials")
  );
  expect(result.status).toBe(200);
  expect(JSON.stringify(await result.json())).not.toContain("clientSecret");
  expect(state.summary).toHaveBeenCalledWith("alice", expect.anything());
});

it("requires explicit replacement and matching version", async () => {
  const body = {
    provider: "warcraftlogs",
    values: { clientId: "id", clientSecret: "secret-a" },
    replace: false,
    expectedVersion: 1,
    expectedAccountEmail: "a@example.test"
  };
  expect((await PUT(operatorMutation(body, {}, "PUT"))).status).toBe(409);
  expect(state.replace).not.toHaveBeenCalled();
  expect(
    (await PUT(operatorMutation({ ...body, replace: true }, {}, "PUT"))).status
  ).toBe(200);
  expect(state.replace).toHaveBeenCalledWith(
    { accountId: "alice", sessionId: "session" },
    "warcraftlogs",
    body.values,
    1,
    expect.anything()
  );
});

it("rejects an old account form even when the new account has a matching key version", async () => {
  state.authenticate.mockResolvedValue({
    sessionId: "session",
    principal: {
      kind: "account",
      accountId: "bob",
      email: "b@example.test",
      role: "user",
      passwordChangeRequired: false
    }
  });
  const response = await PUT(
    operatorMutation(
      {
        provider: "warcraftlogs",
        values: { clientId: "a-id", clientSecret: "a-secret" },
        replace: true,
        expectedVersion: 1,
        expectedAccountEmail: "a@example.test"
      },
      {},
      "PUT"
    )
  );
  expect(response.status).toBe(409);
  expect(state.replace).not.toHaveBeenCalled();
});

it("rejects forced-change sessions and invalid provider pairs", async () => {
  expect(
    (
      await PUT(
        operatorMutation(
          {
            provider: "blizzard",
            values: { clientId: "id" },
            replace: false,
            expectedVersion: 0,
            expectedAccountEmail: "a@example.test"
          },
          {},
          "PUT"
        )
      )
    ).status
  ).toBe(400);
  state.authenticate.mockResolvedValue({
    sessionId: "session",
    principal: {
      kind: "account",
      accountId: "alice",
      role: "user",
      passwordChangeRequired: true
    }
  });
  expect(
    (await GET(new Request("https://slashwho.example/api/account/credentials")))
      .status
  ).toBe(401);
  expect(
    (await DELETE(operatorMutation({ provider: "warcraftlogs" }, {}, "DELETE")))
      .status
  ).toBe(401);
});

it("authenticates under each handler's request scope", async () => {
  // Break caught: an unscoped authenticate leaves the session lookup out of
  // dbMs, so an auth-only request logs no database time at all.
  await GET(new Request("https://slashwho.example/api/account/credentials"));
  await DELETE(
    operatorMutation(
      {
        provider: "warcraftlogs",
        expectedVersion: 1,
        expectedAccountEmail: "a@example.test"
      },
      {},
      "DELETE"
    )
  );
  expect(state.authenticate).toHaveBeenCalledTimes(2);
  for (const call of state.authenticate.mock.calls) {
    expect(call[1]).toEqual(
      expect.objectContaining({ time: expect.any(Function) })
    );
  }
});

it.each([
  ["PUT", PUT],
  ["DELETE", DELETE]
] as const)(
  "%s checks the session only once the body has arrived",
  async (method, handler) => {
    const { request, send } = heldBody(
      {
        provider: "warcraftlogs",
        values: { clientId: "id", clientSecret: "secret" },
        replace: true,
        expectedVersion: 1,
        expectedAccountEmail: "a@example.test"
      },
      {},
      method
    );
    const response = handler(request);
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(state.authenticate).not.toHaveBeenCalled();
    send();
    expect((await response).status).toBe(200);
    expect(state.authenticate).toHaveBeenCalledOnce();
  }
);

it.each([
  ["PUT", PUT],
  ["DELETE", DELETE]
] as const)(
  "%s reports a missing session before an invalid request",
  async (method, handler) => {
    const wrongOrigin = () =>
      operatorMutation({}, { origin: "https://other.example" }, method);
    expect((await handler(wrongOrigin())).status).toBe(400);
    state.authenticate.mockResolvedValue({ principal: null });
    expect((await handler(wrongOrigin())).status).toBe(401);
    expect((await handler(operatorMutation("{", {}, method))).status).toBe(401);
    expect(state.replace).not.toHaveBeenCalled();
    expect(state.remove).not.toHaveBeenCalled();
  }
);
