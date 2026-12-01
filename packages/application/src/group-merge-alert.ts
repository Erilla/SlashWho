import type { CharacterGroupMerge } from "@slashwho/database";
import type { FingerprintAlertNotifier } from "./discovery-job-handler";
import { logFailure, type StructuredLogger } from "./log-levels";

/**
 * A merge that put a rejected pair back in one group ("Not the same person"
 * undone by a later link), whatever the groups' sizes: logged and sent, as
 * counts only, from the stage that made it. The web stage has no webhook, so
 * it enqueues the count and the worker sends it as `notice` (#903).
 */
export async function notifyGroupRejoins(
  notifier: FingerprintAlertNotifier | undefined,
  rejoins: number,
  stage: "publication" | "maintenance" | "notice",
  logger?: { info(value: Record<string, unknown>): void },
  options: {
    /**
     * Rethrow a failed send. The worker's notice job sets it, so pg-boss
     * retries the job rather than completing it with the alert lost.
     */
    rethrow?: boolean;
  } = {}
): Promise<void> {
  if (!(rejoins > 0)) return;
  try {
    logger?.info({ event: "character_groups_rejoined", stage, rejoins });
  } catch {
    /* Best effort. */
  }
  if (!notifier) return;
  try {
    await notifier.notify({
      event: "character_groups_rejoined",
      details: { rejoins }
    });
  } catch (error) {
    if (options.rethrow) throw error;
  }
}

/**
 * A web or bot edit's rejoins, once the edit has committed: logged first, so
 * a rejoin leaves a trace even when the notice cannot be enqueued, then
 * handed to the worker, which has the webhook (#903). A failed enqueue is
 * logged, never thrown: it cannot fail a committed edit.
 */
export async function reportWebRejoins(
  rejoins: number,
  deps: {
    logger?: Pick<StructuredLogger, "info" | "warn"> | undefined;
    queue?:
      { enqueueGroupRejoinNotice?(rejoins: number): Promise<void> } | undefined;
  }
): Promise<void> {
  if (!(rejoins > 0)) return;
  try {
    deps.logger?.info({
      event: "character_groups_rejoined",
      stage: "web",
      rejoins
    });
  } catch {
    /* Logging cannot fail a committed edit. */
  }
  try {
    await deps.queue?.enqueueGroupRejoinNotice?.(rejoins);
  } catch (error) {
    try {
      logFailure(
        deps.logger,
        { event: "character_groups_rejoin_notice_failed" },
        error
      );
    } catch {
      /* An alert cannot fail a committed edit. */
    }
  }
}

/** Called only after recompute transactions commit; alert failures cannot undo publication. */
export async function notifyGroupMerges(
  notifier: FingerprintAlertNotifier | undefined,
  merges: readonly CharacterGroupMerge[]
): Promise<void> {
  if (!notifier) return;
  for (const merge of merges) {
    if (!merge.throughObserved) continue;
    const details: Record<string, number> = { groups: merge.groupSizes.length };
    merge.groupSizes.forEach((size, index) => {
      details[`group${index + 1}Size`] = size;
    });
    for (const source of merge.sources) details[`${source}Present`] = 1;
    try {
      await notifier.notify({ event: "character_groups_merged", details });
    } catch {
      /* Best effort. */
    }
  }
}
