// @vitest-environment jsdom

import { act, cleanup, render, screen, waitFor } from "@testing-library/react";
import "@testing-library/jest-dom/vitest";
import type { ApplicantDossier } from "@slashwho/contracts";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

const vitals = vi.hoisted(() => ({ asked: 0 }));

vi.mock("next/navigation", () => ({
  usePathname: () => "/",
  useRouter: () => ({ push: vi.fn() })
}));
// The chunk never arrives, as on a connection that drops.
vi.mock("./dossier-web-vitals", () => {
  vitals.asked += 1;
  throw new Error("chunk_lost");
});

import { DossierPageClient } from "../app/dossiers/[region]/[realm]/[name]/dossier-page-client";
import { resetDossierLoadViews } from "../lib/dossier-load-view";

const identity = {
  region: "eu",
  realm: "silvermoon",
  name: "inventedname"
} as const;
const dossier: ApplicantDossier = {
  root: identity,
  publishedVersion: "g.test",
  research: { state: "complete", message: "Research is complete." },
  characters: [
    {
      key: identity,
      displayName: "Inventedname",
      className: null,
      source: "raiderio_declared",
      raiderIoUrl: "https://raider.io/characters/eu/silvermoon/inventedname"
    }
  ],
  raids: [],
  cuttingEdges: [],
  limitations: []
};

const fetchMock = vi.fn<(path: string, init?: RequestInit) => unknown>();

function reports(): Record<string, unknown>[] {
  return fetchMock.mock.calls
    .filter(([path]) => path === "/api/dossier-loads")
    .map(
      ([, init]) => JSON.parse(init!.body as string) as Record<string, unknown>
    );
}

beforeEach(() => {
  resetDossierLoadViews();
  window.history.replaceState(null, "", "/dossiers/eu/silvermoon/inventedname");
  vi.spyOn(performance, "getEntriesByType").mockImplementation(
    () => [{ name: window.location.href }] as unknown as PerformanceEntry[]
  );
  vi.stubGlobal("fetch", fetchMock);
});

afterEach(() => {
  cleanup();
  fetchMock.mockReset();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

it("reports the page's own reads, and stands without the web vitals (#795)", async () => {
  fetchMock.mockImplementation(async (path) =>
    path === "/api/dossier-loads"
      ? new Response(null, { status: 204 })
      : path === "/api/account/session"
        ? Response.json({ account: null })
        : Response.json(dossier)
  );
  const view = render(
    <DossierPageClient identity={identity} initialDossier={null} jobId={null} />
  );
  await screen.findByRole("heading", { name: "Connected characters" });
  await waitFor(() => expect(vitals.asked).toBe(1));
  await act(async () => {});
  expect(
    screen.getByRole("heading", { name: "Connected characters" })
  ).toBeVisible();
  expect(reports()).toEqual([]);
  view.unmount();

  const [report, ...rest] = reports();
  expect(rest).toEqual([]);
  expect(report).toMatchObject({
    viewStart: "load",
    earlyRead: false,
    fullReads: 1,
    sizeBucket: "small",
    characterBucket: "1",
    dossierShownMs: expect.any(Number) as number,
    charactersShownMs: expect.any(Number) as number,
    firstValidateMs: expect.any(Number) as number
  });
  expect(report).not.toHaveProperty("lcpMs");
  expect(JSON.stringify(report)).not.toMatch(/invented|silvermoon/i);
});

it("counts a dossier that could not be reached", async () => {
  fetchMock.mockRejectedValue(new TypeError("offline"));
  const view = render(
    <DossierPageClient identity={identity} initialDossier={null} jobId={null} />
  );
  await screen.findByRole("alert");
  view.unmount();
  const [report] = reports();
  expect(report).toMatchObject({ unreachable: 1, dossier_network: 1 });
  expect(report).not.toHaveProperty("dossierShownMs");
});

it("does not report the demo, which reads no dossier", () => {
  const view = render(
    <DossierPageClient
      identity={identity}
      initialDossier={dossier}
      jobId={null}
      canAddCharacters={false}
      frozenEvidencePath="/demo/evidence/x"
    />
  );
  view.unmount();
  expect(reports()).toEqual([]);
});
