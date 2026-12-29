// @vitest-environment jsdom

import "@testing-library/jest-dom/vitest";
import type { ApplicantDossier, CharacterKey } from "@slashwho/contracts";
import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor
} from "@testing-library/react";
import { Suspense, use } from "react";
import { hydrateRoot, type Root } from "react-dom/client";
import { renderToString } from "react-dom/server";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

vi.mock("next/navigation", () => ({ useRouter: () => ({ push: vi.fn() }) }));

import { earlyReadSlot } from "../../../../../lib/early-dossier-read";
import type { ServerRead } from "../../../../../lib/server-read";
import {
  resetServerRead,
  ServerReadBoundary,
  ServerReadDossier
} from "./server-read-dossier";

const identity: CharacterKey = {
  region: "eu",
  realm: "silvermoon",
  name: "ryii"
};
const api = "/api/dossiers/eu/silvermoon/ryii";
const renderedAt = Date.parse("2026-12-27T12:00:00.000Z");
const at = (ms: number) => new Date(renderedAt + ms).toISOString();

const whole: ApplicantDossier = {
  root: identity,
  publishedVersion: "g.test",
  research: { state: "complete", message: "Complete." },
  characters: [
    {
      key: identity,
      displayName: "Ryii",
      className: "Mage",
      raiderIoUrl: "https://raider.io/characters/eu/silvermoon/ryii",
      source: "raiderio_declared",
      evidenceState: "partial",
      researchState: "complete",
      // Comes due between the server's render and the browser's.
      evidenceResumesAt: at(5_000)
    }
  ],
  raids: [
    {
      raidId: "42",
      raidName: "Invented Raid",
      imageUrl: null,
      cuttingEdge: null,
      bosses: [
        {
          bossId: "1",
          bossName: "Boss",
          bossOrder: 1,
          imageUrl: null,
          state: "no_logs"
        }
      ]
    }
  ],
  cuttingEdges: [],
  limitations: [
    {
      source: "warcraft_logs",
      code: "rate_limited",
      message: "Limited.",
      observedAt: at(-60_000),
      retryAt: at(8_000),
      recovery: "automatic",
      affects: "kill_history"
    } as ApplicantDossier["limitations"][number]
  ],
  lastCollectedAt: at(-59_000)
};
const settled: ApplicantDossier = {
  ...whole,
  characters: whole.characters.map((character) => {
    const settledCharacter = { ...character };
    delete settledCharacter.evidenceResumesAt;
    return settledCharacter;
  }),
  limitations: []
};
const topOf = (dossier: ApplicantDossier) => ({
  dossier: { ...dossier, raids: [] },
  renderedAt
});
const answer = (dossier: ApplicantDossier): ServerRead => ({
  status: 200,
  body: JSON.stringify(dossier),
  retryAfter: null
});
const loadingRest = "Loading the rest of the dossier…";
const fetched = vi.fn();
/** The page's own dossier reads, whatever else it asks for. */
const reads = () =>
  fetched.mock.calls.filter(([path]) => String(path).startsWith(api));

beforeEach(() => {
  fetched
    .mockReset()
    .mockImplementation((path: string) =>
      path.startsWith(api)
        ? Promise.resolve(Response.json(settled))
        : Promise.resolve(new Response(null, { status: 404 }))
    );
  vi.stubGlobal("fetch", fetched);
});
/** A read that gets no answer during the test, and one after it. */
const waiting: ((read: ServerRead) => void)[] = [];
const unanswered = () =>
  new Promise<ServerRead>((resolve) => waiting.push(resolve));

let root: Root | undefined;
afterEach(async () => {
  act(() => root?.unmount());
  root = undefined;
  cleanup();
  // The page watches for a stall until its read is answered.
  for (const send of waiting.splice(0)) send(answer(settled));
  await Promise.resolve();
  document.body.replaceChildren();
  resetServerRead();
  delete (window as unknown as Record<string, unknown>)[earlyReadSlot];
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

/** The page as the server sends it, taken over by a browser `later` ms on. */
function hydrate(later: number, read: Promise<ServerRead>) {
  const page = (
    <ServerReadDossier identity={identity} read={read} top={topOf(whole)} />
  );
  vi.useFakeTimers({ now: renderedAt, toFake: ["Date"] });
  const container = document.createElement("div");
  vi.stubGlobal("window", undefined);
  container.innerHTML = renderToString(page);
  vi.unstubAllGlobals();
  vi.stubGlobal("fetch", fetched);
  document.body.append(container);
  const served = container.querySelector("main");
  vi.setSystemTime(renderedAt + later);
  const complaints: unknown[] = [];
  act(() => {
    root = hydrateRoot(container, page, {
      onRecoverableError: (error) => complaints.push(error)
    });
  });
  return { container, served, complaints };
}

it.each([0, 1_000, 6_000, 60_000, 7_200_000, -7_200_000])(
  "keeps the server's HTML when the browser's clock is %i ms on",
  (later) => {
    const { container, served, complaints } = hydrate(later, unanswered());
    expect(complaints).toEqual([]);
    expect(container.querySelector("main")).toBe(served);
    // And then the page words its times by the browser's own clock.
    expect(container.querySelector(".dossier-refresh-age")).toHaveTextContent(
      later >= 7_200_000
        ? "2 hours ago"
        : later === 60_000 || later === 1_000 || later === 6_000
          ? "1 minute ago"
          : "just now"
    );
  }
);

it("shows the same waits in the server's top as in the full page", async () => {
  const waits = (container: Element) =>
    [...container.querySelectorAll(".dossier-wait-countdown")].map(
      (line) => line.textContent
    );
  // The full page's answer is checked against the contract, so it needs a character.
  const limited = { ...whole.limitations[0]!, character: null };
  const waitingMore: ApplicantDossier = {
    ...settled,
    limitations: [
      { ...limited, retryAt: at(600_000) },
      ...[1_260_000, 1_320_000, -5_000].map((later) => ({
        ...limited,
        code: "request_cap" as const,
        retryAt: at(later)
      }))
    ]
  };
  vi.useFakeTimers({ now: renderedAt, toFake: ["Date"] });
  let send!: (read: ServerRead) => void;
  const page = (
    <ServerReadDossier
      identity={identity}
      read={new Promise((resolve) => (send = resolve))}
      top={topOf(waitingMore)}
    />
  );
  const expected = [
    "Warcraft Logs limit resets in 10m",
    "More Warcraft Logs history due in 21m"
  ];
  const served = document.createElement("div");
  served.innerHTML = renderToString(page);
  expect(waits(served)).toEqual(expected);

  const { container } = render(page);
  expect(waits(container)).toEqual(expected);
  await act(async () => send(answer(waitingMore)));
  expect(
    await screen.findByRole("heading", { name: "Invented Raid" })
  ).toBeVisible();
  expect(waits(container)).toEqual(expected);
});

it("shows the top, then the raids, without asking for the dossier", async () => {
  let send!: (read: ServerRead) => void;
  render(
    <ServerReadDossier
      identity={identity}
      read={new Promise((resolve) => (send = resolve))}
      top={topOf(settled)}
    />
  );
  expect(
    screen.getByRole("heading", { name: "Connected characters" })
  ).toBeVisible();
  expect(screen.getByText(loadingRest)).toBeVisible();
  expect(screen.queryByText("Invented Raid")).toBeNull();

  await act(async () => send(answer(settled)));
  expect(
    await screen.findByRole("heading", { name: "Invented Raid" })
  ).toBeVisible();
  expect(screen.queryByText(loadingRest)).toBeNull();
  expect(reads()).toEqual([]);
});

it("reads the dossier itself when the rest is cut off", async () => {
  render(
    <ServerReadDossier
      identity={identity}
      read={Promise.reject(new Error("Connection closed."))}
      top={topOf(settled)}
    />
  );
  expect(
    await screen.findByRole("heading", { name: "Invented Raid" })
  ).toBeVisible();
  expect(reads()).toHaveLength(1);
});

it("reads the dossier itself when the page stops arriving, and not before", async () => {
  vi.useFakeTimers();
  vi.spyOn(document, "readyState", "get").mockReturnValue("loading");
  render(
    <ServerReadDossier
      identity={identity}
      read={unanswered()}
      top={topOf(settled)}
    />
  );
  // A slow connection: a little more of the page every few seconds.
  for (let part = 0; part < 5; part += 1) {
    await act(() => vi.advanceTimersByTimeAsync(2_500));
    document.body.append(document.createElement("div"));
  }
  expect(reads()).toEqual([]);
  await act(() => vi.advanceTimersByTimeAsync(6_000));
  expect(reads()).toHaveLength(1);
  expect(screen.getByRole("heading", { name: "Invented Raid" })).toBeVisible();
});

it("reads once when React starts the page's first render over", async () => {
  // Suspending beside it makes React drop that render and begin again.
  let ready!: () => void;
  const waiting = new Promise<void>((resolve) => (ready = resolve));
  let waited = false;
  void waiting.then(() => (waited = true));
  function Beside() {
    if (!waited) use(waiting);
    return null;
  }
  await act(async () => {
    render(
      <Suspense>
        <ServerReadDossier
          identity={identity}
          read={Promise.reject(new Error("Connection closed."))}
          top={topOf(settled)}
        />
        <Beside />
      </Suspense>
    );
  });
  await act(async () => ready());
  expect(
    await screen.findByRole("heading", { name: "Invented Raid" })
  ).toBeVisible();
  expect(reads()).toHaveLength(1);
});

it("says today's error, beside the top, when that read fails too", async () => {
  fetched.mockRejectedValue(new TypeError("Failed to fetch"));
  render(
    <ServerReadDossier
      identity={identity}
      read={Promise.reject(new Error("Connection closed."))}
      top={topOf(settled)}
    />
  );
  expect(await screen.findByRole("alert")).toHaveTextContent(
    "The dossier could not be loaded. Please check your connection."
  );
  expect(screen.queryByText(loadingRest)).toBeNull();
  expect(
    screen.getByRole("heading", { name: "Connected characters" })
  ).toBeVisible();
});

it("follows a refusal from the server's answer, with no second read", async () => {
  render(
    <ServerReadDossier
      identity={identity}
      read={Promise.resolve({
        status: 429,
        body: JSON.stringify({
          error: { code: "rate_limited", message: "Limited." }
        }),
        retryAfter: "30"
      })}
      top={null}
    />
  );
  expect(await screen.findByRole("alert")).toHaveTextContent(
    "Too many dossier requests. Please try again shortly."
  );
  expect(reads()).toEqual([]);
});

it("keeps a newer dossier when the page's own arrives late", async () => {
  let send!: (read: ServerRead) => void;
  const renamed = {
    ...settled,
    raids: settled.raids.map((raid) => ({ ...raid, raidName: "Newer Raid" }))
  };
  fetched.mockImplementation((path: string) =>
    Promise.resolve(
      path === `${api}/refresh`
        ? Response.json({ mode: "light", lastCollectedAt: null })
        : Response.json(renamed)
    )
  );
  render(
    <ServerReadDossier
      identity={identity}
      read={new Promise((resolve) => (send = resolve))}
      top={topOf(settled)}
    />
  );
  fireEvent.click(screen.getByRole("button", { name: "Refresh" }));
  expect(
    await screen.findByRole("heading", { name: "Newer Raid" })
  ).toBeVisible();
  await act(async () => send(answer(settled)));
  expect(screen.getByRole("heading", { name: "Newer Raid" })).toBeVisible();
  expect(screen.queryByRole("heading", { name: "Invented Raid" })).toBeNull();
});

it("reads afresh when the router brings the same render back", async () => {
  const page = (
    <ServerReadDossier
      identity={identity}
      read={Promise.resolve(answer(settled))}
      top={topOf(settled)}
    />
  );
  const first = render(page);
  await screen.findByRole("heading", { name: "Invented Raid" });
  first.unmount();
  expect(reads()).toEqual([]);

  render(page);
  expect(
    screen.queryByRole("heading", { name: "Connected characters" })
  ).toBeNull();
  await screen.findByRole("heading", { name: "Invented Raid" });
  await waitFor(() => expect(reads()).toHaveLength(1));
});

it("reads for itself when the server's part of the page never arrives", async () => {
  vi.spyOn(console, "error").mockImplementation(() => {});
  function Lost(): never {
    throw new Error("Connection closed.");
  }
  render(
    <ServerReadBoundary identity={identity}>
      <Lost />
    </ServerReadBoundary>
  );
  expect(
    await screen.findByRole("heading", { name: "Invented Raid" })
  ).toBeVisible();
  expect(reads()).toHaveLength(1);
  vi.restoreAllMocks();
});
