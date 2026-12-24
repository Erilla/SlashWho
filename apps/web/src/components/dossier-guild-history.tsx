import type { ApplicantDossier } from "@slashwho/contracts";
import { canonicalCharacterId } from "@slashwho/domain/deduplicate";
import { formatCharacterDisplayName } from "@slashwho/domain/display-name";
import {
  guildIdentity,
  guildTimelineSpans
} from "@slashwho/domain/guild-history";
import { raidTiers } from "@slashwho/domain/raid-catalogue";
import {
  type KeyboardEvent,
  memo,
  type MouseEvent,
  type ReactNode,
  useEffect,
  useId,
  useLayoutEffect,
  useMemo,
  useRef,
  useState
} from "react";

import { formatUtcDate } from "../lib/date-format";
import type { EvidenceFilter } from "../lib/character-visibility";
import { raiderIoGuildUrl, warcraftLogsGuildUrl } from "../lib/dossier-path";
import { moveMenuFocus } from "../lib/menu-navigation";
import { DossierCharacterLabels } from "./dossier-character-name";
import { UpstreamIcon } from "./upstream-icon-link";
import {
  layoutGuildTimeline,
  tierBands,
  type GuildTimelineBar
} from "../lib/guild-timeline-layout";

type DossierGuildHistoryProps = Readonly<{
  guildHistory: NonNullable<ApplicantDossier["guildHistory"]>;
  /** Raider.IO kills no Warcraft Logs kill accounts for (#921). */
  killedWith?: KilledWithMarks;
  characters: ApplicantDossier["characters"];
  filter?: EvidenceFilter | null;
  /** Today, `YYYY-MM-DD`; injectable so tests do not depend on the clock. */
  today?: string;
}>;

// A year's label needs about this much room; below it the timeline scrolls.
const MINIMUM_PIXELS_PER_YEAR = 100;
const LANE_HEIGHT = 28;
const BAR_HEIGHT = 20;
const TOP = 8;
const AXIS_HEIGHT = 22;
// Bar labels are 12px; this over-estimates a little so a label is shortened
// before it reaches its bar's end. Each label is also clipped to its bar, so
// an unusually wide name cannot spill out regardless.
const CHARACTER_WIDTH = 7;
// Matches the tooltip's max-width, 15rem, so it is kept inside the frame.
const TOOLTIP_WIDTH = 240;
// Between the tooltip and the top of the frame; the stylesheet uses it too.
const TOOLTIP_GAP = 6;

// Categorical, in a fixed order, so a guild keeps its colour however the
// viewer filters: colours are assigned by first appearance in the whole
// history, not in what is currently visible.
const GUILD_COLOURS = [
  "#3987e5",
  "#d95926",
  "#199e70",
  "#c98500",
  "#d55181",
  "#9085e9",
  "#e66767",
  "#5fa33a"
];

// One shared empty list, so a dossier without marks keeps memoised work.
const NO_MARKS: NonNullable<ApplicantDossier["killedWith"]> = [];

function formatDay(date: string): string {
  return formatUtcDate(`${date}T00:00:00.000Z`);
}

function nextDay(date: string): string {
  return new Date(Date.parse(`${date}T00:00:00.000Z`) + 86_400_000)
    .toISOString()
    .slice(0, 10);
}

/** A skull centred on (x, y), about 12px across. */
function SkullIcon({ x, y }: Readonly<{ x: number; y: number }>) {
  return (
    <g aria-hidden="true" transform={`translate(${x - 6} ${y - 7})`}>
      <path
        className="dossier-guild-timeline-skull"
        d="M6 0C2.7 0 0 2.5 0 5.6c0 1.9 1 3.5 2.4 4.5V13h7.2v-2.9C11 9.1 12 7.5 12 5.6 12 2.5 9.3 0 6 0Z"
      />
      <circle
        className="dossier-guild-timeline-skull-eye"
        cx={3.9}
        cy={6}
        r={1.5}
      />
      <circle
        className="dossier-guild-timeline-skull-eye"
        cx={8.1}
        cy={6}
        r={1.5}
      />
    </g>
  );
}

function plural(count: number, one: string, many = `${one}s`): string {
  return `${count} ${count === 1 ? one : many}`;
}

function describeBar(bar: GuildTimelineBar): string[] {
  return [
    bar.guild.name,
    bar.firstNight === bar.lastNight
      ? formatDay(bar.firstNight)
      : `${formatDay(bar.firstNight)} to ${formatDay(bar.lastNight)}`,
    `${plural(bar.nights, "raid night")}: ${bar.characters
      .map((character) => formatCharacterDisplayName(character.name))
      .join(", ")}`,
    ...(bar.tiers.length > 0 ? [bar.tiers.join(", ")] : [])
  ];
}

/** The bar's description as the tooltip shows it, names in class colours. */
function barTooltipLines(bar: GuildTimelineBar): ReactNode[] {
  const [guild, dates, , ...tiers] = describeBar(bar);
  return [
    guild,
    dates,
    <>
      {plural(bar.nights, "raid night")}:{" "}
      <DossierCharacterLabels characters={bar.characters} />
    </>,
    ...tiers
  ];
}

type KilledWithMarks = NonNullable<ApplicantDossier["killedWith"]>;
type KilledWithMark = KilledWithMarks[number];
type KilledWithKill = KilledWithMark["kills"][number];

// Raider.IO names a guild for most kills; where it names none, the tooltip
// says exactly that, never that the characters were guildless.
function killedWithHeadline(kill: KilledWithKill): string {
  return kill.guild
    ? `${kill.bossName} with ${kill.guild.name}`
    : `${kill.bossName}, Raider.IO names no guild`;
}

const KILLED_WITH_LOG: Readonly<Record<KilledWithKill["log"], string | null>> =
  {
    read: null,
    not_read: "Raider.IO's log of it is not read yet",
    none: "Raider.IO has no log of it"
  };

// What the skull says about the bars, and no more: matching is per
// character, so another dossier character may have a bar on that night.
const KILLED_WITH_NOTE =
  "The guild bars don't show this kill for these characters";

// "A", "A and B", "A, B and C".
function listed(names: readonly string[]): string {
  return names.length < 2
    ? (names[0] ?? "")
    : `${names.slice(0, -1).join(", ")} and ${names.at(-1)!}`;
}

// The kills whose Raider.IO log can be opened (#926). The contract only
// carries a link where the log was read, its roster can be shown, and the
// character was confirmed on it.
function linkedKills(mark: KilledWithMark): KilledWithKill[] {
  return mark.kills.filter((kill) => kill.logUrl !== undefined);
}

function linkedBosses(mark: KilledWithMark): string {
  return listed([...new Set(linkedKills(mark).map((kill) => kill.bossName))]);
}

function killedWithLabel(mark: KilledWithMark): string {
  const linked = linkedKills(mark).length > 0;
  return [
    `Raider.IO ${mark.kills.length === 1 ? "kill" : "kills"} on ${formatDay(mark.date)}`,
    ...mark.kills.map((kill) =>
      [
        `${killedWithHeadline(kill)}: ${kill.characters
          .map((character) => formatCharacterDisplayName(character.name))
          .join(", ")}`,
        ...(KILLED_WITH_LOG[kill.log] ? [KILLED_WITH_LOG[kill.log]] : [])
      ].join(", ")
    ),
    KILLED_WITH_NOTE,
    ...(linked ? [`Links to Raider.IO's log of ${linkedBosses(mark)}`] : [])
  ].join(". ");
}

function killedWithTooltipLines(mark: KilledWithMark): ReactNode[] {
  return [
    `Raider.IO ${mark.kills.length === 1 ? "kill" : "kills"} on ${formatDay(mark.date)}`,
    ...mark.kills.map((kill) => (
      <>
        {killedWithHeadline(kill)}:{" "}
        <DossierCharacterLabels characters={kill.characters} />
        {KILLED_WITH_LOG[kill.log] ? ` (${KILLED_WITH_LOG[kill.log]})` : null}
      </>
    )),
    KILLED_WITH_NOTE,
    ...(linkedKills(mark).length > 0
      ? [`Click for Raider.IO's log of ${linkedBosses(mark)}`]
      : [])
  ];
}

type Tooltip = Readonly<{
  lines: readonly ReactNode[];
  /** Where it points, in pixels from the timeline's left edge. */
  anchor: number;
  /** Where it is drawn, against what is scrolled into view. */
  x: number;
  /** Where it goes, below its anchor, when there is no room above the frame. */
  y: number;
  /** Shown by keyboard focus, so it follows its bar through a scroll. */
  focused: boolean;
}>;

type MenuLink = Readonly<{
  key: string;
  source: "raiderio" | "warcraft_logs";
  text: string;
  label: string;
  href: string;
}>;

/** What a menu lists, and what it is called. */
type MenuContent = Readonly<{ label: string; items: readonly MenuLink[] }>;

/** A bar's or ring's menu: its guild's pages upstream. */
function guildMenu(guild: GuildTimelineBar["guild"]): MenuContent {
  return {
    label: `Links for ${guild.name}`,
    items: (
      [
        ["raiderio", "Raider.IO", raiderIoGuildUrl(guild)],
        ["warcraft_logs", "Warcraft Logs", warcraftLogsGuildUrl(guild)]
      ] as const
    ).map(([source, site, href]) => ({
      key: source,
      source,
      text: `View on ${site}`,
      label: `View ${guild.name} on ${site} (opens in a new tab)`,
      href
    }))
  };
}

/** A skull's menu: Raider.IO's log of each kill that has one to give (#926). */
function killedWithMenu(mark: KilledWithMark): MenuContent {
  return {
    label: `Raider.IO logs for ${formatDay(mark.date)}`,
    // The visible text leads the accessible name, so a spoken command
    // naming what is on screen finds the link.
    items: linkedKills(mark).map((kill, index) => {
      const text = `View ${kill.bossName} log on Raider.IO`;
      return {
        key: `${index}`,
        source: "raiderio" as const,
        text,
        label: `${text}${kill.guild ? `, killed with ${kill.guild.name}` : ""} (opens in a new tab)`,
        href: kill.logUrl!
      };
    })
  };
}

/** The menu a bar, ring or skull opens. */
type TimelineMenu = MenuContent &
  Readonly<{
    /** Which bar, ring or skull opened it, so a second click there closes it. */
    id: string;
    /** Where it is drawn, against what is scrolled into view. */
    x: number;
    /** Just below what opened it. */
    y: number;
    /** What opened it, which takes focus back when the menu closes. */
    trigger: SVGGElement;
  }>;

/**
 * Memoised so that pressing an eye does not draw the timeline twice: the page
 * renders at once with the filter unchanged, and only then with the new one
 * (#833). A new filter always redraws it, since every bar and mark depends on
 * who is visible.
 */
export const DossierGuildHistory = memo(function DossierGuildHistory({
  guildHistory,
  killedWith = NO_MARKS,
  characters,
  filter = null,
  today = new Date().toISOString().slice(0, 10)
}: DossierGuildHistoryProps) {
  const scrollRef = useRef<HTMLDivElement>(null);
  // Clip-path ids are document-wide, so they carry an id unique to this
  // instance; useId's colons are not valid in a url(#...) reference.
  const clipPrefix = `guild-label-${useId().replace(/:/g, "")}`;
  const [tooltip, setTooltip] = useState<Tooltip | null>(null);
  const frameRef = useRef<HTMLDivElement>(null);
  const tooltipRef = useRef<HTMLDivElement>(null);
  const [tooltipBelow, setTooltipBelow] = useState(false);
  const [menu, setMenuState] = useState<TimelineMenu | null>(null);
  // The open menu as of now, not as of the last render: closing it hands
  // focus back to its bar in the same handler, and the bar's focus tooltip
  // must already see it closed.
  const openMenu = useRef<TimelineMenu | null>(null);
  const setMenu = (next: TimelineMenu | null) => {
    openMenu.current = next;
    setMenuState(next);
  };
  const menuRef = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (!menu) return;
    menuRef.current?.querySelector<HTMLElement>('[role="menuitem"]')?.focus();
    // A press on what opened the menu is left to its click, which closes it.
    const closeOnOutsidePointer = (event: PointerEvent) => {
      const target = event.target;
      if (
        target instanceof Node &&
        (menuRef.current?.contains(target) ||
          openMenu.current?.trigger.contains(target))
      )
        return;
      setMenu(null);
    };
    document.addEventListener("pointerdown", closeOnOutsidePointer);
    return () =>
      document.removeEventListener("pointerdown", closeOnOutsidePointer);
  }, [menu]);
  const closeMenu = (refocus: boolean) => {
    const trigger = menu?.trigger;
    setMenu(null);
    if (refocus) trigger?.focus();
  };
  // Above the frame the tooltip covers none of the lanes, but the fixed site
  // header is drawn over it. Once the page is scrolled so the frame's top is
  // near or under the header, a tooltip there would be hidden while its bar
  // is in view, so it goes back beside its anchor. Checked again as the page
  // scrolls, which is also how focus brings a bar into view.
  useLayoutEffect(() => {
    if (!tooltip) return;
    const fit = () => {
      const frame = frameRef.current;
      const shown = tooltipRef.current;
      if (!frame || !shown) return;
      const header = Math.max(
        0,
        document.querySelector(".site-header")?.getBoundingClientRect()
          .bottom ?? 0
      );
      const room = frame.getBoundingClientRect().top - header;
      setTooltipBelow(room < shown.offsetHeight + TOOLTIP_GAP);
    };
    fit();
    window.addEventListener("scroll", fit, { passive: true });
    return () => window.removeEventListener("scroll", fit);
  }, [tooltip]);
  const tiers = useMemo(() => raidTiers(), []);
  // Assigned over every character's history rather than what is visible, so
  // hiding a character never repaints the guilds that remain; and over drawn
  // guilds only, so one-night guilds do not use up the palette's first hues.
  const colours = useMemo(() => {
    const order = [
      ...new Set(
        guildTimelineSpans(guildHistory, { tiers }).map((span) => span.guildId)
      )
    ];
    return new Map(
      order.map((guildId, index) => [
        guildId,
        GUILD_COLOURS[index % GUILD_COLOURS.length]!
      ])
    );
  }, [guildHistory, tiers]);
  // The width the timeline has to fill, so a short history stretches across
  // the section instead of stopping part-way along it.
  const [fitWidth, setFitWidth] = useState(0);
  const spans = useMemo(
    () =>
      guildTimelineSpans(guildHistory, {
        tiers,
        ...(filter ? { isCharacterVisible: filter.isCharacterVisible } : {})
      }),
    [guildHistory, tiers, filter]
  );
  // A character's kill needs no skull only where a drawn bar already holds
  // its night: a guild seen once, a log naming no guild, or a guild whose
  // other nights are hidden draws none, so the skull stays. A hidden
  // character's kills are left out as its nights are, and a kill or a night
  // left with nobody to show is not drawn.
  const marks = useMemo(() => {
    const onBar = (
      date: string,
      night: KilledWithKill["loggedNights"][number]
    ) => {
      const guildId = guildIdentity(night.guild);
      const character = canonicalCharacterId(night.character);
      return spans.some(
        (span) =>
          span.guildId === guildId &&
          span.firstNight <= date &&
          date <= span.lastNight &&
          span.characters.some(
            (shown) => canonicalCharacterId(shown) === character
          )
      );
    };
    return killedWith.flatMap((mark) => {
      const kills = mark.kills.flatMap((kill) => {
        const barred = new Set(
          kill.loggedNights
            .filter((night) => onBar(mark.date, night))
            .map((night) => canonicalCharacterId(night.character))
        );
        const shown = kill.characters.filter(
          (character) =>
            !barred.has(canonicalCharacterId(character)) &&
            (!filter || filter.isCharacterVisible(character))
        );
        return shown.length === 0 ? [] : [{ ...kill, characters: shown }];
      });
      return kills.length === 0 ? [] : [{ ...mark, kills }];
    });
  }, [killedWith, filter, spans]);
  const layout = useMemo(
    () =>
      spans.length === 0 && marks.length === 0
        ? null
        : layoutGuildTimeline(spans, {
            today,
            minimumPixelsPerYear: MINIMUM_PIXELS_PER_YEAR,
            fitWidth,
            labelWidth: (text) => text.length * CHARACTER_WIDTH,
            markDates: marks.map((mark) => mark.date)
          }),
    [spans, marks, today, fitWidth]
  );
  const hasLayout = layout !== null;
  useEffect(() => {
    const scroll = scrollRef.current;
    if (!scroll) return;
    const measure = () => setFitWidth(scroll.clientWidth);
    measure();
    if (typeof ResizeObserver !== "function") return;
    const observer = new ResizeObserver(measure);
    observer.observe(scroll);
    return () => observer.disconnect();
  }, [hasLayout]);

  // The guilds the latest snapshot places the visible characters in, marked
  // at the present on the row where that guild's history ends.
  const current = useMemo(() => {
    const counts = new Map<string, number>();
    for (const character of characters) {
      if (character.excluded || !character.guild) continue;
      if (filter && !filter.isCharacterVisible(character.key)) continue;
      const id = guildIdentity(character.guild);
      counts.set(id, (counts.get(id) ?? 0) + 1);
    }
    return counts;
  }, [characters, filter]);

  // The present is what a reviewer came to see, so the timeline opens there.
  const width = layout?.width ?? 0;
  useEffect(() => {
    const scroll = scrollRef.current;
    if (scroll) scroll.scrollLeft = scroll.scrollWidth;
  }, [width, fitWidth]);

  // Bars are laid out oldest first, so the last seen in a row ends it.
  const lastBar = new Map<string, GuildTimelineBar>();
  const endsRow = new Map<number, string>();
  for (const bar of layout?.bars ?? []) {
    lastBar.set(bar.guildId, bar);
    endsRow.set(bar.lane, bar.guildId);
  }
  // A current guild's ring sits at the end of the row its history ends in.
  // If a later guild has since taken that row, a ring there would read as
  // the later guild's, so it gets a row of its own, named.
  let extraLanes = 0;
  const rings = [...current].flatMap(([guildId, count]) => {
    const bar = lastBar.get(guildId);
    if (!bar || !layout) return [];
    const ownsRow = endsRow.get(bar.lane) === guildId;
    return [
      {
        guildId,
        guild: bar.guild,
        count,
        lane: ownsRow ? bar.lane : layout.lanes + extraLanes++,
        labelled: !ownsRow
      }
    ];
  });
  // The "killed with" marks take a row of their own under every guild's, so
  // none of them reads as a night in the guild whose row it sits on.
  const skullLane =
    layout && marks.length > 0 ? layout.lanes + extraLanes : null;
  const height = layout
    ? TOP +
      (layout.lanes + extraLanes + (skullLane === null ? 0 : 1)) * LANE_HEIGHT +
      AXIS_HEIGHT
    : 0;
  const laneY = (lane: number) => TOP + lane * LANE_HEIGHT;
  // Every year that opens on the axis, the current one included.
  const years = layout
    ? Array.from(
        {
          length:
            Number(layout.endsOn.slice(0, 4)) -
            Number(layout.startsOn.slice(0, 4)) +
            1
        },
        (_, index) => Number(layout.startsOn.slice(0, 4)) + index
      ).filter((year) => `${year}-01-01` < layout.endsOn)
    : [];
  const bands = layout ? tierBands(tiers, layout.startsOn, layout.endsOn) : [];
  const visibleTiers = layout
    ? tiers.filter(
        (tier) => tier.startsOn > layout.startsOn && tier.startsOn < today
      )
    : [];
  // The tooltip sits outside the scroller so a short timeline cannot clip
  // it, which means placing it against what is scrolled into view. Its
  // stylesheet draws it above the frame, never over the lanes, unless the
  // header leaves no room there.
  const place = (anchor: number) => {
    const scroll = scrollRef.current;
    const left = anchor - (scroll?.scrollLeft ?? 0);
    const visibleWidth = scroll?.clientWidth ?? width;
    return Math.max(0, Math.min(left, visibleWidth - TOOLTIP_WIDTH));
  };
  // An open menu already covers the bar, so no tooltip joins it.
  const showTooltip = (
    lines: readonly ReactNode[],
    anchor: number,
    y: number,
    focused = false
  ) => {
    if (!openMenu.current)
      setTooltip({ lines, anchor, x: place(anchor), y, focused });
  };
  // Focusing an off-screen bar makes the browser scroll it into view, and
  // that scroll arrives after `focus`: a focused tooltip is moved with its
  // bar rather than hidden. A hovered one would be left pointing at
  // whatever scrolled under the pointer, so it goes.
  // An open menu would be left pointing past its bar, so it goes too.
  const onScroll = () => {
    setTooltip((shown) =>
      shown?.focused ? { ...shown, x: place(shown.anchor) } : null
    );
    setMenu(null);
  };
  // What a bar, ring or linked skull needs to open its menu: a click, a
  // right click, or Enter or Space. The menu opens at the pointer, kept to the
  // span from `from` to `to`; from the keyboard, at `from`.
  const menuTrigger = (
    id: string,
    content: MenuContent,
    from: number,
    to: number,
    y: number
  ) => {
    const open = (trigger: SVGGElement, clientX: number | null) => {
      const pointer =
        clientX === null
          ? from
          : clientX -
            (trigger.ownerSVGElement?.getBoundingClientRect().left ?? 0);
      setTooltip(null);
      setMenu({
        ...content,
        id,
        x: place(Math.max(from, Math.min(pointer, to))),
        y,
        trigger
      });
    };
    return {
      "aria-expanded": menu?.id === id,
      "aria-haspopup": "menu" as const,
      onClick: (event: MouseEvent<SVGGElement>) => {
        if (openMenu.current?.id === id) setMenu(null);
        else open(event.currentTarget, event.clientX);
      },
      onContextMenu: (event: MouseEvent<SVGGElement>) => {
        event.preventDefault();
        open(event.currentTarget, event.clientX);
      },
      onKeyDown: (event: KeyboardEvent<SVGGElement>) => {
        if (event.key !== "Enter" && event.key !== " ") return;
        event.preventDefault();
        open(event.currentTarget, null);
      },
      role: "button"
    };
  };

  return (
    <section
      aria-labelledby="guild-history-heading"
      className="dossier-panel dossier-guild-history-panel"
    >
      <h2 className="section-heading" id="guild-history-heading">
        Guild history
      </h2>
      <p className="empty-state">
        Raid nights on guild logs, from every character shown. A bar breaks
        where a whole tier passed without one. Click a bar or ring for the guild
        on Raider.IO and Warcraft Logs.
        {marks.length > 0
          ? " A skull on the bottom row is a kill Raider.IO logged that the guild bars don't show for those characters: who they killed with, not guild membership."
          : null}
        {marks.some((mark) => linkedKills(mark).length > 0)
          ? " Click a skull for Raider.IO's log of the kill, where it has one to show."
          : null}
      </p>
      {spans.length === 0 ? (
        <p className="empty-state">
          No guild has more than one raid night in the stored evidence.
        </p>
      ) : null}
      {!layout ? null : (
        <div className="dossier-guild-timeline-frame" ref={frameRef}>
          <div
            aria-label="Guild history timeline, scrolls horizontally"
            className="dossier-guild-timeline-scroll"
            onScroll={onScroll}
            ref={scrollRef}
            role="region"
            tabIndex={0}
          >
            <div
              className="dossier-guild-timeline"
              style={{ width: `${layout.width}px`, height: `${height}px` }}
            >
              <svg
                aria-label="Guild history bars"
                height={height}
                role="group"
                onMouseLeave={() => setTooltip(null)}
                viewBox={`0 0 ${layout.width} ${height}`}
                width={layout.width}
              >
                {bands.map((band) => {
                  const x = layout.x(band.from);
                  return (
                    <rect
                      aria-hidden="true"
                      className={
                        band.shaded
                          ? "dossier-guild-timeline-band dossier-guild-timeline-band--shaded"
                          : "dossier-guild-timeline-band"
                      }
                      height={height - AXIS_HEIGHT + 4}
                      key={band.tier.startsOn}
                      onMouseEnter={(event) =>
                        showTooltip(
                          [
                            `Tier: ${band.tier.name}`,
                            `Opened ${formatDay(band.tier.startsOn)}`
                          ],
                          // Beside the pointer: a band can be wider than the
                          // view, so its start may be scrolled out of sight.
                          event.clientX -
                            (event.currentTarget.ownerSVGElement?.getBoundingClientRect()
                              .left ?? 0) +
                            8,
                          TOP
                        )
                      }
                      width={layout.x(band.to) - x}
                      x={x}
                      y={0}
                    />
                  );
                })}
                {visibleTiers.map((tier) => {
                  const x = layout.x(tier.startsOn);
                  return (
                    <line
                      aria-hidden="true"
                      className="dossier-guild-timeline-tier"
                      key={tier.startsOn}
                      x1={x}
                      x2={x}
                      y1={0}
                      y2={height - AXIS_HEIGHT + 4}
                    />
                  );
                })}
                {years.map((year) => {
                  const x = layout.x(`${year}-01-01`);
                  return (
                    <g
                      aria-hidden="true"
                      className="dossier-guild-timeline-year"
                      key={year}
                    >
                      <line
                        x1={x}
                        x2={x}
                        y1={height - AXIS_HEIGHT + 2}
                        y2={height - AXIS_HEIGHT + 8}
                      />
                      <text x={x + 4} y={height - 4}>
                        {year}
                      </text>
                    </g>
                  );
                })}
                {layout.bars.map((bar, index) => {
                  const y = laneY(bar.lane) + (LANE_HEIGHT - BAR_HEIGHT) / 2;
                  const lines = barTooltipLines(bar);
                  const id = `${bar.guildId}-${bar.firstNight}`;
                  return (
                    <g
                      aria-label={describeBar(bar).join(". ")}
                      className="dossier-guild-timeline-bar"
                      key={id}
                      onBlur={() => setTooltip(null)}
                      onFocus={() =>
                        showTooltip(lines, bar.x, y + BAR_HEIGHT + 4, true)
                      }
                      onMouseEnter={() =>
                        showTooltip(lines, bar.x, y + BAR_HEIGHT + 4)
                      }
                      tabIndex={0}
                      {...menuTrigger(
                        `bar-${id}`,
                        guildMenu(bar.guild),
                        bar.x,
                        bar.x + bar.width,
                        y + BAR_HEIGHT + 4
                      )}
                    >
                      <rect
                        fill={colours.get(bar.guildId)}
                        height={BAR_HEIGHT}
                        rx={3}
                        width={bar.width}
                        x={bar.x}
                        y={y}
                      />
                      {bar.label ? (
                        <>
                          <clipPath id={`${clipPrefix}-${index}`}>
                            <rect
                              height={BAR_HEIGHT}
                              width={bar.width}
                              x={bar.x}
                              y={y}
                            />
                          </clipPath>
                          <text
                            aria-hidden="true"
                            className="dossier-guild-timeline-label"
                            clipPath={`url(#${clipPrefix}-${index})`}
                            x={bar.x + 6}
                            y={y + 14}
                          >
                            {bar.label}
                          </text>
                        </>
                      ) : null}
                    </g>
                  );
                })}
                {rings.map(({ guildId, guild, count, lane, labelled }) => {
                  const x = layout.x(today) + 10;
                  const cy = laneY(lane) + LANE_HEIGHT / 2;
                  const lines = [
                    `${guild.name} today`,
                    `${plural(count, "character")} in the latest snapshot`
                  ];
                  return (
                    <g
                      aria-label={lines.join(". ")}
                      className="dossier-guild-timeline-current"
                      key={guildId}
                      onBlur={() => setTooltip(null)}
                      onFocus={() => showTooltip(lines, x - 120, cy + 12, true)}
                      onMouseEnter={() => showTooltip(lines, x - 120, cy + 12)}
                      tabIndex={0}
                      {...menuTrigger(
                        `ring-${guildId}`,
                        guildMenu(guild),
                        x - 5,
                        x + 5,
                        cy + 12
                      )}
                    >
                      <circle
                        cx={x}
                        cy={cy}
                        r={5}
                        stroke={colours.get(guildId)}
                      />
                      {labelled ? (
                        <text
                          aria-hidden="true"
                          className="dossier-guild-timeline-ring-label"
                          textAnchor="end"
                          x={x - 10}
                          y={cy + 4}
                        >
                          {guild.name}
                        </text>
                      ) : null}
                    </g>
                  );
                })}
                {skullLane === null
                  ? null
                  : marks.map((mark) => {
                      // Centred on its night, as a bar covers its nights.
                      const x =
                        (layout.x(mark.date) + layout.x(nextDay(mark.date))) /
                        2;
                      const cy = laneY(skullLane) + LANE_HEIGHT / 2;
                      const lines = killedWithTooltipLines(mark);
                      return (
                        <g
                          aria-label={killedWithLabel(mark)}
                          className="dossier-guild-timeline-killed-with"
                          key={mark.date}
                          onBlur={() => setTooltip(null)}
                          onFocus={() =>
                            showTooltip(lines, x - 8, cy + 12, true)
                          }
                          onMouseEnter={() =>
                            showTooltip(lines, x - 8, cy + 12)
                          }
                          tabIndex={0}
                          // A skull with a Raider.IO log to give opens it
                          // as a bar opens its guild, since a tooltip is
                          // never clickable (#926); one without is an image.
                          {...(linkedKills(mark).length > 0
                            ? menuTrigger(
                                `skull-${mark.date}`,
                                killedWithMenu(mark),
                                x - 6,
                                x + 6,
                                cy + 12
                              )
                            : { role: "img" })}
                        >
                          <SkullIcon x={x} y={cy} />
                        </g>
                      );
                    })}
              </svg>
            </div>
          </div>
          {tooltip ? (
            <div
              aria-hidden="true"
              className={
                tooltipBelow
                  ? "dossier-guild-timeline-tooltip dossier-guild-timeline-tooltip--below"
                  : "dossier-guild-timeline-tooltip"
              }
              ref={tooltipRef}
              style={
                tooltipBelow
                  ? { left: `${tooltip.x}px`, top: `${tooltip.y}px` }
                  : { left: `${tooltip.x}px` }
              }
            >
              {tooltip.lines.map((line, index) =>
                index === 0 ? (
                  <strong key={index}>{line}</strong>
                ) : (
                  <span key={index}>{line}</span>
                )
              )}
            </div>
          ) : null}
          {menu ? (
            <div
              aria-label={menu.label}
              className="dossier-character-menu-items dossier-guild-timeline-menu"
              onKeyDown={(event) => {
                if (event.key === "Escape" || event.key === "Tab") {
                  if (event.key === "Escape") event.preventDefault();
                  event.stopPropagation();
                  closeMenu(true);
                  return;
                }
                if (moveMenuFocus(menuRef.current, event.key))
                  event.preventDefault();
              }}
              ref={menuRef}
              role="menu"
              style={{ left: `${menu.x}px`, top: `${menu.y}px` }}
            >
              {menu.items.map((item) => (
                <a
                  aria-label={item.label}
                  className="dossier-character-menu-item dossier-guild-timeline-menu-item"
                  href={item.href}
                  key={item.key}
                  // Enter on a link is a click with no pointer, detail 0,
                  // and returns focus to the bar as Escape does.
                  onClick={(event) => closeMenu(event.detail === 0)}
                  rel="noopener noreferrer"
                  role="menuitem"
                  target="_blank"
                >
                  <UpstreamIcon source={item.source} />
                  {item.text}
                </a>
              ))}
            </div>
          ) : null}
        </div>
      )}
    </section>
  );
});
