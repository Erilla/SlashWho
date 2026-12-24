import type { ReactNode } from "react";

// Imported rather than linked by path, so Next serves each mark from a hashed,
// immutable URL that changes only with the artwork.
import raiderIoMark from "../../public/brand/raiderio-mark.png";
import warcraftLogsMark from "../../public/brand/warcraft-logs-mark.png";

type UpstreamIconLinkProps = Readonly<{
  children?: ReactNode;
  evidenceState?: "kill" | "wipe" | undefined;
  href: string;
  label: string;
  source: "raiderio" | "warcraft_logs";
}>;

export function UpstreamIcon({
  evidenceState,
  source
}: Pick<UpstreamIconLinkProps, "evidenceState" | "source">) {
  if (evidenceState) {
    const label = evidenceState === "kill" ? "Kill report" : "Wipe report";
    return (
      <svg
        aria-label={label}
        className={`upstream-link-icon upstream-link-icon--evidence-${evidenceState}`}
        fill="none"
        role="img"
        viewBox="0 0 16 16"
      >
        <title>{label}</title>
        <rect fill="currentColor" height="14" rx="1.5" width="14" x="1" y="1" />
        <path
          d={
            evidenceState === "kill"
              ? "m4.5 8 2.5 2.5 4.5-5"
              : "m5 5 6 6m0-6-6 6"
          }
          stroke="var(--surface)"
          strokeLinecap="square"
          strokeLinejoin="round"
          strokeWidth="2"
        />
      </svg>
    );
  }

  const className = `upstream-link-icon upstream-link-icon--${
    source === "warcraft_logs" ? "warcraft-logs" : source
  }`;

  // Low priority also stops React preloading the marks, which would compete
  // with the page's scripts. The files are 48 px for high-density screens; the
  // size here matches `.upstream-link-icon`.
  return (
    <img
      alt=""
      aria-hidden="true"
      className={className}
      fetchPriority="low"
      height="16"
      src={source === "warcraft_logs" ? warcraftLogsMark.src : raiderIoMark.src}
      width="16"
    />
  );
}

export function UpstreamIconLink({
  children,
  evidenceState,
  href,
  label,
  source
}: UpstreamIconLinkProps) {
  const accessibleLabel = `${label} (opens in a new tab)`;
  return (
    <a
      aria-label={accessibleLabel}
      className={`upstream-icon-link upstream-icon-link--${
        source === "warcraft_logs" ? "warcraft-logs" : source
      }${evidenceState ? ` upstream-icon-link--evidence-${evidenceState}` : ""}${
        children ? " upstream-icon-link--labelled" : ""
      }`}
      href={href}
      rel="noopener noreferrer"
      target="_blank"
      title={accessibleLabel}
    >
      {children}
      <UpstreamIcon evidenceState={evidenceState} source={source} />
    </a>
  );
}
