"use client";

import { useEffect } from "react";

import { syncSavedKeysCookie } from "../lib/api-credentials";

/**
 * Tells the server, on each dossier visit, whether this browser has saved
 * keys (#1068). Browsers expire a cookie set by a script, some within a week,
 * so it is renewed rather than only set when the keys are saved.
 */
export function SavedKeysNote() {
  useEffect(syncSavedKeysCookie, []);
  return null;
}
