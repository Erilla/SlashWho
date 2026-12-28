"use client";

import type { DossierCharacter } from "@slashwho/contracts";
import { safeApiErrorCheck } from "@slashwho/contracts/client";
import type { CharacterKey } from "@slashwho/domain/character-key";
import { canonicalCharacterId } from "@slashwho/domain/deduplicate";
import { useEffect, useRef, useState } from "react";

import { dossierApiPath } from "../lib/dossier-api";
import { refusalMessage } from "../lib/refusal-message";
import { closeDialog, openDialog, supportsModalDialog } from "./modal-dialog";
import { HistoricAliasDialog } from "./historic-alias-dialog";

const unreachableMessage =
  "The character could not be updated. Please check your connection.";
const failedMessage = "The character could not be updated.";

type Status =
  Readonly<{ kind: "idle" }> | Readonly<{ kind: "error"; message: string }>;

/** What a row action did, so the dossier can announce it in its own words. */
export type ConnectedCharacterChange = Readonly<{
  key: CharacterKey;
  displayName: string;
  kind:
    | "excluded"
    | "included"
    | "removed"
    | "rejected"
    | "alias_added"
    | "alias_removed";
}>;

export type DossierCharacterMenuProps = Readonly<{
  character: DossierCharacter;
  root: CharacterKey;
  /** Reports a change so the dossier can refresh and announce it. */
  onChanged?: (change: ConnectedCharacterChange) => void;
}>;

/**
 * The per-character actions a reviewer has over a manually added character:
 * excluding it from the evidence, restoring it, and unlinking it for good.
 * Source-discovered characters have no such actions, so the connected list
 * renders this only for a manual link.
 */
export function DossierCharacterMenu({
  character,
  onChanged,
  root
}: DossierCharacterMenuProps) {
  const [open, setOpen] = useState(false);
  // Which destructive action the dialog is confirming, if any.
  const [confirming, setConfirming] = useState<"remove" | "reject" | null>(
    null
  );
  const [linkingAlias, setLinkingAlias] = useState(false);
  const [pending, setPending] = useState(false);
  const [status, setStatus] = useState<Status>({ kind: "idle" });
  const triggerRef = useRef<HTMLButtonElement>(null);
  const menuRef = useRef<HTMLDivElement>(null);
  const dialogRef = useRef<HTMLDialogElement>(null);
  const firstItemRef = useRef<HTMLButtonElement>(null);
  const titleId = `dossier-character-remove-${character.key.region}-${character.key.realm}-${character.key.name}`;

  // A menu left open behind a click elsewhere hides the rest of the row, so
  // anything outside it closes it. Focus stays where the viewer put it.
  useEffect(() => {
    if (!open) return;

    const closeOnOutsidePointer = (event: PointerEvent) => {
      const target = event.target;
      if (!(target instanceof Node)) return;
      if (menuRef.current?.contains(target)) return;
      if (triggerRef.current?.contains(target)) return;
      setOpen(false);
    };

    document.addEventListener("pointerdown", closeOnOutsidePointer);
    return () =>
      document.removeEventListener("pointerdown", closeOnOutsidePointer);
  }, [open]);

  useEffect(() => {
    if (open) firstItemRef.current?.focus();
  }, [open]);

  useEffect(() => {
    const dialog = dialogRef.current;
    if (!dialog || !confirming) return;

    openDialog(dialog);

    return () => {
      if (dialog.open) closeDialog(dialog);
    };
  }, [confirming]);

  function dismiss() {
    setOpen(false);
    setConfirming(null);
    setLinkingAlias(false);
    triggerRef.current?.focus();
  }

  async function removeAlias(alias: CharacterKey) {
    setPending(true);
    setStatus({ kind: "idle" });
    try {
      const response = await fetch(dossierApiPath(root, "historic-aliases"), {
        method: "DELETE",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          character: character.key,
          name: alias.name,
          realm: alias.realm
        })
      });
      if (!response.ok) {
        const parsed = safeApiErrorCheck.safeParse(
          await response.json().catch(() => null)
        );
        setStatus({
          kind: "error",
          message: parsed.success ? parsed.data.error.message : failedMessage
        });
        return;
      }
      dismiss();
      onChanged?.({
        key: character.key,
        displayName: character.displayName,
        kind: "alias_removed"
      });
    } catch {
      setStatus({ kind: "error", message: unreachableMessage });
    } finally {
      setPending(false);
    }
  }

  async function send(
    method: "PATCH" | "DELETE" | "POST",
    body: Record<string, unknown>,
    change: ConnectedCharacterChange["kind"],
    path:
      | "connected-characters"
      | "connected-characters/rejections" = "connected-characters"
  ) {
    setPending(true);
    setStatus({ kind: "idle" });
    try {
      const response = await fetch(dossierApiPath(root, ...path.split("/")), {
        method,
        headers: { "content-type": "application/json" },
        body: JSON.stringify(body)
      });
      const responseBody: unknown = await response.json().catch(() => null);
      if (!response.ok) {
        setStatus({
          kind: "error",
          message: refusalMessage(response, responseBody, failedMessage)
        });
        return;
      }
      setConfirming(null);
      setOpen(false);
      onChanged?.({
        key: character.key,
        displayName: character.displayName,
        kind: change
      });
    } catch {
      setStatus({ kind: "error", message: unreachableMessage });
    } finally {
      setPending(false);
    }
  }

  return (
    <div className="dossier-character-menu">
      <button
        aria-expanded={open}
        aria-haspopup="menu"
        aria-label={`Actions for ${character.displayName}`}
        className="dossier-character-menu-trigger"
        onClick={() => {
          setStatus({ kind: "idle" });
          setOpen((wasOpen) => !wasOpen);
        }}
        ref={triggerRef}
        type="button"
      >
        <svg aria-hidden="true" viewBox="0 0 24 24">
          <circle cx="12" cy="5" r="1.75" />
          <circle cx="12" cy="12" r="1.75" />
          <circle cx="12" cy="19" r="1.75" />
        </svg>
      </button>
      {open ? (
        <div
          className="dossier-character-menu-items"
          onKeyDown={(event) => {
            if (event.key === "Escape") {
              event.stopPropagation();
              dismiss();
              return;
            }
            if (!["ArrowDown", "ArrowUp", "Home", "End"].includes(event.key))
              return;
            const items = Array.from(
              menuRef.current?.querySelectorAll<HTMLButtonElement>(
                '[role="menuitem"]:not(:disabled)'
              ) ?? []
            );
            if (items.length === 0) return;
            event.preventDefault();
            const index = items.indexOf(
              document.activeElement as HTMLButtonElement
            );
            const next =
              event.key === "Home"
                ? 0
                : event.key === "End"
                  ? items.length - 1
                  : event.key === "ArrowDown"
                    ? (index + 1) % items.length
                    : (index - 1 + items.length) % items.length;
            items[next]?.focus();
          }}
          ref={menuRef}
          role="menu"
        >
          {canonicalCharacterId(character.key) !==
          canonicalCharacterId(root) ? (
            <button
              className="dossier-character-menu-item"
              disabled={pending}
              onClick={() =>
                void send(
                  "PATCH",
                  {
                    characterUrl: character.raiderIoUrl,
                    excluded: character.excluded !== true
                  },
                  character.excluded ? "included" : "excluded"
                )
              }
              ref={firstItemRef}
              role="menuitem"
              type="button"
            >
              {character.excluded ? "Include" : "Exclude"}
            </button>
          ) : null}
          <button
            className="dossier-character-menu-item"
            disabled={pending}
            onClick={() => {
              setOpen(false);
              setLinkingAlias(true);
            }}
            ref={
              canonicalCharacterId(character.key) === canonicalCharacterId(root)
                ? firstItemRef
                : undefined
            }
            role="menuitem"
            type="button"
          >
            Link historic alias…
          </button>
          {(character.historicAliases ?? []).map((alias) => (
            <button
              className="dossier-character-menu-item"
              disabled={pending}
              key={`${alias.region}/${alias.realm}/${alias.name}`}
              onClick={() => void removeAlias(alias)}
              role="menuitem"
              type="button"
            >
              Remove historic alias {alias.name}-{alias.realm}
            </button>
          ))}
          {canonicalCharacterId(character.key) !== canonicalCharacterId(root) &&
          (character.hasManualConnection ??
            character.source === "manually_added") ? (
            <button
              className="dossier-character-menu-item dossier-character-menu-item--destructive"
              disabled={pending}
              onClick={() => setConfirming("remove")}
              role="menuitem"
              type="button"
            >
              Remove…
            </button>
          ) : null}
          {canonicalCharacterId(character.key) !==
          canonicalCharacterId(root) ? (
            <button
              className="dossier-character-menu-item dossier-character-menu-item--destructive"
              disabled={pending}
              onClick={() => setConfirming("reject")}
              role="menuitem"
              type="button"
            >
              Not the same person…
            </button>
          ) : null}
        </div>
      ) : null}
      {status.kind === "error" ? (
        <p className="form-error dossier-character-menu-error" role="alert">
          {status.message}
        </p>
      ) : null}
      {confirming ? (
        <dialog
          aria-labelledby={titleId}
          className="dossier-character-remove-dialog"
          onCancel={(event) => {
            event.preventDefault();
            dismiss();
          }}
          onKeyDown={(event) => {
            // Only the fallback path needs this; showModal raises cancel itself.
            const dialog = dialogRef.current;
            if (
              event.key !== "Escape" ||
              !dialog ||
              supportsModalDialog(dialog)
            ) {
              return;
            }
            event.preventDefault();
            dismiss();
          }}
          ref={dialogRef}
        >
          {confirming === "reject" ? (
            <>
              <h2 className="section-heading" id={titleId}>
                {character.displayName} is not the same person
              </h2>
              <p>
                Separate {character.displayName} (
                {character.key.region.toUpperCase()} · {character.key.realm})
                from this dossier? Characters linked only through{" "}
                {character.displayName} leave with it. You can undo this from
                this dossier.
              </p>
            </>
          ) : (
            <>
              <h2 className="section-heading" id={titleId}>
                Remove the manual connection to {character.displayName}
              </h2>
              <p>
                Remove the manual connection to {character.displayName} (
                {character.key.region.toUpperCase()} · {character.key.realm})?
                {character.source !== "manually_added"
                  ? " This character stays in the dossier through its provider link."
                  : " The character can be added again."}
              </p>
            </>
          )}
          <div className="dossier-character-add-actions">
            <button
              className="search-button"
              disabled={pending}
              onClick={dismiss}
              type="button"
            >
              Cancel
            </button>
            <button
              className="search-button"
              disabled={pending}
              onClick={() =>
                confirming === "reject"
                  ? void send(
                      "POST",
                      { characterUrl: character.raiderIoUrl },
                      "rejected",
                      "connected-characters/rejections"
                    )
                  : void send(
                      "DELETE",
                      { characterUrl: character.raiderIoUrl },
                      "removed"
                    )
              }
              type="button"
            >
              {confirming === "reject"
                ? pending
                  ? "Separating…"
                  : "Not the same person"
                : pending
                  ? "Removing…"
                  : "Remove character"}
            </button>
          </div>
        </dialog>
      ) : null}
      <HistoricAliasDialog
        character={character}
        root={root}
        open={linkingAlias}
        onClose={() => {
          setLinkingAlias(false);
          triggerRef.current?.focus();
        }}
        onAdded={() =>
          onChanged?.({
            key: character.key,
            displayName: character.displayName,
            kind: "alias_added"
          })
        }
      />
    </div>
  );
}
