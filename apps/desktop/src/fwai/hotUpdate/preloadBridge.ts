import type { FwaiDesktopHotUpdateBridge, FwaiDesktopHotUpdateState } from "@t3tools/contracts";
import type { IpcRenderer, IpcRendererEvent } from "electron";

import * as Channels from "./channels.ts";

export const makeFwaiHotUpdatePreloadBridge = (
  ipcRenderer: IpcRenderer,
): FwaiDesktopHotUpdateBridge => ({
  getState: () => ipcRenderer.invoke(Channels.FWAI_HOT_UPDATE_GET_STATE_CHANNEL),
  onState: (listener) => {
    const wrapped = (_event: IpcRendererEvent, state: FwaiDesktopHotUpdateState) => listener(state);
    ipcRenderer.on(Channels.FWAI_HOT_UPDATE_STATE_CHANNEL, wrapped);
    return () => ipcRenderer.removeListener(Channels.FWAI_HOT_UPDATE_STATE_CHANNEL, wrapped);
  },
  confirmLoaded: () => ipcRenderer.invoke(Channels.FWAI_HOT_UPDATE_CONFIRM_LOADED_CHANNEL),
});
