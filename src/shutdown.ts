/**
 * Sends what is still buffered when the process is told to stop: spans go out
 * twice a second, so a deploy would lose the last half second of each
 * instance.
 *
 * The process ends as it would without the SDK. On SIGTERM or SIGINT with no
 * other listener, the buffers are sent and the signal is raised again. With
 * one (Nest's enableShutdownHooks, or the application's own), ending the
 * process is its business, and spans are sent as soon as they end until it
 * does. Nest raises the signal again when it is done, which ends here. Code
 * that calls process.exit() itself awaits flushSpans() and flushMetrics()
 * first: nothing can be sent after it.
 */
const SIGNALS = ['SIGTERM', 'SIGINT'] as const;

/** An agent that does not answer holds the process this long, no more. */
const GRACE_MS = 2000;

const flushers: (() => Promise<void>)[] = [];
let stopping = false;

/** @internal True once a signal asked the process to stop. */
export function isStopping(): boolean {
  return stopping;
}

/** @internal Adds a buffer to send before the process ends. */
export function flushOnStop(flush: () => Promise<void>): void {
  flushers.push(flush);
  if (flushers.length > 1) return;
  // First in line, to see the listeners that remove themselves when called.
  for (const signal of SIGNALS) process.prependListener(signal, onSignal);
  // The event loop ran dry: nobody called process.exit().
  process.once('beforeExit', () => void flushAll());
}

async function onSignal(signal: NodeJS.Signals): Promise<void> {
  stopping = true;
  const alone = process.listenerCount(signal) === 1;
  await flushAll();
  if (!alone) return;
  process.off(signal, onSignal);
  process.kill(process.pid, signal);
}

async function flushAll(): Promise<void> {
  let timer: NodeJS.Timeout | undefined;
  const grace = new Promise<void>((resolve) => (timer = setTimeout(resolve, GRACE_MS)));
  await Promise.race([Promise.allSettled(flushers.map((flush) => flush())), grace]);
  clearTimeout(timer);
}
