/**
 * Runs a job repeatedly, never overlapping itself, until stopped.
 * `stop()` waits for a running job so the database is not closed underneath it.
 */

export type RetryLoop = { stop(): Promise<void> };

export function startRetryLoop(
  job: () => Promise<unknown>,
  options: { intervalMs: number; onError: (error: unknown) => void },
): RetryLoop {
  let stopped = false;
  let timer: NodeJS.Timeout | undefined;
  let running: Promise<void> = Promise.resolve();

  const run = async () => {
    try {
      await job();
    } catch (error) {
      options.onError(error);
    }
    if (!stopped) schedule(options.intervalMs);
  };

  const schedule = (delayMs: number) => {
    timer = setTimeout(() => {
      running = run();
    }, delayMs);
  };

  schedule(0); // whatever was left over from before the restart comes first

  return {
    stop: async () => {
      stopped = true;
      clearTimeout(timer);
      await running;
    },
  };
}
