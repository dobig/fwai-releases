// fwai: something that is only said once it has lasted: a question's card can follow a moment later.
import { useEffect, useState } from "react";

export function useLasting(what: string | null, afterMs: number): boolean {
  const [lasted, setLasted] = useState<string | null>(null);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- a timer that starts over with each new thing to say
  useEffect(() => {
    if (what === null) return;
    const timer = setTimeout(() => setLasted(what), afterMs);
    return () => {
      clearTimeout(timer);
      setLasted(null);
    };
  }, [what, afterMs]);
  return what !== null && lasted === what;
}
