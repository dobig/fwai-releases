// fwai: the home thread list leaves out the personal agent's window, which has its own row above
// the list, as the web sidebar does. The split-layout sidebar has no such row and keeps it.
// Request threads leave every list in client-runtime's shell atoms.
import { withoutPersonalAgentThreads } from "@t3tools/client-runtime/fwai/personal-agent-threads";
import { arrayElementsEqual } from "@t3tools/client-runtime/state/entities";
import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/shell";
import { Atom } from "effect/reactivity";

import { personalAgent } from "../state/personalAgent";

type ThreadList = Atom.Atom<ReadonlyArray<EnvironmentThreadShell>>;

const listed = new WeakMap<ThreadList, ThreadList>();

export function fwaiListed(source: ThreadList): ThreadList {
  const existing = listed.get(source);
  if (existing !== undefined) return existing;
  const next = Atom.make((get) =>
    withoutPersonalAgentThreads(get(source), get(personalAgent.stateValueAtom).agent),
  ).pipe(
    Atom.withEquality(arrayElementsEqual<EnvironmentThreadShell>),
    Atom.withLabel("fwai-listed-thread-shells"),
  );
  listed.set(source, next);
  return next;
}
