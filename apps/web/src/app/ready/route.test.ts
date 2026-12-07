import { expect, it, vi } from "vitest";

let ready: () => Promise<boolean> = async () => true;
vi.mock("../../server/container", () => ({
  getContainer: async () => ({ ready: () => ready() })
}));
const { warn } = vi.hoisted(() => ({ warn: vi.fn() }));
vi.mock("../../server/logger", () => ({
  webLogger: { info: vi.fn(), warn, error: vi.fn() }
}));

import { GET } from "./route";

it("reports database readiness without exposing configuration", async () => {
  // Break caught: Railway could route traffic before migrations/database are usable.
  let response = await GET();
  expect(response.status).toBe(200);
  await expect(response.json()).resolves.toEqual({ status: "ready" });

  ready = async () => false;
  response = await GET();
  expect(response.status).toBe(503);
  await expect(response.json()).resolves.toEqual({ status: "not_ready" });
  // A database that answers "not ready" is a state, not a failure.
  expect(warn).not.toHaveBeenCalled();
});

it("logs a failed readiness check by class only and still answers 503 (#861)", async () => {
  // Break caught: `.catch(() => false)` turned a thrown check into a 503
  // and left no record of why.
  ready = async () => true;
  await GET();
  warn.mockClear();
  ready = async () => {
    throw Object.assign(
      new Error("connect ECONNREFUSED postgres://Fakename#1234@db:5432"),
      { name: "ReadinessError" }
    );
  };

  const response = await GET();

  expect(response.status).toBe(503);
  expect(response.headers.get("cache-control")).toBe("no-store");
  await expect(response.json()).resolves.toEqual({ status: "not_ready" });
  expect(warn).toHaveBeenCalledExactlyOnceWith({
    event: "readiness_check_failed",
    errorName: "ReadinessError",
    errorCode: null
  });
  expect(JSON.stringify(warn.mock.calls)).not.toMatch(/Fakename|postgres:/);

  // Once per change of state, not per probe (#865).
  expect((await GET()).status).toBe(503);
  expect(warn).toHaveBeenCalledOnce();
});
