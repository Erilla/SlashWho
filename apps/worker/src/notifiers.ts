import {
  logFailure,
  type DiscoveryLogger,
  type DiscoveryRunNotifier,
  type EvidenceRunNotifier,
  type FingerprintAlertNotifier
} from "@slashwho/application";

import type { AnnouncementQueue } from "./announcement-queue";
import type { NewApplicant } from "./applicant-watcher";
import type { WorkerConfig } from "./config";
import { postWebhook } from "./webhook";

export type NotifierOptions = {
  logger?: DiscoveryLogger | undefined;
  fetch?: typeof globalThis.fetch;
  timeoutMs?: number;
  /** Throw on a failed delivery, for a queued alert that must retry. */
  throwOnFailure?: boolean;
};

/**
 * Announces each discovery run to a chat webhook. Discord rejects any body
 * without `content`, `embeds` or `file`, so the run is rendered as a message
 * rather than posted as the raw record. Delivery is best effort and happens
 * on `announcements`, in the background: the channel is a convenience for
 * whoever is watching, never a dependency of the run, so the run never waits
 * for it (#875).
 */
export function createDiscoveryRunNotifier(
  config: WorkerConfig,
  announcements: AnnouncementQueue
): DiscoveryRunNotifier {
  return {
    started(run) {
      if (!config.discoveryWebhookUrl) return;
      const content = `🔍 Discovery run started — **${run.name}** (${run.region}/${run.realm}) · attempt ${run.attempt} · run \`${run.runId}\``;
      announcements.enqueue(config.discoveryWebhookUrl, {
        body: { content },
        failureRecord: { event: "discovery_announcement_delivery_failed" },
        deliveredRecord: { event: "discovery_announcement_delivered" }
      });
    }
  };
}

/**
 * Announces each evidence run to the same chat webhook as discovery, at its
 * start and again on its outcome. Evidence runs spend the Warcraft Logs
 * allowance, so `limitationCode`, `parseLimitationCode` and the points spent
 * are what the message exists to carry.
 *
 * Delivery is best effort and in the background throughout, exactly as it is
 * for a discovery run: the run never waits for the channel (#875).
 */
export function createEvidenceRunNotifier(
  config: WorkerConfig,
  announcements: AnnouncementQueue
): EvidenceRunNotifier {
  function post(content: string): void {
    if (!config.discoveryWebhookUrl) return;
    announcements.enqueue(config.discoveryWebhookUrl, {
      body: { content },
      failureRecord: { event: "evidence_announcement_delivery_failed" },
      deliveredRecord: { event: "evidence_announcement_delivered" }
    });
  }

  return {
    started(run) {
      post(
        `🧾 Evidence run started — **${run.name}** (${run.region}/${run.realm}) · attempt ${run.attempt} · run \`${run.runId}\``
      );
    },
    finished(run) {
      // Only what is actually known: a run with no limitation and no readable
      // allowance announces its outcome and nothing more.
      const limitations = [run.limitationCode, run.parseLimitationCode].filter(
        (code): code is string => Boolean(code)
      );
      const details = [
        ...(limitations.length > 0 ? [limitations.join(" / ")] : []),
        ...(run.pointsSpent === null ? [] : [`${run.pointsSpent} points`])
      ];
      const icon = run.outcome === "complete" ? "✅" : "⚠️";
      post(
        [
          `${icon} Evidence run ${run.outcome} — **${run.name}** (${run.region}/${run.realm})`,
          ...details,
          `run \`${run.runId}\``
        ].join(" · ")
      );
    }
  };
}

export function createFingerprintAlertNotifier(
  config: WorkerConfig,
  options: NotifierOptions = {}
): FingerprintAlertNotifier {
  const escapeDiscord = (value: string | undefined) =>
    (value?.slice(0, 200) || "—")
      .replace(/\s+/g, " ")
      .replace(/@/g, "@ ")
      .replace(/</g, "< ")
      .replace(/([\\*_`~|>()])/g, "\\$1")
      .replaceAll("[", "\\[")
      .replaceAll("]", "\\]");
  return {
    async notify(alert) {
      if (!config.maintainerAlertWebhookUrl) return;
      const discordWebhook =
        config.maintainerAlertWebhookUrl.startsWith(
          "https://discord.com/api/webhooks/"
        ) ||
        config.maintainerAlertWebhookUrl.startsWith(
          "https://discordapp.com/api/webhooks/"
        );
      const applicant = alert.applicant;
      const details = Object.entries(alert.details)
        .map(([name, count]) => `${name}: ${count}`)
        .join(" · ");
      const content = applicant
        ? [
            `📨 New application — ${details}`,
            `Battletag: ${escapeDiscord(applicant.battletag)}`,
            `Discord ID: ${escapeDiscord(applicant.discordId)}`,
            `Character: ${escapeDiscord(applicant.characterName)}`,
            `Character link: ${applicant.characterUrl}`,
            `Dossier: ${applicant.dossierUrl ?? "pending character resolution"}`,
            ...(applicant.linking
              ? [
                  `Linking: ${
                    applicant.linking === "pending"
                      ? "they'll be linked if they pass the checks"
                      : applicant.linking === "over_cap"
                        ? "too many to link automatically"
                        : "automatic linking is off"
                  }`
                ]
              : [])
          ].join("\n")
        : `${alert.event === "applicant_new_intents" ? "📨" : "⚠️"} ${alert.event} — ${details}`;
      const body = discordWebhook
        ? {
            content,
            allowed_mentions: { parse: [] }
          }
        : alert;
      await postWebhook(config.maintainerAlertWebhookUrl, body, {
        ...options,
        failureRecord: {
          event: "maintainer_alert_delivery_failed",
          alertEvent: alert.event
        },
        deliveredRecord: {
          event: "maintainer_alert_delivered",
          alertEvent: alert.event
        }
      });
    }
  };
}

/** An alert is a best-effort side effect of a committed Sheet observation. */
export async function announceNewApplicantIntents(
  poll: {
    baseline: boolean;
    created: number;
    newApplicants?: NewApplicant[];
  },
  notifier?: FingerprintAlertNotifier,
  logger?: DiscoveryLogger,
  dossierBaseUrl?: string
): Promise<void> {
  if (poll.baseline) return;
  // A new response alerts once, when first seen, whatever it created: its
  // links may all be deferred. A deferred occurrence admitted later creates an
  // intent but is not a new response, so it alerts nowhere. Only a caller that
  // reports no per-response detail at all gets the count-only fallback.
  if (poll.newApplicants === undefined) {
    if (poll.created === 0) return;
    try {
      await notifier?.notify({
        event: "applicant_new_intents",
        details: { count: poll.created }
      });
    } catch (error) {
      logFailure(logger, { event: "applicant_announcement_failed" }, error);
    }
    return;
  }
  for (const applicant of poll.newApplicants) {
    try {
      const { dossierPath, otherCharacters, linking, ...details } = applicant;
      await notifier?.notify({
        event: "applicant_new_intents",
        details: { count: 1, ...(otherCharacters ? { otherCharacters } : {}) },
        applicant: {
          ...details,
          ...(linking ? { linking } : {}),
          ...(dossierPath && dossierBaseUrl
            ? { dossierUrl: new URL(dossierPath, dossierBaseUrl).toString() }
            : {})
        }
      });
    } catch (error) {
      logFailure(logger, { event: "applicant_announcement_failed" }, error);
    }
  }
}
