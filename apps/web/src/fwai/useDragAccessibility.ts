import type { DndContextProps } from "@dnd-kit/core";
import { useGT } from "gt-react";

/** dnd-kit's own screen reader hints, which it only has in English. */
export function useDragAccessibility(): NonNullable<DndContextProps["accessibility"]> {
  const gt = useGT();
  return {
    screenReaderInstructions: {
      draggable: gt`To pick up a draggable item, press the space bar. While dragging, use the arrow keys to move the item. Press space again to drop the item in its new position, or press escape to cancel.`,
    },
    announcements: {
      onDragStart: ({ active }) => gt`Picked up draggable item ${{ item: active.id }}.`,
      onDragOver: ({ active, over }) =>
        over
          ? gt`Draggable item ${{ item: active.id }} was moved over droppable area ${{ target: over.id }}.`
          : gt`Draggable item ${{ item: active.id }} is no longer over a droppable area.`,
      onDragEnd: ({ active, over }) =>
        over
          ? gt`Draggable item ${{ item: active.id }} was dropped over droppable area ${{ target: over.id }}`
          : gt`Draggable item ${{ item: active.id }} was dropped.`,
      onDragCancel: ({ active }) =>
        gt`Dragging was cancelled. Draggable item ${{ item: active.id }} was dropped.`,
    },
  };
}
