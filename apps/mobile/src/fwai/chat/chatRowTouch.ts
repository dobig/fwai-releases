/** How far a finger may move and still tap a row, in points. */
const TAP_SLOP = 10;

interface Point {
  readonly pageX: number;
  readonly pageY: number;
}

/**
 * On Android a formula, table or code block that scrolls sideways does not cancel the row's touch,
 * so its drag releases as a press on the row; a press that moved this far was a drag.
 */
export function chatRowTouchMoved(start: Point, end: Point): boolean {
  return Math.hypot(end.pageX - start.pageX, end.pageY - start.pageY) > TAP_SLOP;
}
