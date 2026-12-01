/**
 * Runs work whose failure must never fail the job around it -- announcing a
 * run, recording what it cost -- and reports a failure through `onFailure`
 * instead of throwing. The error is handed on so the caller's record can
 * name its cause; log it only through `errorFields` (or `logFailure`), never
 * its message.
 */
export async function bestEffort(
  work: () => unknown,
  onFailure?: (error: unknown) => void
): Promise<void> {
  try {
    await work();
  } catch (error) {
    onFailure?.(error);
  }
}
