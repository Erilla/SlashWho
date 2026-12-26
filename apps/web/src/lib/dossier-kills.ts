/** Kills from the earliest, so the first is the one a boss leads with. */
export function killsInOrder<
  Shown extends Readonly<{ killedAt: string; reportUrl: string | null }>
>(kills: readonly Shown[]): Shown[] {
  return [...kills].sort(
    (a, b) =>
      a.killedAt.localeCompare(b.killedAt) ||
      (a.reportUrl ?? "").localeCompare(b.reportUrl ?? "")
  );
}
