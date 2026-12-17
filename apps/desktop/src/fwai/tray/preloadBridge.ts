import type { FwaiDesktopTrayBridge } from "@t3tools/contracts";
import type { IpcRenderer } from "electron";

import * as Channels from "./channels.ts";

export const makeFwaiTrayPreloadBridge = (ipcRenderer: IpcRenderer): FwaiDesktopTrayBridge => ({
  getWindowCloseBehavior: () =>
    ipcRenderer.invoke(Channels.FWAI_TRAY_GET_WINDOW_CLOSE_BEHAVIOR_CHANNEL),
  setQuitOnWindowClose: (quitOnWindowClose) =>
    ipcRenderer.invoke(Channels.FWAI_TRAY_SET_QUIT_ON_WINDOW_CLOSE_CHANNEL, { quitOnWindowClose }),
  onOpenNotifications: (listener) => {
    // Main keeps the request until a window takes it, so a window it just opened gets it too.
    const take = () => {
      void ipcRenderer
        .invoke(Channels.FWAI_TRAY_TAKE_NOTIFICATIONS_REQUEST_CHANNEL)
        .then((request: { readonly itemId: string | null } | null) => {
          if (request !== null) listener(request.itemId);
        });
    };
    ipcRenderer.on(Channels.FWAI_TRAY_OPEN_NOTIFICATIONS_CHANNEL, take);
    take();
    return () => ipcRenderer.removeListener(Channels.FWAI_TRAY_OPEN_NOTIFICATIONS_CHANNEL, take);
  },
});
