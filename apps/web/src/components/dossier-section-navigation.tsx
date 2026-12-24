"use client";

import type { ApplicantDossier } from "@slashwho/contracts";
import { memo, useEffect, useMemo, useRef, useState } from "react";
import type { PointerEvent as ReactPointerEvent } from "react";

// The raids are subsections of this heading, so it stays lit while one of
// them is current.
const MYTHIC_EVIDENCE_ID = "historic-mythic-evidence-heading";

export function dossierRaidTargetId(raidId: string) {
  return `dossier-raid-${raidId}`;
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
      const kills = [boss.firstKill, ...(boss.firstKills ?? [])];
      if (
        kills.some(
          (kill) =>
            kill.reportUrl !== null ||
            (kill.reportUrls?.length ?? 0) > 0 ||
            (kill.reports?.length ?? 0) > 0
        )
      ) {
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
  hasLimitations
}: Readonly<{
  raids: ApplicantDossier["raids"];
  /** Absent on payloads written before the guild history existed. */
  hasGuildHistory?: boolean;
  hasLimitations: boolean;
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
  const suppressClickRef = useRef(false);

  const navigateTo = (id: string, updateHistory = true) => {
    const target = document.getElementById(id);
    if (!target) return;
    const headerBottom =
      document.querySelector(".site-header")?.getBoundingClientRect().bottom ??
      0;
    if (updateHistory) window.history.pushState(null, "", `#${id}`);
    window.scrollTo({
      top:
        window.scrollY + target.getBoundingClientRect().top - headerBottom - 12,
      behavior: "instant"
    });
    setActiveId(id);
  };

  const backToTop = () => {
    const { pathname, search } = window.location;
    window.history.pushState(null, "", `${pathname}${search}`);
    window.scrollTo({ top: 0, behavior: "instant" });
    setActiveId(sections[0]?.id);
  };

  useEffect(() => () => dragCleanupRef.current?.(), []);

  useEffect(() => {
    const root = document.documentElement;
    root.dataset.dossierScrollbar = "";
    let scrollTimer: ReturnType<typeof setTimeout> | undefined;
    const onScroll = () => {
      root.dataset.dossierScrolling = "";
      clearTimeout(scrollTimer);
      scrollTimer = setTimeout(
        () => delete root.dataset.dossierScrolling,
        1000
      );
    };
    const onPointerMove = (event: PointerEvent) => {
      if (event.pointerType !== "mouse") return;
      if (event.clientX >= window.innerWidth - 28)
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

    updateActive();
    window.addEventListener("scroll", updateActive, { passive: true });
    window.addEventListener("resize", updateActive);
    const observer =
      typeof ResizeObserver === "function"
        ? new ResizeObserver(updateActive)
        : null;
    const dossier = document.querySelector(".dossier-layout");
    if (dossier) observer?.observe(dossier);
    return () => {
      window.removeEventListener("scroll", updateActive);
      window.removeEventListener("resize", updateActive);
      observer?.disconnect();
    };
  }, [sectionIds]);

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
