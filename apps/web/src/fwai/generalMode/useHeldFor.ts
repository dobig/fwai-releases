import { useEffect, useState } from "react";

/** True once `key` has stayed the same for `ms`; a new key starts over. */
export function useHeldFor(key: string, ms: number): boolean {
  const [held, setHeld] = useState({ key, done: false });
  if (held.key !== key) setHeld({ key, done: false });
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- a timer: the wording changes once the state has stood a while.
  useEffect(() => {
    if (held.done) return;
    const timer = setTimeout(
      () => setHeld((current) => (current.key === key ? { key, done: true } : current)),
      ms,
    );
    return () => clearTimeout(timer);
  }, [key, ms, held.done]);
  return held.key === key && held.done;
}
