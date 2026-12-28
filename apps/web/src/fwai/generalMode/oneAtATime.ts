// fwai: general mode's set-up after a new sign-in runs in one window at a time.

/** Held while a window's automatic sign-in turns the Gateway on. */
export const GATEWAY_LOCK = "fwai:auto-gateway";

/**
 * Runs `task` after every earlier one of that name, in any window. Without Web Locks (insecure
 * origins, or a refused request) it runs directly.
 */
export async function oneAtATime(name: string, task: () => Promise<void>): Promise<void> {
  let started = false;
  const start = () => {
    started = true;
    return task();
  };
  try {
    await navigator.locks.request(name, start);
  } catch (cause) {
    if (started) throw cause;
    await start();
  }
}

/**
 * Calls of the result run `pass` one at a time: a pass can take long, and what happens meanwhile
 * asks for one more, not one each. Once `isStopped`, no further pass starts.
 */
export function coalesced(pass: () => Promise<void>, isStopped: () => boolean): () => void {
  let running = false;
  let again = false;
  const run = async () => {
    running = true;
    while (again && !isStopped()) {
      again = false;
      try {
        await pass();
      } catch (cause) {
        console.warn("fwai: could not set up fwai Gateway.", cause);
      }
    }
    running = false;
  };
  return () => {
    again = true;
    if (!running) void run();
  };
}
