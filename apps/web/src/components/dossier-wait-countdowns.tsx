"use client";

import type { DossierLimitation } from "@slashwho/contracts";
import { useEffect, useState } from "react";

type Wait = "limit" | "history" | "parses" | "retry";

/**
 * What waiting out a Warcraft Logs shortfall brings, where it is not simply
 * another try. Only `limit` may say the provider's limit was reached: a cap is
 * our own, ending one run so the next can carry on, and a low points budget
 * holds a run back before the limit is.
 */
const WARCRAFT_LOGS_WAITS: Partial<Record<DossierLimitation["code"], Wait>> = {
  parse_rate_limited: "limit",
  request_cap: "history",
  points_budget_low: "history",
  parse_request_cap: "parses"
};

const PROVIDERS: Record<DossierLimitation["source"], string> = {
  warcraft_logs: "Warcraft Logs",
  raiderio: "Raider.IO",
  blizzard: "Blizzard"
};

function waitOf({ code, source }: DossierLimitation): Wait {
  if (code === "rate_limited") return "limit";
  return (
    (source === "warcraft_logs" ? WARCRAFT_LOGS_WAITS[code] : null) ?? "retry"
  );
}

function formatRemaining(milliseconds: number): string {
  const seconds = Math.max(0, Math.ceil(milliseconds / 1_000));
  const minutes = Math.floor(seconds / 60);
  const remainder = seconds % 60;

  if (minutes > 0 && remainder > 0) return `${minutes}m ${remainder}s`;
  if (minutes > 0) return `${minutes}m`;
  return `${remainder}s`;
}

/** The time a wait counts down to at `now`, or null once all have passed. */
function targetAt(
  wait: Wait,
  times: readonly number[],
  now: number
): number | null {
  const ahead = times.filter((time) => time > now);
  if (ahead.length === 0) return null;
  // A limit must not be said to reset too early, so its latest time counts.
  // The other waits say when something next happens, which is the earliest.
  return wait === "limit" ? Math.max(...ahead) : Math.min(...ahead);
}

/**
 * A wait's visible words, then what announces its start and its end. The
 * visible ones stay short enough for one line on a phone: a line that wraps at
 * "21m 59s" but not at "22m" would move the page every minute.
 */
function wordsFor(
  source: DossierLimitation["source"],
  wait: Wait
): Readonly<{ shown: string; started: string; finished: string }> {
  const provider = PROVIDERS[source];
  if (wait === "limit")
    return {
      shown: `${provider} limit resets`,
      started: `${provider} limit reached. It resets`,
      finished: `${provider} limit has reset.`
    };
  if (wait === "retry") {
    // Only Warcraft Logs retries are scheduled. The others are read again with
    // the dossier, so their wait ends in leave to try, not a promise.
    const scheduled = source === "warcraft_logs";
    const again = `${provider} ${scheduled ? "will" : "can"} be checked again`;
    return {
      shown: scheduled ? `Next ${provider} check` : again,
      started: again,
      finished: `${provider} is ready to be checked again.`
    };
  }
  const more = `More ${provider} ${wait}`;
  return {
    shown: `${more} due`,
    started: `${more} will be collected`,
    finished: `${more} can now be collected.`
  };
}

/** One line per provider and kind of wait, however many characters share it. */
export function DossierWaitCountdowns({
  limitations,
  renderedAt
}: Readonly<{
  limitations: readonly DossierLimitation[];
  /** The clock the server rendered this by, for the first render only. */
  renderedAt?: number | undefined;
}>) {
  const waits = new Map<
    string,
    { source: DossierLimitation["source"]; wait: Wait; times: number[] }
  >();
  for (const limitation of limitations) {
    const { recovery, retryAt, source } = limitation;
    // A run has one retry time for all it fell short on, so a shortfall that
    // waiting cannot clear may carry the time of one that it can.
    if (!retryAt || recovery === "none") continue;
    const wait = waitOf(limitation);
    const key = `${source}-${wait}`;
    const group = waits.get(key) ?? { source, wait, times: [] };
    group.times.push(Date.parse(retryAt));
    waits.set(key, group);
  }
  return [...waits].map(([key, group]) => (
    <WaitCountdown key={key} renderedAt={renderedAt} {...group} />
  ));
}

function WaitCountdown({
  renderedAt,
  source,
  times,
  wait
}: Readonly<{
  renderedAt: number | undefined;
  source: DossierLimitation["source"];
  times: readonly number[];
  wait: Wait;
}>) {
  const [now, setNow] = useState(() => renderedAt ?? Date.now());
  const target = targetAt(wait, times, now);
  const running = target !== null;
  // Moves when the dossier brings a later time, not as earlier ones pass.
  const last = Math.max(...times);
  // A wait that was already over when the page loaded says nothing at all;
  // one seen running is announced when it finishes.
  const [seenRunning, setSeenRunning] = useState(running);
  if (running && !seenRunning) setSeenRunning(true);

  useEffect(() => {
    const update = () => setNow(Date.now());
    update();
    const interval = window.setInterval(update, 1_000);
    return () => window.clearInterval(interval);
  }, [last]);

  // Empty on mount and filled once the region is in place: a live region reads
  // changes, not what it held when it appeared. The ticking text stays outside
  // it, so a screen reader hears the start and the finish, not every second.
  const [announcement, setAnnouncement] = useState("");
  useEffect(() => {
    if (!seenRunning) return;
    // By the browser's clock: the server's may be some time behind by now.
    const at = Date.now();
    const next = targetAt(wait, times, at);
    const { finished, started } = wordsFor(source, wait);
    setAnnouncement(
      next === null ? finished : `${started} in ${formatRemaining(next - at)}.`
    );
    // Not `times` or `now`, which would announce every tick.
  }, [last, running, seenRunning, source, wait]);

  if (!seenRunning) return null;

  return (
    <>
      {running ? (
        <p className="dossier-wait-countdown">
          {wordsFor(source, wait).shown} in {formatRemaining(target - now)}
        </p>
      ) : null}
      <p className="visually-hidden" role="status">
        {announcement}
      </p>
    </>
  );
}
