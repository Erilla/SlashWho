import {
  applicantDossierSchema,
  type ApplicantDossier
} from "@slashwho/contracts";

import type { DossierSchema } from "./dossier-api";

/**
 * The browser's check of a dossier (#830). The server ran the full contract
 * over the same value before sending it (#828), so running it again on the main
 * thread only delayed the page.
 *
 * It is read off the contract rather than written beside it, so a new part of
 * the dossier is checked here without anyone remembering to. Every part is
 * still visited: all that is required must be there, of the right kind, in a
 * list as long as the contract asks, and every state must be one the page
 * knows, so an unknown evidence state is refused rather than shown as another.
 *
 * What it leaves to the server is the form of a string (URLs, dates, IDs,
 * emptiness) and the range of a number. It also ignores keys the contract does
 * not have, so a page open across a deployment keeps working when the dossier
 * gains a field. A change to what an existing field means therefore needs a new
 * state, not a flag beside it: this page would not see the flag.
 *
 * The value is returned as it came. The full schema returned an equal copy.
 */

type Check = (value: unknown) => boolean;

/** A Zod schema, as far as this file reads one. */
export type Contract = Readonly<{
  def: unknown;
  safeParse(value: unknown): Readonly<{ success: boolean }>;
}>;

/** The parts of a definition it reads, across every kind it knows. */
export type ContractDefinition = Readonly<{
  type: string;
  shape?: Readonly<Record<string, Contract>>;
  element?: Contract;
  innerType?: Contract;
  options?: readonly Contract[];
  discriminator?: string;
  entries?: Readonly<Record<string, unknown>>;
  values?: readonly unknown[];
  checks?: readonly Readonly<{
    _zod: Readonly<{ def: Readonly<{ check: string; minimum?: unknown }> }>;
  }>[];
}>;

export function definitionOf(contract: Contract): ContractDefinition {
  return contract.def as ContractDefinition;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function checkFor(contract: Contract): Check {
  const def = definitionOf(contract);
  if (
    def.type === "string" ||
    def.type === "number" ||
    def.type === "boolean"
  ) {
    const { type } = def;
    return (value) => typeof value === type;
  }
  if (def.values || def.entries) {
    const known = new Set(def.values ?? Object.values(def.entries ?? {}));
    return (value) => known.has(value);
  }
  if (def.type === "nullable" && def.innerType) {
    const inner = checkFor(def.innerType);
    return (value) => value === null || inner(value);
  }
  if (def.type === "optional" && def.innerType) {
    const inner = checkFor(def.innerType);
    return (value) => value === undefined || inner(value);
  }
  if (def.type === "array" && def.element) {
    const element = checkFor(def.element);
    let minimum = 0;
    for (const { _zod } of def.checks ?? [])
      if (_zod.def.check === "min_length") minimum = Number(_zod.def.minimum);
    return (value) =>
      Array.isArray(value) && value.length >= minimum && value.every(element);
  }
  if (def.type === "object" && def.shape) {
    const fields = Object.entries(def.shape).map(
      ([key, field]) => [key, checkFor(field)] as const
    );
    return (value) => {
      if (!isRecord(value)) return false;
      for (const [key, check] of fields) if (!check(value[key])) return false;
      return true;
    };
  }
  if (def.type === "union" && def.discriminator && def.options) {
    const { discriminator } = def;
    const byState = new Map<unknown, Check>();
    for (const option of def.options) {
      const state = definitionOf(option).shape?.[discriminator];
      const check = checkFor(option);
      for (const value of (state && definitionOf(state).values) ?? [])
        byState.set(value, check);
    }
    return (value) =>
      isRecord(value) && (byState.get(value[discriminator])?.(value) ?? false);
  }
  // A kind the dossier does not use yet: slower, but never unchecked.
  return (value) => contract.safeParse(value).success;
}

let check: Check | undefined;

/** Stands in for `applicantDossierSchema` where the browser reads a dossier. */
export const dossierCheck: DossierSchema<ApplicantDossier> = {
  safeParse(value) {
    // Built on first use, so a page that reads no dossier does not pay for it.
    check ??= checkFor(applicantDossierSchema);
    return check(value)
      ? { success: true, data: value as ApplicantDossier }
      : { success: false };
  }
};
