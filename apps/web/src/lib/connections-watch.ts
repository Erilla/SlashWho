import { createBackoff } from "./use-authoritative-poll";

/**
 * When a dossier whose linked characters are still being found is next read in
 * full (#796). It keeps no timer of its own: the page's one poll asks whether
 * the read is due, and shortens its own wait to meet it.
 */
export function createConnectionsWatch(
  now: () => number = () => performance.now()
) {
  let backoff = createBackoff();
  let dueAt: number | undefined;

  return {
    /** A full read landed, whoever made it. */
    shown(pending: boolean): void {
      if (pending) {
        dueAt = now() + backoff.next();
        return;
      }
      dueAt = undefined;
      backoff = createBackoff();
    },
    due(): boolean {
      return dueAt !== undefined && now() >= dueAt;
    },
    /** `delayMs`, cut short when the next full read is due before it ends. */
    within(delayMs: number): number {
      return dueAt === undefined
        ? delayMs
        : Math.min(delayMs, Math.max(0, dueAt - now()));
    }
  };
}
