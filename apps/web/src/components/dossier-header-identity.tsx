"use client";

import type { CharacterKey } from "@slashwho/contracts";
import { useEffect, useState, type RefObject } from "react";
import { createPortal } from "react-dom";

import { DossierCharacterName } from "./dossier-character-name";
import { headerIdentitySlotId } from "./site-header";

/**
 * Names the character in the site header while the page's own heading is out of
 * view. It watches the heading itself, so crossing the viewport edge renders
 * only this badge and not the dossier (#831).
 */
export function DossierHeaderIdentity({
  headingRef,
  identity
}: Readonly<{
  headingRef: RefObject<HTMLElement | null>;
  identity: CharacterKey;
}>) {
  // The header's slot while the badge is shown in it, otherwise null.
  const [slot, setSlot] = useState<HTMLElement | null>(null);

  useEffect(() => {
    const heading = headingRef.current;
    if (!heading || typeof IntersectionObserver === "undefined") return;
    const observer = new IntersectionObserver(([entry]) => {
      setSlot(
        (entry?.isIntersecting ?? true)
          ? null
          : document.getElementById(headerIdentitySlotId)
      );
    });
    observer.observe(heading);
    return () => observer.disconnect();
  }, [headingRef]);

  // The header owns this slot, so the identity is laid out by the header grid
  // instead of floating over whatever the header happens to hold. A group, not
  // a live region: it appears on scroll, which is nothing to announce.
  return slot
    ? createPortal(
        <div
          className="dossier-header-identity"
          role="group"
          aria-label="Current character"
        >
          <span className="dossier-character-name-line">
            <DossierCharacterName character={identity} showGuild />
          </span>
          <span>
            {identity.region.toUpperCase()} · {identity.realm}
          </span>
        </div>,
        slot
      )
    : null;
}
