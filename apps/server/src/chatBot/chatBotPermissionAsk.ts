// fwai: what a bot's `fwai_permission_request` may send its owner. Names that are not permissions,
// and permissions no bot is ever granted (⛔), are left out; the relay still checks the rest.
import { FWAI_PERMISSION_IDS, FWAI_PERMISSIONS, type FwaiPermissionId } from "@t3tools/contracts";

const isPermission = (permission: string): permission is FwaiPermissionId =>
  (FWAI_PERMISSION_IDS as ReadonlyArray<string>).includes(permission);

export const splitPermissionAsk = <Item extends { readonly permission: string }>(
  items: ReadonlyArray<Item>,
) => {
  const unknown = new Set<string>();
  const never = new Set<FwaiPermissionId>();
  const grantable: Array<Item> = [];
  for (const item of items) {
    if (!isPermission(item.permission)) unknown.add(item.permission);
    else if (FWAI_PERMISSIONS[item.permission].bot === "never") never.add(item.permission);
    else grantable.push(item);
  }
  return { unknown: [...unknown], never: [...never], grantable };
};
