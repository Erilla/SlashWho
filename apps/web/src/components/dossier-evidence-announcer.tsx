"use client";

import type { ApplicantDossier } from "@slashwho/contracts";
import { canonicalCharacterId } from "@slashwho/domain/deduplicate";
import {
  useEffect,
  useImperativeHandle,
  useRef,
  useState,
  type Ref
} from "react";

export type DossierEvidenceAnnouncerHandle = Readonly<{
  /** Empties the region, so the same outcome is announced again after it. */
  clear: () => void;
}>;

function evidenceStatesByCharacter(value: ApplicantDossier | null) {
  return new Map(
    (value?.characters ?? [])
      .filter((character) => !character.excluded)
      .map((character) => [
        canonicalCharacterId(character.key),
        { name: character.displayName, state: character.evidenceState }
      ])
  );
}

function evidenceAnnouncement(
  previous: ApplicantDossier,
  next: ApplicantDossier | null
): string | null {
  const before = evidenceStatesByCharacter(previous);
  const announcements: string[] = [];
  for (const [key, current] of evidenceStatesByCharacter(next)) {
    if (
      (current.state !== "partial" && current.state !== "complete") ||
      before.get(key)?.state === current.state
    )
      continue;
    announcements.push(
      `${current.name} evidence collection is ${current.state}.`
    );
  }
  return announcements.length === 0 ? null : announcements.join(" ");
}

function evidenceStatesChanged(
  previous: ApplicantDossier,
  next: ApplicantDossier | null
): boolean {
  const before = evidenceStatesByCharacter(previous);
  const after = evidenceStatesByCharacter(next);
  if (before.size !== after.size) return true;
  for (const [key, current] of after) {
    if (before.get(key)?.state !== current.state) return true;
  }
  return false;
}

/**
 * The page's one live region for evidence collection (#575). It holds its own
 * text, so an announcement renders this and not the dossier (#831).
 */
export function DossierEvidenceAnnouncer({
  dossier,
  ref
}: Readonly<{
  dossier: ApplicantDossier | null;
  ref?: Ref<DossierEvidenceAnnouncerHandle>;
}>) {
  const [announcement, setAnnouncement] = useState("");
  const previousDossier = useRef(dossier);

  useImperativeHandle(ref, () => ({ clear: () => setAnnouncement("") }), []);

  useEffect(() => {
    const previous = previousDossier.current;
    previousDossier.current = dossier;
    // The first dossier shown is what later ones are compared with. Nothing
    // in it has changed, so there is nothing to announce.
    if (!previous) return;
    const next = evidenceAnnouncement(previous, dossier);
    if (next) setAnnouncement(next);
    else if (evidenceStatesChanged(previous, dossier)) setAnnouncement("");
  }, [dossier]);

  return (
    <p
      className="visually-hidden"
      role="status"
      aria-live="polite"
      aria-label={announcement || "Evidence collection updates"}
    >
      {announcement}
    </p>
  );
}
