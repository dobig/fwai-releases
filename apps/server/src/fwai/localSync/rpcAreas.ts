import { FWAI_LOCAL_SYNC_WS_METHODS, FWAI_NOTIFICATION_WS_METHODS } from "@t3tools/contracts";

type Values<T> = T[keyof T];

/**
 * The trace label for every local sync method, and for the notification center its items come
 * from, spread into `RpcInstrumentation`'s table.
 */
export const FWAI_LOCAL_SYNC_RPC_AREAS = Object.fromEntries([
  ...Object.values(FWAI_LOCAL_SYNC_WS_METHODS).map((method) => [method, "local-sync"]),
  ...Object.values(FWAI_NOTIFICATION_WS_METHODS).map((method) => [method, "notifications"]),
]) as Record<Values<typeof FWAI_LOCAL_SYNC_WS_METHODS>, "local-sync"> &
  Record<Values<typeof FWAI_NOTIFICATION_WS_METHODS>, "notifications">;
