// @vitest-environment jsdom

import "@testing-library/jest-dom/vitest";
import { act, cleanup, render, screen } from "@testing-library/react";
import type { DossierLimitation } from "@slashwho/contracts";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

import { DossierWaitCountdowns } from "./dossier-wait-countdowns";

const shortfall = (
  code: DossierLimitation["code"],
  time: string,
  extra: Partial<DossierLimitation> = {}
): DossierLimitation => ({
  source: "warcraft_logs",
  character: null,
  code,
  message: "Invented.",
  affects: "kill_history",
  recovery: "automatic",
  observedAt: "2026-09-15T11:00:00.000Z",
  retryAt: `2026-09-15T${time}.000Z`,
  ...extra
});
const lines = () =>
  [...document.querySelectorAll(".dossier-wait-countdown")].map(
    (line) => line.textContent
  );
const tick = (seconds: number) =>
  act(() => {
    vi.advanceTimersByTime(seconds * 1_000);
  });

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(new Date("2026-09-15T12:00:00.000Z"));
});

afterEach(() => {
  cleanup();
  vi.useRealTimers();
});

it("shows and updates the provider reset countdown", () => {
  render(
    <DossierWaitCountdowns
      limitations={[
        shortfall("rate_limited", "12:02:05", { source: "raiderio" })
      ]}
    />
  );

  expect(screen.getByText("Raider.IO limit resets in 2m 5s")).toBeVisible();

  act(() => {
    vi.advanceTimersByTime(65_000);
  });

  expect(screen.getByText("Raider.IO limit resets in 1m")).toBeVisible();
});

it("announces the countdown when it starts and when it finishes, not every tick", () => {
  render(
    <DossierWaitCountdowns
      limitations={[
        shortfall("rate_limited", "12:02:05", { source: "warcraft_logs" })
      ]}
    />
  );

  const status = screen.getByRole("status");
  expect(status).toHaveTextContent(
    "Warcraft Logs limit reached. It resets in 2m 5s."
  );
  // The ticking text sits outside the live region.
  expect(status).not.toContainElement(
    screen.getByText("Warcraft Logs limit resets in 2m 5s")
  );
  const changes = vi.fn();
  const observer = new MutationObserver(changes);
  observer.observe(status, {
    childList: true,
    characterData: true,
    subtree: true
  });

  try {
    act(() => {
      vi.advanceTimersByTime(65_000);
    });
    expect(changes).not.toHaveBeenCalled();
    expect(status).toHaveTextContent(
      "Warcraft Logs limit reached. It resets in 2m 5s."
    );

    act(() => {
      vi.advanceTimersByTime(60_000);
    });
    expect(screen.getByRole("status")).toBe(status);
    expect(status).toHaveTextContent("Warcraft Logs limit has reset.");
    expect(screen.queryByText(/limit resets in/)).not.toBeInTheDocument();
  } finally {
    observer.disconnect();
  }
});

it("says nothing for a limit that had already reset", () => {
  render(
    <DossierWaitCountdowns
      limitations={[
        shortfall("rate_limited", "11:59:00", { source: "blizzard" })
      ]}
    />
  );

  expect(screen.queryByRole("status")).not.toBeInTheDocument();
  expect(screen.queryByText(/Blizzard/)).not.toBeInTheDocument();
});

it("announces a limit hit again with its new reset time", () => {
  const { rerender } = render(
    <DossierWaitCountdowns
      limitations={[
        shortfall("rate_limited", "12:00:30", { source: "raiderio" })
      ]}
    />
  );
  act(() => {
    vi.advanceTimersByTime(30_000);
  });
  expect(screen.getByRole("status")).toHaveTextContent(
    "Raider.IO limit has reset."
  );

  rerender(
    <DossierWaitCountdowns
      limitations={[
        shortfall("rate_limited", "12:05:30", { source: "raiderio" })
      ]}
    />
  );

  expect(screen.getByRole("status")).toHaveTextContent(
    "Raider.IO limit reached. It resets in 5m."
  );
  expect(screen.getByText("Raider.IO limit resets in 5m")).toBeVisible();
});

it("gives several capped characters one line, at the earliest time ahead", () => {
  render(
    <DossierWaitCountdowns
      limitations={[
        shortfall("request_cap", "12:03:00"),
        shortfall("request_cap", "11:59:00"),
        shortfall("request_cap", "12:01:00"),
        shortfall("request_cap", "12:02:00")
      ]}
    />
  );
  const status = screen.getByRole("status");
  const started = "More Warcraft Logs history will be collected in 1m.";
  expect(lines()).toEqual(["More Warcraft Logs history due in 1m"]);
  expect(status).toHaveTextContent(started);

  // The first character's time passes, and the next one's takes over quietly.
  tick(60);
  expect(lines()).toEqual(["More Warcraft Logs history due in 1m"]);
  tick(90);
  expect(lines()).toEqual(["More Warcraft Logs history due in 30s"]);
  expect(status).toHaveTextContent(started);

  tick(30);
  expect(lines()).toEqual([]);
  expect(status).toHaveTextContent(
    "More Warcraft Logs history can now be collected."
  );
  expect(document.body).not.toHaveTextContent(/limit/i);
});

it("counts a limit down to its latest reset, past ones aside", () => {
  render(
    <DossierWaitCountdowns
      limitations={[
        shortfall("rate_limited", "11:58:00"),
        shortfall("rate_limited", "12:05:00"),
        shortfall("parse_rate_limited", "12:09:00"),
        shortfall("rate_limited", "12:02:00")
      ]}
    />
  );
  expect(lines()).toEqual(["Warcraft Logs limit resets in 9m"]);
});

it("says each provider and kind of wait apart", () => {
  render(
    <DossierWaitCountdowns
      limitations={[
        shortfall("rate_limited", "12:10:00"),
        shortfall("request_cap", "12:20:00"),
        shortfall("request_cap", "12:21:00"),
        shortfall("parse_request_cap", "12:20:00"),
        shortfall("collection_failed", "12:15:00"),
        shortfall("unavailable", "12:14:00"),
        shortfall("parse_unavailable", "12:16:00"),
        shortfall("parse_identity_unmatched", "12:17:00"),
        shortfall("rate_limited", "12:01:00", { source: "raiderio" }),
        shortfall("unavailable", "12:02:00", { source: "raiderio" }),
        shortfall("unavailable", "12:03:00", { source: "blizzard" })
      ]}
    />
  );
  expect(lines()).toEqual([
    "Warcraft Logs limit resets in 10m",
    "More Warcraft Logs history due in 20m",
    "More Warcraft Logs parses due in 20m",
    "Next Warcraft Logs check in 14m",
    "Raider.IO limit resets in 1m",
    "Raider.IO can be checked again in 2m",
    "Blizzard can be checked again in 3m"
  ]);
});

it("fits the finish to a wait after a failure", () => {
  render(
    <DossierWaitCountdowns
      limitations={[shortfall("collection_failed", "12:00:05")]}
    />
  );
  tick(5);
  expect(screen.getByRole("status")).toHaveTextContent(
    "Warcraft Logs is ready to be checked again."
  );
});

it("promises nothing for a shortfall that waiting cannot clear", () => {
  // The time is the run's, set by another shortfall it met.
  render(
    <DossierWaitCountdowns
      limitations={[
        shortfall("history_limit", "12:05:00", { recovery: "none" })
      ]}
    />
  );
  expect(document.body).toHaveTextContent("");
  expect(screen.queryByRole("status")).not.toBeInTheDocument();
});

it("announces by the browser's clock, not the server's", () => {
  render(
    <DossierWaitCountdowns
      limitations={[shortfall("request_cap", "12:05:00")]}
      renderedAt={Date.parse("2026-09-15T11:58:00.000Z")}
    />
  );
  expect(screen.getByRole("status")).toHaveTextContent(
    "More Warcraft Logs history will be collected in 5m."
  );
});
