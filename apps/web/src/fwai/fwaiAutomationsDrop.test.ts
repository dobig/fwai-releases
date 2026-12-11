import type { DroppableContainer } from "@dnd-kit/core";
import { describe, expect, it } from "vite-plus/test";

import { createSidebarCollisionDetection } from "../components/Sidebar.drag";
import {
  resolveSidebarDropTarget,
  sidebarListItemId,
  sidebarMarkerId,
  type SidebarListItem,
} from "../components/Sidebar.logic";
import { AUTOMATIONS_DROP_ID } from "./FwaiAutomationsSidebarFolder";

const items: SidebarListItem[] = [
  { kind: "thread", key: "a", section: "active" },
  { kind: "marker", marker: "settled-header" },
  { kind: "thread", key: "s", section: "settled" },
];
const rect = (top: number) => ({
  top,
  bottom: top + 40,
  left: 0,
  right: 200,
  width: 200,
  height: 40,
});
const tops = new Map([
  ["a", 0],
  [sidebarMarkerId("settled-header"), 40],
  ["s", 80],
  [AUTOMATIONS_DROP_ID, 120],
]);

function dropOverAutomations(withFolderDroppable: boolean) {
  const ids = [...tops.keys()].filter((id) => withFolderDroppable || id !== AUTOMATIONS_DROP_ID);
  const detect = createSidebarCollisionDetection(
    (id) => resolveSidebarDropTarget(items, "a", id) !== null,
    { items },
  );
  const collisionRect = rect(125);
  return detect({
    active: {
      id: "a",
      data: { current: {} },
      rect: { current: { initial: rect(0), translated: collisionRect } },
    },
    collisionRect,
    droppableRects: new Map(ids.map((id) => [id, rect(tops.get(id)!)])),
    droppableContainers: ids.map(
      (id) => ({ id, key: id, data: { current: {} }, disabled: false }) as DroppableContainer,
    ),
    pointerCoordinates: null,
  })[0]?.id;
}

describe("Automations folder drop", () => {
  it("cancels a drop over the folder instead of settling the thread", () => {
    expect(dropOverAutomations(false)).toBe(sidebarListItemId(items[2]!));
    expect(dropOverAutomations(true)).toBe("a");
  });
});
