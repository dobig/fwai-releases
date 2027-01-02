// fwai: whether someone is at the agent's open conversation. A focused window does not say so: the
// app starts on this conversation, and left in front on one computer it marked every reply as seen
// the moment it came, so the figure on the phone in the user's hand never lit.
import { withAgentReply } from "@t3tools/client-runtime/fwai/agent-unread";
import { isPersonalAgentWindowThreadId } from "@t3tools/client-runtime/fwai/personal-agent-threads";
import { parseThreadKey } from "@t3tools/client-runtime/state/entities";
import { Atom } from "effect/reactivity";

/** A touch of the window counts for this long: enough to send a message and see it answered. */
export const AT_WINDOW_MS = 60_000;

/** Whether the window was used in the last `AT_WINDOW_MS`, or the user has just come back to it. */
const attendedAtom = (view: Window) =>
  Atom.make((get) => {
    let until = 0;
    let timer: ReturnType<typeof setTimeout> | undefined;
    // A tab opened or restored in the background comes back without a blur first. Only focus says
    // someone came back: a window just uncovered or a display waking turns visible by itself.
    let away = view.document.visibilityState === "hidden";
    let pointer: readonly [x: number, y: number] | null = null;
    const check = () => {
      const left = until - Date.now();
      timer = left > 0 ? setTimeout(check, left) : undefined;
      if (timer === undefined) get.setSelf(false);
    };
    const used = () => {
      until = Date.now() + AT_WINDOW_MS;
      if (timer !== undefined) return;
      timer = setTimeout(check, AT_WINDOW_MS);
      get.setSelf(true);
    };
    // The page moving under a pointer at rest is not the user moving it.
    const moved = ({ screenX, screenY }: PointerEvent) => {
      const before = pointer;
      pointer = [screenX, screenY];
      if (before !== null && (before[0] !== screenX || before[1] !== screenY)) used();
    };
    const left = () => {
      away = true;
    };
    // An app that starts by itself, as after an update, takes focus without having lost it.
    const returned = () => {
      if (away) used();
      away = false;
    };
    const listeners = new AbortController();
    const listen = { capture: true, passive: true, signal: listeners.signal } as const;
    view.addEventListener("pointermove", moved, listen);
    view.addEventListener("pointerdown", used, listen);
    view.addEventListener("wheel", used, listen);
    view.addEventListener("keydown", used, listen);
    view.addEventListener("blur", left, { signal: listeners.signal });
    view.addEventListener("focus", returned, { signal: listeners.signal });
    view.document.addEventListener(
      "visibilitychange",
      () => view.document.visibilityState === "hidden" && left(),
      { signal: listeners.signal },
    );
    get.addFinalizer(() => {
      listeners.abort();
      clearTimeout(timer);
    });
    // The click or key that opened the conversation came before this listened.
    if (!view.navigator.userActivation?.isActive) return false;
    until = Date.now() + AT_WINDOW_MS;
    timer = setTimeout(check, AT_WINDOW_MS);
    return true;
  }).pipe(Atom.withLabel("fwai-agent-window-attended"));

/**
 * `shellAtom`, but the agent's conversation has no shell to visit while nobody is at `view`, and its
 * last reply counts as a completion even when the next run already hides it.
 */
export function whileAttended<A extends Parameters<typeof withAgentReply>[0]>(
  view: Window,
  shellAtom: (key: string) => Atom.Atom<A | null>,
) {
  const attended = attendedAtom(view);
  const agentShellAtom = Atom.family((key: string) =>
    Atom.make((get) => {
      const shell = get(attended) ? get(shellAtom(key)) : null;
      return shell === null ? null : withAgentReply(shell);
    }).pipe(Atom.withLabel(`fwai-agent-visit-shell:${key}`)),
  );
  return (key: string) =>
    isPersonalAgentWindowThreadId(parseThreadKey(key).threadId)
      ? agentShellAtom(key)
      : shellAtom(key);
}
