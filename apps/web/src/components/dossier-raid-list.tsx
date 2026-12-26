import type {
  ApplicantDossier,
  DossierBossEvidence,
  DossierTierSearchResponse,
  DossierWipe
} from "@slashwho/contracts";
import {
  memo,
  useCallback,
  useEffect,
  useId,
  useRef,
  useState,
  useSyncExternalStore,
  type CSSProperties,
  type ReactNode
} from "react";
import { createPortal } from "react-dom";

import type {
  BossEvidenceState,
  BossEvidenceStore
} from "../lib/boss-evidence-store";
import {
  filterBoss,
  filterKills,
  filterWipes,
  visibleEvidenceKey,
  type EvidenceFilter,
  type VisibleBoss
} from "../lib/character-visibility";
import { formatUtcDate } from "../lib/date-format";
import type { RaidLinkContext } from "../lib/dossier-path";
import { killsInOrder } from "../lib/dossier-kills";
import { reportKey, sortWipes } from "../lib/dossier-wipes";
import type {
  CollectingCharacters,
  TierSearchHold,
  TierSearchLimit
} from "../lib/tier-search-hold";
import { BossArtwork } from "./boss-artwork";
import { DossierCharacterNames } from "./dossier-character-name";
import { DossierKillRoster } from "./dossier-kill-roster";
import { DossierParseList } from "./dossier-parse-list";
import {
  DossierTierSearchControl,
  formatNextTime
} from "./dossier-tier-search-control";
import { UpstreamIcon, UpstreamIconLink } from "./upstream-icon-link";
import { GuildProfileLinks } from "./profile-links";
import { dossierRaidTargetId } from "./dossier-section-navigation";

type Raid = ApplicantDossier["raids"][number];
type Boss = Raid["bosses"][number];
type KillBoss = Extract<Boss, { state: "kill" }>;
type Kill = KillBoss["firstKills"][number];
type KillDetail = DossierBossEvidence["kills"][number];
type WipeCharacter = DossierWipe["characters"][number];
type DossierReport = KillDetail["reports"][number];
type WipeGroup = Readonly<{
  attemptedAt: string;
  reportUrls: readonly string[];
  reports: readonly DossierReport[];
  characters: readonly WipeCharacter[];
}>;

type DossierRaidListProps = Readonly<{
  raids: ApplicantDossier["raids"];
  /** Reads each evidence panel's contents when it opens (#827). */
  evidence: BossEvidenceStore;
  limitations?: ApplicantDossier["limitations"];
  loading?: boolean;
  /**
   * Queues a search of one tier's guild logs for the submitted character
   * (#435). Absent where the dossier is read-only, and then no tier offers it.
   */
  onSearchTier?: (raidId: string) => Promise<DossierTierSearchResponse | null>;
  /** What each tier's search control needs from the rest of the page (#853). */
  tierSearchContext?: Readonly<{
    collecting: CollectingCharacters;
    holdFor: (raidId: string) => TierSearchHold | null;
    limit: TierSearchLimit | null;
  }>;
  /** The viewer's character filter; absent or `null` shows everything. */
  filter?: EvidenceFilter | null;
  /** Clears the viewer's character filter. */
  onShowAllCharacters?: () => void;
}>;

function ReportLinks({
  reportUrl,
  detail,
  failed
}: {
  reportUrl: string | null;
  detail: KillDetail | undefined;
  failed: boolean;
}) {
  // The reports of a menu that is open. A newer dossier takes a panel's
  // evidence away until it has been read again, which must not take a menu
  // out of the visitor's hands (#1058). Anything not in use shows as loading.
  const [inUse, setInUse] = useState<readonly DossierReport[] | null>(null);
  const reports = detail?.reports ?? (failed ? null : inUse);
  if (!reports)
    return (
      <UnreadReports
        evidenceState="kill"
        failed={failed}
        reportUrl={reportUrl}
      />
    );
  // Display text for an empty list: a kill with no public report, such as one
  // known only from Raider.IO's logged encounter (#732). Never a count of 0.
  if (reports.length === 0) return <>{NO_PUBLIC_LOGS}</>;
  return (
    <ReportControl evidenceState="kill" onUse={setInUse} reports={reports} />
  );
}

/**
 * The one report the closed card already knows of, while the rest are read or
 * after they could not be. It never says there are no logs: nobody has looked.
 */
function UnreadReports({
  evidenceState,
  reportUrl,
  failed
}: {
  evidenceState: "kill" | "wipe";
  reportUrl: string | null;
  failed: boolean;
}) {
  if (!failed) return <>{LOADING_REPORTS}</>;
  if (reportUrl === null) return <>Reports not loaded</>;
  return (
    <>
      <UpstreamIconLink
        evidenceState={evidenceState}
        href={reportUrl}
        label={`View Warcraft Logs ${evidenceState === "wipe" ? "wipe " : ""}report`}
        source="warcraft_logs"
      />{" "}
      There may be other reports.
    </>
  );
}

type ReportControlProps = Readonly<{
  evidenceState: "kill" | "wipe";
  reports: readonly DossierReport[];
  /** Told the reports of a menu while it is open, and `null` once it is not. */
  onUse?: ((reports: readonly DossierReport[] | null) => void) | undefined;
}>;

function ReportControl({ evidenceState, reports, onUse }: ReportControlProps) {
  if (reports.length === 1) {
    return (
      <UpstreamIconLink
        evidenceState={evidenceState}
        href={reports[0]!.reportUrl}
        label={`View Warcraft Logs ${evidenceState === "wipe" ? "wipe " : ""}report`}
        source="warcraft_logs"
      />
    );
  }
  return (
    <ReportMenu evidenceState={evidenceState} onUse={onUse} reports={reports} />
  );
}

function reportName(report: {
  source: "guild_log" | "personal_log";
  uploader: string | null;
  guild?: { name: string } | null | undefined;
}) {
  return report.source === "guild_log"
    ? (report.guild?.name ?? "Guild log")
    : (report.uploader ?? "Unknown uploader");
}

function reportDetail(report: Parameters<typeof reportName>[0]) {
  return report.source === "guild_log"
    ? `Guild log uploaded by ${report.uploader ?? "Unknown uploader"}`
    : "Personal log";
}

function reportLabel(report: Parameters<typeof reportName>[0]) {
  return report.source === "guild_log"
    ? `${reportName(report)} — ${reportDetail(report)}`
    : `${reportName(report)}, personal log`;
}

function guildReportsFirst(reports: readonly DossierReport[]) {
  return [...reports].sort((a, b) =>
    a.source === b.source ? 0 : a.source === "guild_log" ? -1 : 1
  );
}

/** Closes the report menu that opened last; one is open at a time. */
let closeLastMenu: (() => void) | null = null;

/**
 * Opens on hover, focus or a click. Focus outranks the pointer: a menu stays
 * open while it or its trigger holds focus, wherever the pointer or the page
 * moves (#1058), and hovering another trigger then opens nothing. Clicking or
 * focusing that trigger does, because it moves the focus.
 */
function ReportMenu({ evidenceState, reports, onUse }: ReportControlProps) {
  const [open, setOpen] = useState(false);
  const [menuPosition, setMenuPosition] = useState<{
    left: number;
    top: number;
  } | null>(null);
  const [isBrowser, setIsBrowser] = useState(false);
  const triggerRef = useRef<HTMLButtonElement>(null);
  const menuRef = useRef<HTMLUListElement>(null);
  const closeTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const menuId = useId();
  const tooltipId = useId();
  const count = reports.length;
  const orderedReports = guildReportsFirst(reports);

  useEffect(() => setIsBrowser(true), []);

  const cancelClose = useCallback(() => {
    if (closeTimer.current !== null) clearTimeout(closeTimer.current);
    closeTimer.current = null;
  }, []);
  const closeMenu = useCallback(() => {
    cancelClose();
    if (closeLastMenu === closeMenu) closeLastMenu = null;
    setOpen(false);
  }, [cancelClose]);

  useEffect(() => closeMenu, [closeMenu]);

  useEffect(() => {
    if (!open || !onUse) return;
    onUse(reports);
    return () => onUse(null);
  }, [onUse, open, reports]);

  useEffect(() => {
    if (!open) {
      setMenuPosition(null);
      return;
    }

    const positionMenu = () => {
      const trigger = triggerRef.current;
      if (!trigger) return;

      const bounds = trigger.getBoundingClientRect();
      const gutter = 16;
      const width = Math.min(320, window.innerWidth - gutter * 2);
      const height = Math.min(
        window.innerHeight - gutter * 2,
        Math.max(160, count * 64 + 16)
      );
      const left = Math.max(
        width / 2 + gutter,
        Math.min(
          bounds.left + bounds.width / 2,
          window.innerWidth - width / 2 - gutter
        )
      );
      const below = bounds.bottom + 6;
      const top =
        below + height <= window.innerHeight - gutter ||
        bounds.top < height + gutter
          ? below
          : Math.max(gutter, bounds.top - height - 6);
      setMenuPosition({ left, top });
    };

    positionMenu();
    window.addEventListener("resize", positionMenu);
    window.addEventListener("scroll", positionMenu, true);
    return () => {
      window.removeEventListener("resize", positionMenu);
      window.removeEventListener("scroll", positionMenu, true);
    };
  }, [count, open]);

  const containsMenuFocus = (target: EventTarget | null) =>
    target instanceof Node &&
    (triggerRef.current?.contains(target) || menuRef.current?.contains(target));
  const openMenu = () => {
    cancelClose();
    if (closeLastMenu !== closeMenu) closeLastMenu?.();
    closeLastMenu = closeMenu;
    setOpen(true);
  };
  const scheduleClose = () => {
    cancelClose();
    closeTimer.current = setTimeout(() => {
      if (!containsMenuFocus(document.activeElement)) closeMenu();
    }, 120);
  };

  return (
    <span
      className="dossier-report-menu"
      // Reaches here from the menu as well, though it is drawn elsewhere.
      onKeyDown={(event) => {
        if (event.key !== "Escape") return;
        triggerRef.current?.focus();
        closeMenu();
      }}
    >
      <button
        aria-controls={menuId}
        aria-describedby={tooltipId}
        aria-expanded={open}
        aria-label={`Choose from ${count} ${evidenceState} reports`}
        className={`upstream-icon-link upstream-icon-link--warcraft-logs upstream-icon-link--evidence-${evidenceState} dossier-report-menu-trigger`}
        onBlur={(event) => {
          if (!containsMenuFocus(event.relatedTarget)) scheduleClose();
        }}
        onClick={(event) => {
          // Safari does not focus a button that is clicked.
          event.currentTarget.focus();
          openMenu();
        }}
        onFocus={openMenu}
        onPointerEnter={() => {
          if (
            !document.activeElement?.closest(
              ".dossier-report-menu-list, .dossier-report-menu-trigger[aria-expanded=true]"
            )
          )
            openMenu();
        }}
        onPointerLeave={scheduleClose}
        ref={triggerRef}
        type="button"
      >
        <UpstreamIcon evidenceState={evidenceState} source="warcraft_logs" />
      </button>
      <span
        className="dossier-report-menu-tooltip"
        id={tooltipId}
        role="tooltip"
      >
        {count} reports found
      </span>
      {open && isBrowser && menuPosition
        ? createPortal(
            <ul
              aria-label={`${evidenceState === "kill" ? "Kill" : "Wipe"} reports`}
              className="dossier-report-menu-list"
              id={menuId}
              onBlur={(event) => {
                if (!containsMenuFocus(event.relatedTarget)) scheduleClose();
              }}
              onFocus={cancelClose}
              onPointerEnter={cancelClose}
              onPointerLeave={scheduleClose}
              ref={menuRef}
              style={menuPosition}
            >
              {orderedReports.map((report) => (
                <li key={report.reportUrl}>
                  <a
                    aria-label={reportLabel(report)}
                    href={report.reportUrl}
                    rel="noopener noreferrer"
                    target="_blank"
                  >
                    <span>{reportName(report)}</span>
                    <small>{reportDetail(report)}</small>
                  </a>
                </li>
              ))}
            </ul>,
            document.body
          )
        : null}
    </span>
  );
}

function displayGuild(guild: Kill["guild"]) {
  return guild ? `${guild.name} · ${guild.realm}` : "—";
}

function StatusIcon({ state }: { state: "kill" | "wipe" | "no_logs" }) {
  const label =
    state === "kill"
      ? "Verified Mythic kill"
      : state === "wipe"
        ? "Mythic wipe found"
        : "No qualifying public logs found";
  return (
    <svg
      aria-label={label}
      className={`dossier-evidence-icon dossier-evidence-icon--${state}`}
      role="img"
      viewBox="0 0 20 20"
      fill="none"
      stroke="currentColor"
      strokeWidth="2"
    >
      <title>{label}</title>
      {state === "kill" ? (
        <>
          <circle cx="10" cy="10" r="8" />
          <path d="m6 10 3 3 5-6" />
        </>
      ) : state === "wipe" ? (
        <>
          <circle cx="10" cy="10" r="8" />
          <path d="M7 5v10M7 6h6l-1.5 2L13 10H7" />
        </>
      ) : (
        <>
          <circle cx="9" cy="9" r="5" />
          <path d="m13 13 4 4M4 16 16 4" />
        </>
      )}
    </svg>
  );
}

function WipeEvidenceList({
  wipes,
  linkContext
}: {
  wipes: readonly DossierWipe[];
  linkContext: RaidLinkContext;
}) {
  return (
    <>
      {groupWipes(wipes).map((wipe) => (
        <div
          className="dossier-evidence-row"
          key={wipe.attemptedAt.slice(0, 10)}
        >
          <StatusIcon state="wipe" />
          <dl className="dossier-evidence">
            <div>
              <dt>Wipe</dt>
              <dd>
                <time dateTime={wipe.attemptedAt}>
                  {formatUtcDate(wipe.attemptedAt)}
                </time>
              </dd>
            </div>
            <div>
              <dt>Report</dt>
              <dd>
                <ul className="dossier-report-links">
                  <li>
                    <ReportControl
                      evidenceState="wipe"
                      reports={wipe.reports}
                    />
                  </li>
                </ul>
              </dd>
            </div>
            <div>
              <dt>Characters present</dt>
              <dd>
                <DossierCharacterNames
                  characters={wipe.characters}
                  linkContext={linkContext}
                />
              </dd>
            </div>
          </dl>
        </div>
      ))}
    </>
  );
}

function killReportKeys({ detail }: DetailedKill): Set<string> {
  return new Set(
    (detail?.reports ?? []).map((report) => reportKey(report.reportUrl))
  );
}

function groupWipes(wipes: readonly DossierWipe[]): WipeGroup[] {
  const groups = new Map<
    string,
    {
      attemptedAt: string;
      reportUrls: string[];
      reports: DossierReport[];
      characters: WipeCharacter[];
      characterKeys: Set<string>;
    }
  >();
  const reportKeys = new Set<string>();

  for (const wipe of sortWipes(wipes)) {
    const date = wipe.attemptedAt.slice(0, 10);
    const group = groups.get(date) ?? {
      attemptedAt: wipe.attemptedAt,
      reportUrls: [],
      reports: [],
      characters: [],
      characterKeys: new Set<string>()
    };
    const wipeReport = reportKey(wipe.reportUrl);
    if (!reportKeys.has(wipeReport)) {
      reportKeys.add(wipeReport);
      group.reportUrls.push(wipe.reportUrl);
      group.reports.push({
        reportUrl: wipe.reportUrl,
        source: wipe.source ?? "personal_log",
        uploader: wipe.uploader ?? null,
        guild: wipe.guild ?? null
      });
    }
    for (const character of wipe.characters) {
      const characterKey = `${character.region}/${character.realm}/${character.name}`;
      if (!group.characterKeys.has(characterKey)) {
        group.characterKeys.add(characterKey);
        group.characters.push(character);
      }
    }
    groups.set(date, group);
  }

  return [...groups.values()]
    .sort((a, b) => b.attemptedAt.localeCompare(a.attemptedAt))
    .map(({ attemptedAt, reportUrls, reports, characters }) => ({
      attemptedAt,
      reportUrls,
      reports: [...reports].sort((a, b) =>
        a.source === b.source ? 0 : a.source === "guild_log" ? -1 : 1
      ),
      characters
    }));
}

/**
 * A disclosure whose contents are built the first time it opens. A dossier has
 * a closed evidence panel per boss, and building them all up front put tens of
 * thousands of unseen nodes in the first render. Once opened the contents stay,
 * so closing and reopening keeps any state inside them.
 */
function LazyDetails({
  summary,
  onOpenChange,
  children
}: {
  summary: string;
  onOpenChange?: (open: boolean) => void;
  children: ReactNode;
}) {
  const [opened, setOpened] = useState(false);
  return (
    <details
      onToggle={(event) => {
        const { open } = event.currentTarget;
        if (open) setOpened(true);
        onOpenChange?.(open);
      }}
    >
      {/* The click builds the contents before the browser opens the panel,
          so it never opens empty; toggle covers opening by other means. */}
      <summary onClick={() => setOpened(true)}>{summary}</summary>
      {opened ? children : null}
    </details>
  );
}

const NO_PUBLIC_LOGS = "No public logs found";
const LOADING_REPORTS = "Loading reports…";

/**
 * A disclosure of a boss's evidence, which is read when it opens and dropped
 * with the dossier it belongs to (#827). It holds the boss as the dossier sent
 * it, unfiltered, because that is what the evidence is listed against.
 */
function EvidencePanel({
  summary,
  source,
  raidId,
  bossId,
  children
}: {
  summary: string;
  source: BossEvidenceStore;
  raidId: string;
  bossId: string;
  children: (evidence: BossEvidenceState) => ReactNode;
}) {
  const [open, setOpen] = useState(false);
  const evidence = useSyncExternalStore(
    source.subscribe,
    () => source.get({ raidId, bossId }),
    () => source.get({ raidId, bossId })
  );
  useEffect(
    () => (open ? source.open({ raidId, bossId }) : undefined),
    [open, source, raidId, bossId]
  );
  const retry = useCallback(
    () => source.retry({ raidId, bossId }),
    [source, raidId, bossId]
  );
  return (
    <LazyDetails onOpenChange={setOpen} summary={summary}>
      <EvidenceReadStatus evidence={evidence} onRetry={retry} />
      {children(evidence)}
    </LazyDetails>
  );
}

/** What a panel says of its own read. Silent once there is nothing to say. */
function EvidenceReadStatus({
  evidence,
  onRetry
}: {
  evidence: BossEvidenceState;
  onRetry: () => void;
}) {
  return (
    <div className="dossier-evidence-read" role="status">
      {evidence.state === "updating" ? (
        "This evidence has been updated. Loading the latest…"
      ) : evidence.state === "failed" ? (
        <>
          <span>
            Reports, wipes and roster could not be loaded.
            {evidence.rateLimited
              ? evidence.retryAt === null
                ? " Too many requests. Please try again shortly."
                : ` Too many requests. You can try again at ${formatNextTime(evidence.retryAt, Date.now())}.`
              : null}
          </span>
          <button className="search-button" onClick={onRetry} type="button">
            Try again
          </button>
        </>
      ) : null}
    </div>
  );
}

type DetailedKill = Kill & Readonly<{ detail?: KillDetail | undefined }>;

type KillEvidenceProps = Readonly<{
  boss: KillBoss;
  /** The boss as the dossier sent it, whoever the viewer has hidden. */
  sentBoss: Boss;
  source: BossEvidenceStore;
  filter: EvidenceFilter | null;
  loading: boolean;
  linkContext: RaidLinkContext;
}>;

function killsWithWipes(
  kills: readonly DetailedKill[],
  wipes: readonly DossierWipe[]
) {
  const killGroups = killsInOrder(kills).map((evidence) => ({
    evidence,
    wipes: [] as DossierWipe[]
  }));

  for (const wipe of wipes) {
    const wipeReport = reportKey(wipe.reportUrl);
    const subsequentKill = killGroups
      .filter(
        ({ evidence }) =>
          evidence.killedAt > wipe.attemptedAt &&
          !killReportKeys(evidence).has(wipeReport)
      )
      .sort(
        (a, b) =>
          a.evidence.killedAt.localeCompare(b.evidence.killedAt) ||
          (a.evidence.reportUrl ?? "").localeCompare(b.evidence.reportUrl ?? "")
      )[0];

    if (subsequentKill) subsequentKill.wipes.push(wipe);
  }

  for (const group of killGroups) group.wipes = sortWipes(group.wipes);
  return killGroups;
}

/**
 * The rows of an opened kill panel. Filing every wipe under its kill is the
 * costly part of a boss, so it is left to this component, which is not
 * rendered until the panel is first opened.
 */
function KillEvidenceRows({
  sentBoss,
  filter,
  read,
  leadingKillsOnly,
  loading,
  linkContext
}: Omit<KillEvidenceProps, "boss" | "source"> &
  Readonly<{ read: BossEvidenceState; leadingKillsOnly: boolean }>) {
  const failed = read.state === "failed";
  // Evidence is listed against the kills as they were sent, so it is put
  // beside them before the viewer's filter takes any away.
  const sent: readonly DetailedKill[] = (
    read.evidence?.firstKills ??
    (sentBoss.state === "kill" ? sentBoss.firstKills : [])
  ).map((kill, index) => ({ ...kill, detail: read.evidence?.kills[index] }));
  const sentWipes = read.evidence?.wipes ?? [];
  const rows = killsWithWipes(
    filter ? filterKills(sent, filter) : sent,
    filter ? filterWipes(sentWipes, filter) : sentWipes
  );
  return (
    <section aria-label="Kill evidence" className="dossier-evidence-list">
      {rows.map(({ evidence, wipes }, index) => {
        const isChronologicalFirst = index === 0;
        return (
          <div key={`${evidence.killedAt}-${evidence.reportUrl ?? index}`}>
            <div className="dossier-evidence-row">
              <StatusIcon state="kill" />
              <dl
                className={`dossier-evidence${
                  isChronologicalFirst ? " dossier-evidence-first-kill" : ""
                }`}
              >
                <div>
                  <dt>{isChronologicalFirst ? "First kill" : "Kill"}</dt>
                  <dd>
                    <time dateTime={evidence.killedAt}>
                      {formatUtcDate(evidence.killedAt)}
                    </time>
                  </dd>
                </div>
                <div>
                  <dt>Guild</dt>
                  <dd>
                    {displayGuild(evidence.guild)}
                    {evidence.guild ? (
                      <GuildProfileLinks guild={evidence.guild} />
                    ) : null}
                  </dd>
                </div>
                <div>
                  <dt>World rank</dt>
                  <dd>World rank: {evidence.historicWorldRank ?? "—"}</dd>
                </div>
                <div>
                  <dt>Reports</dt>
                  <dd>
                    <ul className="dossier-report-links">
                      <li>
                        <ReportLinks
                          detail={evidence.detail}
                          failed={failed}
                          reportUrl={evidence.reportUrl}
                        />
                      </li>
                      {groupWipes(wipes).map((wipe) => (
                        <li key={wipe.attemptedAt}>
                          <ReportControl
                            evidenceState="wipe"
                            reports={wipe.reports}
                          />
                        </li>
                      ))}
                    </ul>
                  </dd>
                </div>
                <div>
                  <dt>Characters present</dt>
                  <dd>
                    <DossierCharacterNames
                      characters={evidence.characters}
                      linkContext={linkContext}
                    />
                  </dd>
                </div>
                <div>
                  <dt>Parses</dt>
                  <dd>
                    <DossierParseList
                      emptyText={NO_PUBLIC_LOGS}
                      label={`${isChronologicalFirst ? "First kill" : "Kill"} parses`}
                      loading={loading}
                      parses={evidence.parses}
                      showCharacterName={false}
                    />
                  </dd>
                </div>
                {/* Hidden since the dossier was read: there is none to show. */}
                {evidence.hasRoster &&
                (evidence.detail?.roster || read.state !== "ready") ? (
                  <div className="dossier-evidence-wide">
                    <dt>Roster</dt>
                    <dd>
                      <LazyDetails summary="View roster">
                        {evidence.detail?.roster ? (
                          <DossierKillRoster
                            guildRealm={evidence.guild?.realm ?? null}
                            roster={evidence.detail.roster}
                          />
                        ) : (
                          <p className="dossier-boss-state">
                            {failed
                              ? "The roster could not be loaded."
                              : "Loading roster…"}
                          </p>
                        )}
                      </LazyDetails>
                    </dd>
                  </div>
                ) : null}
              </dl>
            </div>
          </div>
        );
      })}
      {leadingKillsOnly && !read.evidence ? (
        <p className="dossier-boss-state">
          {failed ? "There may be other kills." : "Loading other kills…"}
        </p>
      ) : null}
    </section>
  );
}

function KillEvidence({
  boss,
  sentBoss,
  source,
  filter,
  loading,
  linkContext
}: KillEvidenceProps) {
  const firstKill = killsInOrder(boss.firstKills)[0]!;
  return (
    <>
      <div className="dossier-boss-heading">
        <BossArtwork bossName={boss.bossName} imageUrl={boss.imageUrl} />
        <div>
          <h4 className="dossier-boss-title">
            <StatusIcon state="kill" />
            <span>{boss.bossName}</span>
          </h4>
          <p className="dossier-boss-first-kill">
            First kill: {formatUtcDate(firstKill.killedAt)} ·{" "}
            <DossierCharacterNames
              characters={firstKill.characters}
              linkContext={linkContext}
            />
          </p>
          <p className="dossier-boss-rank">
            {firstKill.historicWorldRank === null
              ? "World rank: —"
              : `World #${firstKill.historicWorldRank}`}
          </p>
        </div>
      </div>
      <DossierParseList
        emptyText={NO_PUBLIC_LOGS}
        label="First kill parses"
        loading={loading}
        parses={firstKill.parses}
      />
      <DossierParseList
        emptyText={NO_PUBLIC_LOGS}
        label="Best parses"
        loading={loading}
        parses={boss.bestParses}
      />
      <EvidencePanel
        bossId={boss.bossId}
        raidId={linkContext.raidId}
        source={source}
        summary="View kill evidence"
      >
        {(read) => (
          <KillEvidenceRows
            filter={filter}
            leadingKillsOnly={source.leadingKillsOnly ?? false}
            linkContext={linkContext}
            loading={loading}
            read={read}
            sentBoss={sentBoss}
          />
        )}
      </EvidencePanel>
    </>
  );
}

function BossEvidence({
  raidId,
  boss,
  sentBoss,
  source,
  filter,
  loading
}: {
  raidId: string;
  boss: VisibleBoss;
  sentBoss: Boss;
  source: BossEvidenceStore;
  filter: EvidenceFilter | null;
  loading: boolean;
}) {
  // Every raid section is Mythic evidence, so its profile links open the
  // providers on this boss's Mythic view where they can (#925).
  const linkContext: RaidLinkContext = {
    raidId,
    bossId: boss.bossId,
    difficulty: "mythic"
  };
  switch (boss.state) {
    case "kill":
      return (
        <KillEvidence
          boss={boss}
          filter={filter}
          linkContext={linkContext}
          loading={loading}
          sentBoss={sentBoss}
          source={source}
        />
      );
    case "wipe":
      return (
        <>
          <div className="dossier-boss-heading">
            <BossArtwork bossName={boss.bossName} imageUrl={boss.imageUrl} />
            <div>
              <h4 className="dossier-boss-title">
                <StatusIcon state="wipe" />
                <span>{boss.bossName}</span>
              </h4>
              <p className="dossier-boss-first-kill">
                Wipe found: {formatUtcDate(boss.wipe.attemptedAt)} ·{" "}
                <DossierCharacterNames
                  characters={boss.wipe.characters}
                  linkContext={linkContext}
                />
              </p>
            </div>
          </div>
          <EvidencePanel
            bossId={boss.bossId}
            raidId={raidId}
            source={source}
            summary="View wipe evidence"
          >
            {({ state, evidence }) => (
              <section
                aria-label="Wipe evidence"
                className="dossier-evidence-list"
              >
                {evidence ? (
                  <WipeEvidenceList
                    linkContext={linkContext}
                    wipes={
                      filter
                        ? filterWipes(evidence.wipes, filter)
                        : evidence.wipes
                    }
                  />
                ) : (
                  <p className="dossier-boss-state">
                    <UnreadReports
                      evidenceState="wipe"
                      failed={state === "failed"}
                      reportUrl={boss.wipe.reportUrl}
                    />
                  </p>
                )}
              </section>
            )}
          </EvidencePanel>
        </>
      );
    case "no_logs":
      return (
        <div className="dossier-boss-heading dossier-boss-heading--muted">
          <BossArtwork bossName={boss.bossName} imageUrl={boss.imageUrl} />
          <div>
            <h4 className="dossier-boss-title">
              <StatusIcon state="no_logs" />
              <span>{boss.bossName}</span>
            </h4>
            <p className="dossier-boss-state">
              No qualifying public logs found
            </p>
          </div>
        </div>
      );
    case "incomplete":
      return (
        <div className="dossier-boss-heading dossier-boss-heading--muted">
          <BossArtwork bossName={boss.bossName} imageUrl={boss.imageUrl} />
          <div>
            <h4>{boss.bossName}</h4>
            <p className="dossier-boss-state">Evidence incomplete</p>
          </div>
        </div>
      );
    case "hidden":
      return (
        <div className="dossier-boss-heading dossier-boss-heading--muted">
          <BossArtwork bossName={boss.bossName} imageUrl={boss.imageUrl} />
          <div>
            <h4>{boss.bossName}</h4>
            <p className="dossier-boss-state">
              Evidence found only for hidden characters
            </p>
          </div>
        </div>
      );
  }
}

type RaidBossProps = Readonly<{
  raidId: string;
  boss: Boss;
  source: BossEvidenceStore;
  filter: EvidenceFilter | null;
  loading: boolean;
}>;

/**
 * One boss, filtered to the characters on show. A dossier has hundreds, and a
 * filter usually changes few of them, so a boss renders again only when who is
 * visible on it changes (#833), not whenever the filter does.
 */
const RaidBoss = memo(
  function RaidBoss({ raidId, boss, source, filter, loading }: RaidBossProps) {
    const visibleBoss = filterBoss(boss, filter);
    return (
      <article
        aria-label={`${boss.bossName} evidence`}
        className={`dossier-boss dossier-boss--${visibleBoss.state}`}
        role="group"
      >
        <BossEvidence
          boss={visibleBoss}
          filter={filter}
          loading={loading}
          raidId={raidId}
          sentBoss={boss}
          source={source}
        />
      </article>
    );
  },
  (previous, next) =>
    previous.boss === next.boss &&
    previous.source === next.source &&
    previous.raidId === next.raidId &&
    previous.loading === next.loading &&
    (previous.filter === next.filter ||
      visibleEvidenceKey(previous.boss, previous.filter) ===
        visibleEvidenceKey(next.boss, next.filter))
);

function RaidArtwork({ raid }: { raid: Raid }) {
  return raid.imageUrl ? (
    <img
      alt=""
      aria-hidden="true"
      className="dossier-raid-artwork"
      decoding="async"
      height="180"
      loading="lazy"
      onError={({ currentTarget }) => {
        currentTarget.hidden = true;
      }}
      onLoad={({ currentTarget }) => {
        currentTarget.hidden = false;
      }}
      src={raid.imageUrl}
      width="800"
    />
  ) : null;
}

/**
 * What a raid holds, from which `.dossier-raid` in globals.css estimates its
 * height before the browser first draws it (#832). Counted as the dossier sent
 * it: the viewer's filter is not worth applying to every boss for an estimate.
 */
function raidContents(raid: Raid): CSSProperties {
  let kills = 0;
  let parseRows = 0;
  for (const boss of raid.bosses) {
    if (boss.state !== "kill") continue;
    kills += 1;
    // An empty list still takes a line to say so.
    parseRows +=
      Math.max(1, killsInOrder(boss.firstKills)[0]!.parses.length) +
      Math.max(1, boss.bestParses.length);
  }
  return {
    "--raid-kills": kills,
    "--raid-parse-rows": parseRows,
    "--raid-other-bosses": raid.bosses.length - kills
  } as CSSProperties;
}

/** How long a busy page may put off drawing the next raid, in milliseconds. */
const DRAW_DEADLINE_MS = 200;

/**
 * Draws the raids the first frame left out, one a frame while the browser is
 * idle. `content-visibility: auto` would draw each only as it neared the
 * viewport, but until then browsers keep its headings and links from screen
 * readers. The mark is set on the element rather than rendered, so drawing a
 * raid renders nothing.
 */
function useDrawRaids(raids: readonly Raid[]) {
  const list = useRef<HTMLDivElement>(null);
  useEffect(() => {
    let frame = 0;
    let idle = 0;
    const later: (draw: () => void) => number =
      typeof requestIdleCallback === "function"
        ? (draw) => requestIdleCallback(draw, { timeout: DRAW_DEADLINE_MS })
        : (draw) => window.setTimeout(draw, 0);
    const drawNext = () => {
      const raid = list.current?.querySelector<HTMLElement>(
        ":scope > .dossier-raid:not([data-drawn])"
      );
      if (!raid) return;
      raid.dataset.drawn = "";
      schedule();
    };
    const schedule = () => {
      frame = requestAnimationFrame(() => {
        idle = later(drawNext);
      });
    };
    schedule();
    return () => {
      cancelAnimationFrame(frame);
      if (typeof cancelIdleCallback === "function") cancelIdleCallback(idle);
      else clearTimeout(idle);
    };
  }, [raids]);
  return list;
}

export const DossierRaidList = memo(function DossierRaidList({
  raids,
  evidence,
  limitations = [],
  loading = false,
  onSearchTier,
  tierSearchContext,
  filter = null,
  onShowAllCharacters
}: DossierRaidListProps) {
  const list = useDrawRaids(raids);
  const tierSearch = (raid: Raid) =>
    onSearchTier ? (
      <DossierTierSearchControl
        onSearch={() => onSearchTier(raid.raidId)}
        raidName={raid.raidName}
        tierSearch={raid.tierSearch}
        collecting={tierSearchContext?.collecting}
        hold={tierSearchContext?.holdFor(raid.raidId)}
        limit={tierSearchContext?.limit}
      />
    ) : null;
  const unknown = limitations.some(
    (item) => item.code === "current_content_window_unknown"
  );
  const legacy = limitations.some(
    (item) => item.code === "current_content_evidence_withheld"
  );
  return (
    <section
      aria-labelledby="historic-mythic-evidence-heading"
      className="dossier-panel dossier-mythic-evidence-panel"
    >
      <h2 className="section-heading" id="historic-mythic-evidence-heading">
        Historic Mythic boss evidence
      </h2>
      {filter ? (
        <p className="dossier-evidence-filter" role="status">
          <span>
            Showing evidence for {filter.visibleCount} of {filter.totalCount}{" "}
            {filter.totalCount === 1 ? "character" : "characters"}.
          </span>
          {onShowAllCharacters ? (
            <button
              className="search-button"
              onClick={onShowAllCharacters}
              type="button"
            >
              Show all
            </button>
          ) : null}
        </p>
      ) : null}
      {raids.length === 0 ? (
        <p className="empty-state">
          {legacy
            ? unknown
              ? "Some public Mythic evidence is withheld because it falls outside current-content windows or its eligibility has not been reviewed."
              : "Public Mythic evidence outside current-content windows is withheld."
            : unknown
              ? "Some public Mythic evidence is withheld because its current-content eligibility is not established."
              : "No public historic Mythic evidence was found."}
        </p>
      ) : (
        <div className="dossier-raid-list" ref={list}>
          {raids.map((raid) => {
            // Read before filtering: the filter never makes or unmakes a
            // `no_logs` boss.
            const hasNoLogs =
              raid.bosses.length > 0 &&
              raid.bosses.every((boss) => boss.state === "no_logs");
            if (hasNoLogs) {
              return (
                <section
                  aria-label={`${raid.raidName} evidence`}
                  className="dossier-raid dossier-raid-no-logs"
                  id={dossierRaidTargetId(raid.raidId)}
                  key={raid.raidId}
                  role="group"
                >
                  <h3>{raid.raidName}</h3>
                  <strong>No logs found</strong>
                  <p>
                    No qualifying public logs found; this does not prove no
                    attempt.
                  </p>
                  {tierSearch(raid)}
                </section>
              );
            }
            return (
              <section
                className="dossier-raid"
                id={dossierRaidTargetId(raid.raidId)}
                key={raid.raidId}
                style={raidContents(raid)}
              >
                <h3 className="dossier-raid-heading">
                  <RaidArtwork raid={raid} />
                  <span className="dossier-raid-name">{raid.raidName}</span>
                </h3>
                {tierSearch(raid)}
                <div className="dossier-boss-list">
                  {[...raid.bosses].reverse().map((boss) => (
                    <RaidBoss
                      boss={boss}
                      filter={filter}
                      key={boss.bossId}
                      loading={loading}
                      raidId={raid.raidId}
                      source={evidence}
                    />
                  ))}
                </div>
              </section>
            );
          })}
        </div>
      )}
    </section>
  );
});
