import type { MenuAction } from "@react-native-menu/menu";

/** A settled thread cannot be shared, but it can still be copied to another environment. */
export function fwaiSettledThreadMenuItems(items: ReadonlyArray<MenuAction>): MenuAction[] {
  return items.filter((item) => item.id === "copy-to-environment");
}
