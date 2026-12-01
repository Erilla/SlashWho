import {
  decryptAccountMail,
  logFailure,
  type StructuredLogger
} from "@slashwho/application";
import type { AccountMailRepository } from "@slashwho/database";
import { type Clock, elapsedMs, monotonicClock } from "./cycle-log";

export type AccountMailConfig = {
  resendApiKey: string;
  accountEmailFrom: string;
  accountCredentialEncryptionKey: Buffer;
};

/**
 * What went wrong with a Resend request, closed so it can be logged: a
 * refusal (with its status), the request's own timeout, the worker's stop
 * aborting it, or anything else on the way.
 */
export type AccountMailFailure =
  "http_status" | "timeout" | "aborted" | "network";

/**
 * Named so a failed tick's `errorName` separates the provider from storage.
 * Its message is always the code; what went wrong is in `failure` and
 * `status`, passed as an object so they are never read as an error code.
 */
export class AccountMailDeliveryError extends Error {
  readonly failure: AccountMailFailure;
  readonly status: number | null;

  constructor(detail: { failure: AccountMailFailure; status?: number }) {
    super("account_mail_delivery_failed");
    this.failure = detail.failure;
    this.status = detail.status ?? null;
  }
}

function deliveryFailure(error: unknown): AccountMailFailure {
  const name = (error as { name?: unknown } | null)?.name;
  if (name === "TimeoutError") return "timeout";
  if (name === "AbortError") return "aborted";
  return "network";
}

/** A failed tick's closed delivery fields; nothing for a storage failure. */
function deliveryFields(error: unknown): Record<string, unknown> {
  if (!(error instanceof AccountMailDeliveryError)) return {};
  return {
    failure: error.failure,
    ...(error.status === null ? {} : { status: error.status })
  };
}

export async function sendResend(
  message: string,
  idempotencyKey: string,
  config: AccountMailConfig,
  fetch: typeof globalThis.fetch = globalThis.fetch,
  signal?: AbortSignal
): Promise<void> {
  let response: Response;
  try {
    response = await fetch("https://api.resend.com/emails", {
      method: "POST",
      headers: {
        Authorization: `Bearer ${config.resendApiKey}`,
        "Idempotency-Key": idempotencyKey,
        "Content-Type": "application/json"
      },
      body: message,
      signal: AbortSignal.any([
        AbortSignal.timeout(10_000),
        ...(signal ? [signal] : [])
      ])
    });
    // Never read or log provider response bodies, including errors.
    await response.body?.cancel();
  } catch (error) {
    throw new AccountMailDeliveryError({ failure: deliveryFailure(error) });
  }
  if (!response.ok) {
    throw new AccountMailDeliveryError({
      failure: "http_status",
      status: response.status
    });
  }
}

export async function dispatchAccountMail(
  repository: AccountMailRepository,
  config: AccountMailConfig,
  options: {
    fetch?: typeof globalThis.fetch;
    at?: Date;
    signal?: AbortSignal;
  } = {}
): Promise<boolean> {
  const row = await repository.claimDue(
    options.at ?? new Date(),
    options.signal
  );
  options.signal?.throwIfAborted();
  if (!row) return false;
  const message = decryptAccountMail(
    row.encryptedMessage,
    config.accountCredentialEncryptionKey
  );
  await sendResend(
    message,
    row.idempotencyKey,
    config,
    options.fetch,
    options.signal
  );
  options.signal?.throwIfAborted();
  await repository.markSent(row.id, options.at ?? new Date(), options.signal);
  return true;
}

export class AccountMailStopTimeoutError extends Error {
  constructor() {
    super("account_mail_stop_timed_out");
  }
}

/** A serial polling loop; durable leases survive worker restarts. */
export function startAccountMailWorker(
  repository: AccountMailRepository,
  config: AccountMailConfig,
  logger?: StructuredLogger,
  options: { clock?: Clock } = {}
): { stop(timeoutMs?: number): Promise<void> } {
  let stopped = false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let pending: Promise<void> = Promise.resolve();
  const controller = new AbortController();
  const clock = options.clock ?? monotonicClock;
  const tick = () => {
    pending = (async () => {
      const startedAt = clock();
      let delivered = false;
      try {
        delivered = await dispatchAccountMail(repository, config, {
          signal: controller.signal
        });
      } catch (error) {
        logFailure(
          logger,
          {
            event: "account_mail_delivery_failed",
            durationMs: elapsedMs(clock, startedAt),
            ...deliveryFields(error)
          },
          error
        );
      }
      // An idle tick claims nothing and recurs every five seconds, so only a
      // tick that sent something earns a record.
      if (delivered) {
        logger?.info({
          event: "account_mail_delivered",
          durationMs: elapsedMs(clock, startedAt)
        });
      }
      if (!stopped) {
        timer = setTimeout(tick, delivered ? 0 : 5_000);
        timer.unref();
      }
    })();
  };
  timer = setTimeout(tick, 0);
  timer.unref();
  return {
    async stop(timeoutMs = 30_000) {
      stopped = true;
      clearTimeout(timer);
      controller.abort();
      let deadline: ReturnType<typeof setTimeout> | undefined;
      try {
        await Promise.race([
          pending,
          new Promise<never>((_resolve, reject) => {
            deadline = setTimeout(
              () => reject(new AccountMailStopTimeoutError()),
              timeoutMs
            );
          })
        ]);
      } finally {
        clearTimeout(deadline);
      }
    }
  };
}
