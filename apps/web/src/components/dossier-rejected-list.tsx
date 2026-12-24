"use client";

import type { ApplicantDossier } from "@slashwho/contracts";
import type { CharacterKey } from "@slashwho/domain/character-key";
import { useState } from "react";

import { dossierApiPath } from "../lib/dossier-api";
import { refusalMessage } from "../lib/refusal-message";

type Rejected = NonNullable<ApplicantDossier["rejected"]>[number];

/** `Name (EU · realm)`, read from the Raider.IO URL, so two same-name characters differ. */
function labelOf(entry: Rejected): string {
  const [, region, realm] =
    /\/characters\/([^/]+)\/([^/]+)\//.exec(
      new URL(entry.characterUrl).pathname
    ) ?? [];
  return region && realm
    ? `${entry.displayName} (${region.toUpperCase()} · ${decodeURIComponent(realm)})`
    : entry.displayName;
}

export type DossierRejectedListProps = Readonly<{
  rejected: readonly Rejected[];
  root: CharacterKey;
  /** Called once an undo has committed, so the page can refresh and say so. */
  onUndone?: (displayName: string) => void;
}>;

/**
 * The characters "Not the same person" separated from this dossier, each
 * with its undo (#903). Shown on the page the rejection was made from only.
 */
export function DossierRejectedList({
  rejected,
  root,
  onUndone
}: DossierRejectedListProps) {
  const [pending, setPending] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  if (rejected.length === 0) return null;

  async function undo(entry: Rejected) {
    setPending(entry.characterUrl);
    setError(null);
    try {
      const response = await fetch(
        dossierApiPath(root, "connected-characters", "rejections"),
        {
          method: "DELETE",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ characterUrl: entry.characterUrl })
        }
      );
      const body: unknown = await response.json().catch(() => null);
      if (!response.ok) {
        setError(
          refusalMessage(response, body, "The rejection could not be undone.")
        );
        return;
      }
      onUndone?.(entry.displayName);
    } catch {
      setError(
        "The rejection could not be undone. Please check your connection."
      );
    } finally {
      setPending(null);
    }
  }

  return (
    <section
      aria-labelledby="dossier-rejected-heading"
      className="dossier-rejected"
    >
      <h2 className="section-heading" id="dossier-rejected-heading">
        Not the same person
      </h2>
      <ul className="dossier-rejected-list">
        {rejected.map((entry) => (
          <li className="dossier-rejected-item" key={entry.characterUrl}>
            <span>{labelOf(entry)}</span>
            <button
              aria-label={`Undo: ${labelOf(entry)} is not the same person`}
              className="search-button"
              disabled={pending !== null}
              onClick={() => void undo(entry)}
              type="button"
            >
              {pending === entry.characterUrl ? "Undoing…" : "Undo"}
            </button>
          </li>
        ))}
      </ul>
      {error ? (
        <p className="form-error" role="alert">
          {error}
        </p>
      ) : null}
    </section>
  );
}
