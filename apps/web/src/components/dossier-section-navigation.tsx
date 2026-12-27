"use client";

import type { ApplicantDossier } from "@slashwho/contracts";
import { memo, useEffect, useMemo, useRef, useState } from "react";
import type { PointerEvent as ReactPointerEvent, RefObject } from "react";

// The raids are subsections of this heading, so it stays lit while one of
// them is current.
const MYTHIC_EVIDENCE_ID = "historic-mythic-evidence-heading";

/** Space left between the header and a section jumped to, in pixels. */
const SECTION_GAP = 12;

export function dossierRaidTargetId(raidId: string) {
  return `dossier-raid-${raidId}`;
}

/** The visitor's own input, which a jump must never override. */
const VISITOR_INPUTS = [
  "wheel",
  "touchstart",
  "pointerdown",
  "keydown"
] as const;

/** Frames a jump is held for once its target has stopped moving. */
const SETTLED_FRAMES = 3;
const MAX_ALIGN_FRAMES = 30;

/**
 * Scrolls a section to just under the header and holds it there while the
 * raids around it are drawn for the first time (#832). Each replaces its
 * estimated height as it is, which can move the section after the jump.
 * Returns a function that lets go; the visitor's own input does too.
 */
function scrollToSection(target: HTMLElement): () => void {
  const align = () => {
    const headerBottom =
      document.querySelector(".site-header")?.getBoundingClientRect().bottom ??
      0;
    const distance =
      target.getBoundingClientRect().top - headerBottom - SECTION_GAP;
    const before = window.scrollY;
    if (Math.abs(distance) < 1) return false;
    window.scrollTo({ top: before + distance, behavior: "instant" });
    // Unmoved at the end of the page, where a short section cannot reach.
    return window.scrollY !== before;
  };

  let frame = 0;
  let frames = 0;
  let settled = 0;
  const stop = () => {
    cancelAnimationFrame(frame);
    for (const input of VISITOR_INPUTS) window.removeEventListener(input, stop);
  };
  const hold = () => {
    settled = align() ? 0 : settled + 1;
    frames += 1;
    if (settled >= SETTLED_FRAMES || frames >= MAX_ALIGN_FRAMES) stop();
    else frame = requestAnimationFrame(hold);
  };

  align();
  for (const input of VISITOR_INPUTS)
    window.addEventListener(input, stop, { passive: true });
  frame = requestAnimationFrame(hold);
  return stop;
}

/**
 * Whether the visitor has yet to use the page, counted from the caller's mount.
 * Call it from the page, which is there before its sections are.
 */
export function usePageUntouched(): RefObject<boolean> {
  const untouched = useRef(true);
  useEffect(() => {
    const stop = () => {
      for (const input of VISITOR_INPUTS)
        window.removeEventListener(input, touch);
    };
    const touch = () => {
      untouched.current = false;
      stop();
    };
    for (const input of VISITOR_INPUTS)
      window.addEventListener(input, touch, { passive: true });
    return stop;
  }, []);
  return untouched;
}

/** Whether this page load is a step back or forward through the history. */
function loadedFromHistory() {
  const [load] = performance.getEntriesByType("navigation");
  return (load as PerformanceNavigationTiming)?.type === "back_forward";
}

type Section = Readonly<{
  id: string;
  label: string;
  shortLabel?: string;
  raidName?: string;
  evidence?: RaidEvidence;
}>;

type Raid = ApplicantDossier["raids"][number];
type RaidEvidenceState =
  "kill-log" | "verified-kill" | "wipe-log" | "no-logs" | "incomplete";
type RaidEvidence = Readonly<{
  state: RaidEvidenceState;
  label: string;
}>;

const raidEvidenceLabels: Record<RaidEvidenceState, string> = {
  "kill-log": "Boss kill logged",
  "verified-kill": "Boss kill verified",
  "wipe-log": "Wipes logged",
  "no-logs": "No logs",
  incomplete: "Incomplete"
};

function raidEvidence(raid: Raid): RaidEvidence {
  let hasVerifiedKill = false;
  let hasWipe = false;

  for (const boss of raid.bosses) {
    if (boss.state === "kill") {
      if (boss.firstKills.some((kill) => kill.reportUrl !== null)) {
        return { state: "kill-log", label: raidEvidenceLabels["kill-log"] };
      }
      hasVerifiedKill = true;
    } else if (boss.state === "wipe") {
      hasWipe = true;
    }
  }

  const state: RaidEvidenceState = hasVerifiedKill
    ? "verified-kill"
    : hasWipe
      ? "wipe-log"
      : raid.bosses.some((boss) => boss.state === "no_logs")
        ? "no-logs"
        : "incomplete";
  return { state, label: raidEvidenceLabels[state] };
}

export const DossierSectionNavigation = memo(function DossierSectionNavigation({
  raids,
  hasGuildHistory = false,
  hasLimitations,
  landOnFragment
}: Readonly<{
  raids: ApplicantDossier["raids"];
  /** Absent on payloads written before the guild history existed. */
  hasGuildHistory?: boolean;
  hasLimitations: boolean;
  /**
   * Set where the sections arrive after the page, too late for the browser to
   * find the one the address names: jump there if this still holds. Left out
   * until every section has arrived.
   */
  landOnFragment?: RefObject<boolean> | undefined;
}>) {
  const sections = useMemo<Section[]>(
    () => [
      {
        id: "dossier-characters-heading",
        label: "Connected characters",
        shortLabel: "Characters"
      },
      {
        id: "historic-cutting-edge-heading",
        label: "Historic Cutting Edge",
        shortLabel: "Cutting Edge"
      },
      ...(hasGuildHistory
        ? [
            {
              id: "guild-history-heading",
              label: "Guild history",
              shortLabel: "Guilds"
            }
          ]
        : []),
      {
        id: MYTHIC_EVIDENCE_ID,
        label: "Historic Mythic boss evidence",
        shortLabel: "Mythic evidence"
      },
      ...raids.map((raid) => ({
        id: dossierRaidTargetId(raid.raidId),
        label: `Raid: ${raid.raidName}`,
        raidName: raid.raidName,
        evidence: raidEvidence(raid)
      })),
      ...(hasLimitations
        ? [
            {
              id: "limitations-heading",
              label: "Data limitations",
              shortLabel: "Limitations"
            }
          ]
        : [])
    ],
    [raids, hasGuildHistory, hasLimitations]
  );
  const [activeId, setActiveId] = useState(sections[0]?.id);
  const raidIsCurrent = sections.some(
    (section) => section.evidence && section.id === activeId
  );
  const sectionIds = sections.map((section) => section.id).join("|");
  const dragCleanupRef = useRef<(() => void) | null>(null);
  const releaseScrollRef = useRef<(() => void) | null>(null);
  const suppressClickRef = useRef(false);

  const navigateTo = (id: string, updateHistory = true) => {
    const target = document.getElementById(id);
    if (!target) return;
    if (updateHistory) window.history.pushState(null, "", `#${id}`);
    releaseScrollRef.current?.();
    releaseScrollRef.current = scrollToSection(target);
    setActiveId(id);
  };

  const backToTop = () => {
    releaseScrollRef.current?.();
    const { pathname, search } = window.location;
    window.history.pushState(null, "", `${pathname}${search}`);
    window.scrollTo({ top: 0, behavior: "instant" });
    setActiveId(sections[0]?.id);
  };

  useEffect(
    () => () => {
      dragCleanupRef.current?.();
      releaseScrollRef.current?.();
    },
    []
  );

  useEffect(() => {
    const root = document.documentElement;
    root.dataset.dossierScrollbar = "";
    // The scrollbar hides only where globals.css has room for the timeline.
    // Elsewhere the marks change nothing, and WebKit still pays for them.
    const wide =
      typeof window.matchMedia === "function"
        ? window.matchMedia("(min-width: 75rem)")
        : null;
    let scrollTimer: ReturnType<typeof setTimeout> | undefined;
    const onScroll = () => {
      if (!wide?.matches) return;
      root.dataset.dossierScrolling = "";
      clearTimeout(scrollTimer);
      scrollTimer = setTimeout(
        () => delete root.dataset.dossierScrolling,
        1000
      );
    };
    const onPointerMove = (event: PointerEvent) => {
      if (event.pointerType !== "mouse") return;
      if (wide?.matches && event.clientX >= window.innerWidth - 28)
        root.dataset.dossierScrollbarHover = "";
      else delete root.dataset.dossierScrollbarHover;
    };
    const onBlur = () => delete root.dataset.dossierScrollbarHover;

    window.addEventListener("scroll", onScroll, { passive: true });
    window.addEventListener("pointermove", onPointerMove, { passive: true });
    window.addEventListener("blur", onBlur);
    return () => {
      clearTimeout(scrollTimer);
      window.removeEventListener("scroll", onScroll);
      window.removeEventListener("pointermove", onPointerMove);
      window.removeEventListener("blur", onBlur);
      delete root.dataset.dossierScrollbar;
      delete root.dataset.dossierScrolling;
      delete root.dataset.dossierScrollbarHover;
    };
  }, []);

  const startDrag = (event: ReactPointerEvent<HTMLElement>) => {
    if (
      event.pointerType !== "mouse" ||
      event.button !== 0 ||
      event.metaKey ||
      event.ctrlKey ||
      event.shiftKey ||
      event.altKey ||
      getComputedStyle(event.currentTarget).position !== "fixed"
    )
      return;
    const target = event.target;
    if (!(target instanceof Element)) return;
    const navigation = event.currentTarget;
    const link = target.closest("a[href^='#']");
    if (!link || !navigation.contains(link)) return;

    dragCleanupRef.current?.();
    suppressClickRef.current = false;
    const pointerId = event.pointerId;
    const startY = event.clientY;
    let dragged = false;
    let lastId: string | undefined;

    const scrubTo = (clientY: number) => {
      const links =
        navigation.querySelectorAll<HTMLAnchorElement>("a[href^='#']");
      let nearest: HTMLAnchorElement | undefined;
      let distance = Number.POSITIVE_INFINITY;
      for (const candidate of links) {
        const box = candidate.getBoundingClientRect();
        const nextDistance = Math.abs(clientY - box.top - box.height / 2);
        if (nextDistance < distance) {
          nearest = candidate;
          distance = nextDistance;
        }
      }
      const id = nearest?.getAttribute("href")?.slice(1);
      if (!id || id === lastId) return;
      lastId = id;
      navigateTo(id, false);
    };

    const cleanup = () => {
      window.removeEventListener("pointermove", onMove);
      window.removeEventListener("pointerup", onUp);
      window.removeEventListener("pointercancel", onCancel);
      window.removeEventListener("blur", onCancel);
      delete navigation.dataset.dragging;
      dragCleanupRef.current = null;
    };
    const onMove = (move: PointerEvent) => {
      if (move.pointerId !== pointerId) return;
      if (!(move.buttons & 1)) {
        onCancel();
        return;
      }
      if (!dragged && Math.abs(move.clientY - startY) < 4) return;
      dragged = true;
      navigation.dataset.dragging = "true";
      move.preventDefault();
      scrubTo(move.clientY);
    };
    const onUp = (up: PointerEvent) => {
      if (up.pointerId !== pointerId) return;
      if (dragged) {
        scrubTo(up.clientY);
        if (lastId) window.history.replaceState(null, "", `#${lastId}`);
        suppressClickRef.current = true;
      }
      cleanup();
    };
    const onCancel = () => cleanup();

    dragCleanupRef.current = cleanup;
    window.addEventListener("pointermove", onMove, { passive: false });
    window.addEventListener("pointerup", onUp);
    window.addEventListener("pointercancel", onCancel);
    window.addEventListener("blur", onCancel);
  };

  useEffect(() => {
    const ids = sectionIds.split("|");
    const updateActive = () => {
      const offset =
        document.querySelector(".site-header")?.getBoundingClientRect()
          .bottom ?? 64;
      let current = ids[0];
      for (const id of ids) {
        const target = document.getElementById(id);
        if (target && target.getBoundingClientRect().top <= offset + 24)
          current = id;
      }
      setActiveId(current);
    };

    window.addEventListener("scroll", updateActive, { passive: true });
    window.addEventListener("resize", updateActive);
    const dossier = document.querySelector(".dossier-layout");
    let observer: ResizeObserver | undefined;
    if (dossier && typeof ResizeObserver === "function") {
      // Reports once by itself after the next layout, when reading positions
      // is free. Reading them here would force that layout early (#834).
      observer = new ResizeObserver(updateActive);
      observer.observe(dossier);
    } else updateActive();
    return () => {
      window.removeEventListener("scroll", updateActive);
      window.removeEventListener("resize", updateActive);
      observer?.disconnect();
    };
  }, [sectionIds]);

  // Once, when the sections are all there, so a later refresh never moves the
  // page. A page already scrolled was put there by the visitor or by the
  // browser, and one loaded from the history may be about to be: the browser
  // can still be restoring it.
  useEffect(() => {
    if (!landOnFragment?.current) return;
    const id = window.location.hash.slice(1);
    if (!sections.some((section) => section.id === id)) return;
    // Last, because reading the scroll position can force a layout.
    if (!loadedFromHistory() && window.scrollY === 0) navigateTo(id, false);
  }, [landOnFragment]);

  return (
    <nav
      aria-label="Dossier sections"
      className="dossier-section-navigation"
      onPointerDown={startDrag}
    >
      <p className="dossier-section-navigation-title">On this page</p>
      <button
        type="button"
        className="dossier-section-navigation-top"
        aria-label="Back to top"
        title="Back to top"
        onClick={backToTop}
      >
        <svg
          viewBox="0 0 24 24"
          aria-hidden="true"
          fill="none"
          stroke="currentColor"
          strokeWidth="2.25"
          strokeLinecap="round"
          strokeLinejoin="round"
        >
          <path d="m6 15 6-6 6 6" />
        </svg>
      </button>
      <ol>
        {sections.map((section) => (
          <li key={section.id}>
            <a
              aria-current={activeId === section.id ? "location" : undefined}
              className={
                section.evidence ? "dossier-section-navigation-raid" : undefined
              }
              aria-label={section.label}
              aria-description={section.evidence?.label}
              data-current-raid={
                section.id === MYTHIC_EVIDENCE_ID && raidIsCurrent
                  ? "true"
                  : undefined
              }
              data-evidence={section.evidence?.state}
              draggable={false}
              href={`#${section.id}`}
              onClick={(event) => {
                if (
                  suppressClickRef.current &&
                  event.detail > 0 &&
                  event.button === 0 &&
                  !event.metaKey &&
                  !event.ctrlKey &&
                  !event.shiftKey &&
                  !event.altKey
                ) {
                  suppressClickRef.current = false;
                  event.preventDefault();
                  return;
                }
                if (
                  event.button !== 0 ||
                  event.metaKey ||
                  event.ctrlKey ||
                  event.shiftKey ||
                  event.altKey
                )
                  return;
                event.preventDefault();
                navigateTo(section.id);
              }}
            >
              <span
                className="dossier-section-navigation-label"
                data-raid-name={section.raidName}
                data-evidence-label={section.evidence?.label}
                data-short-label={section.shortLabel}
              >
                {section.label}
              </span>
            </a>
          </li>
        ))}
      </ol>
    </nav>
  );
});
