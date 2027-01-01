// fwai: whether the user did something after a click that still waits for its computer: the late
// answer must not take them away from where they are by then.
const MODIFIERS = new Set(["Alt", "Control", "Meta", "Shift"]);
const ACTS = ["pointerdown", "keydown", "popstate"];

export function watchForAct(view: EventTarget) {
  let acted = false;
  const note = (event: Event) => {
    if (event.type === "keydown" && MODIFIERS.has((event as KeyboardEvent).key)) return;
    acted = true;
  };
  for (const act of ACTS) view.addEventListener(act, note, true);
  return {
    hasActed: () => acted,
    stop: () => {
      for (const act of ACTS) view.removeEventListener(act, note, true);
    },
  };
}
