// fwai: a thread counts as viewed only while one of its screens is in front. The native stack keeps
// covered screens mounted: under a task opened from it, the agent's conversation marked each reply as
// seen. The tracker stays mounted the whole time, since mounting it again would count another open.
import { withAgentReply } from "@t3tools/client-runtime/fwai/agent-unread";
import { Atom, type AtomRegistry } from "effect/reactivity";

/** How many of the thread's screens are in front; kept alive so a release still meets its focus. */
const screensInFront = Atom.family((_key: string) => Atom.make(0).pipe(Atom.keepAlive));

/** Puts a screen of the thread in front until the returned release. */
export function showInFront(registry: AtomRegistry.AtomRegistry, key: string) {
  registry.update(screensInFront(key), (count) => count + 1);
  return () => registry.update(screensInFront(key), (count) => count - 1);
}

/** `shellAtom` for a visit tracker: no shell while no screen of the thread is in front. */
export function whileInFront<A extends Parameters<typeof withAgentReply>[0]>(
  shellAtom: (key: string) => Atom.Atom<A | null>,
) {
  return Atom.family((key: string) =>
    Atom.make((get) => {
      const shell = get(screensInFront(key)) > 0 ? get(shellAtom(key)) : null;
      return shell === null ? null : withAgentReply(shell);
    }).pipe(Atom.withLabel(`fwai-mobile-visit-shell:${key}`)),
  );
}
