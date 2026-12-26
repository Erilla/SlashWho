import type { FingerprintReadObserver } from "@slashwho/blizzard";

import type { MeasurementScope } from "./measurement";

/**
 * Splits one fingerprint read's time on the scope (#718): waiting for
 * Blizzard's headers, reading the body, and the parse, its wait for a thread
 * included. A read that fails or is given up on leaves its time in the part it
 * had reached; a part no read reached is left out rather than written as 0.
 *
 * The client reports the stages in turn and holds the read's limiter slot
 * across them, so the three parts add up to what those slots were held for.
 */
export function fingerprintReadParts(
  scope: MeasurementScope,
  monotonic: () => number
): FingerprintReadObserver {
  let part: "Response" | "Body" | "Parse" | undefined;
  let since = 0;
  const enter = (next: typeof part) => {
    const at = monotonic();
    if (part) scope.observe(`blizzardFingerprint${part}Ms`, at - since);
    part = next;
    since = at;
  };
  return {
    sent() {
      scope.increment("blizzardFingerprintRequests");
      enter("Response");
    },
    received: () => enter("Body"),
    parsing() {
      // Settled already: a body nobody is waiting for any more.
      if (!part) return;
      scope.increment("blizzardFingerprintParses");
      enter("Parse");
    },
    queued(pendingParses) {
      if (part)
        scope.observeMax("blizzardFingerprintMaxPendingParses", pendingParses);
    },
    settled: () => enter(undefined)
  };
}
