// Tray IPC channels; kept here so preload and main share them without upstream edits.
export const FWAI_TRAY_GET_WINDOW_CLOSE_BEHAVIOR_CHANNEL = "desktop:fwai-tray-get-window-close";
export const FWAI_TRAY_SET_QUIT_ON_WINDOW_CLOSE_CHANNEL = "desktop:fwai-tray-set-quit-on-close";
export const FWAI_TRAY_OPEN_NOTIFICATIONS_CHANNEL = "desktop:fwai-tray-open-notifications";
export const FWAI_TRAY_TAKE_NOTIFICATIONS_REQUEST_CHANNEL =
  "desktop:fwai-tray-take-notifications-request";
