import {
  FWAI_CLIENT_PREFERENCES_WS_METHODS,
  FWAI_LOCAL_SYNC_WS_METHODS,
  FWAI_NOTIFICATION_WS_METHODS,
  FWAI_PLUGIN_WS_METHODS,
  FWAI_SYNC_MANAGE_WS_METHODS,
} from "@t3tools/contracts";

type Values<T> = T[keyof T];

/**
 * The trace label for every local sync method, for the notification center its items come from,
 * for client preferences, and for the cloud's sync channel to computers, spread into
 * `RpcInstrumentation`'s table.
 */
export const FWAI_LOCAL_SYNC_RPC_AREAS = Object.fromEntries([
  ...Object.values(FWAI_LOCAL_SYNC_WS_METHODS).map((method) => [method, "local-sync"]),
  ...Object.values(FWAI_NOTIFICATION_WS_METHODS).map((method) => [method, "notifications"]),
  ...Object.values(FWAI_CLIENT_PREFERENCES_WS_METHODS).map((method) => [method, "server"]),
  ...Object.values(FWAI_SYNC_MANAGE_WS_METHODS).map((method) => [method, "cloud-sync"]),
  ...Object.values(FWAI_PLUGIN_WS_METHODS).map((method) => [method, "plugins"]),
]) as Record<Values<typeof FWAI_LOCAL_SYNC_WS_METHODS>, "local-sync"> &
  Record<Values<typeof FWAI_NOTIFICATION_WS_METHODS>, "notifications"> &
  Record<Values<typeof FWAI_CLIENT_PREFERENCES_WS_METHODS>, "server"> &
  Record<Values<typeof FWAI_SYNC_MANAGE_WS_METHODS>, "cloud-sync"> &
  Record<Values<typeof FWAI_PLUGIN_WS_METHODS>, "plugins">;
