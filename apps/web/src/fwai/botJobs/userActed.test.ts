import { expect, it } from "vite-plus/test";

import { watchForAct } from "./userActed";

it("sees the next click, key or step back, but no modifier alone", () => {
  for (const [type, key, acts] of [
    ["pointerdown", undefined, true],
    ["popstate", undefined, true],
    ["keydown", "Escape", true],
    ["keydown", "Meta", false],
    ["pointermove", undefined, false],
  ] as const) {
    const view = new EventTarget();
    const watch = watchForAct(view);
    view.dispatchEvent(Object.assign(new Event(type), { key }));
    expect(watch.hasActed(), `${type} ${key}`).toBe(acts);
    watch.stop();
  }
});
