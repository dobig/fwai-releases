import type {
  FwaiSyncAgentAccessRequest,
  FwaiSyncBindingStatus,
  FwaiSyncDesktopBridge,
  FwaiSyncEvent,
} from "@t3tools/contracts";
import type { IpcRenderer, IpcRendererEvent } from "electron";

import * as Channels from "./channels.ts";

const subscribe = <T>(
  ipcRenderer: IpcRenderer,
  channel: string,
  listener: (value: T) => void,
): (() => void) => {
  const wrapped = (_event: IpcRendererEvent, value: unknown) => {
    if (typeof value !== "object" || value === null) return;
    listener(value as T);
  };
  ipcRenderer.on(channel, wrapped);
  return () => ipcRenderer.removeListener(channel, wrapped);
};

export const makeFwaiSyncPreloadBridge = (ipcRenderer: IpcRenderer): FwaiSyncDesktopBridge => ({
  runsInServer: () => ipcRenderer.sendSync(Channels.FWAI_SYNC_RUNS_IN_SERVER_CHANNEL) === true,
  listBindings: () => ipcRenderer.invoke(Channels.FWAI_SYNC_LIST_CHANNEL),
  createBinding: (input) => ipcRenderer.invoke(Channels.FWAI_SYNC_CREATE_CHANNEL, input),
  pauseBinding: (bindingId) => ipcRenderer.invoke(Channels.FWAI_SYNC_PAUSE_CHANNEL, { bindingId }),
  resumeBinding: (bindingId) =>
    ipcRenderer.invoke(Channels.FWAI_SYNC_RESUME_CHANNEL, { bindingId }),
  removeBinding: (bindingId) =>
    ipcRenderer.invoke(Channels.FWAI_SYNC_REMOVE_CHANNEL, { bindingId }),
  flush: (bindingId) => ipcRenderer.invoke(Channels.FWAI_SYNC_FLUSH_CHANNEL, { bindingId }),
  setUploadLimit: (bindingId, bytesPerSecond) =>
    ipcRenderer.invoke(Channels.FWAI_SYNC_SET_UPLOAD_LIMIT_CHANNEL, { bindingId, bytesPerSecond }),
  onStatus: (listener) =>
    subscribe<FwaiSyncBindingStatus>(ipcRenderer, Channels.FWAI_SYNC_STATUS_CHANNEL, listener),
  onBindingsChanged: (listener) =>
    subscribe<object>(ipcRenderer, Channels.FWAI_SYNC_BINDINGS_CHANGED_CHANNEL, () => listener()),
  onAgentAccessRequest: (listener) =>
    subscribe<FwaiSyncAgentAccessRequest>(
      ipcRenderer,
      Channels.FWAI_SYNC_AGENT_ACCESS_REQUEST_CHANNEL,
      listener,
    ),
  resolveAgentAccess: (requestId, url) =>
    ipcRenderer.invoke(Channels.FWAI_SYNC_AGENT_ACCESS_RESOLVE_CHANNEL, { requestId, url }),
  confirmDeletions: (bindingId) =>
    ipcRenderer.invoke(Channels.FWAI_SYNC_CONFIRM_DELETIONS_CHANNEL, { bindingId }),
  discardDeletions: (bindingId) =>
    ipcRenderer.invoke(Channels.FWAI_SYNC_DISCARD_DELETIONS_CHANNEL, { bindingId }),
  setDeletionGuard: (bindingId, guard) =>
    ipcRenderer.invoke(Channels.FWAI_SYNC_SET_DELETION_GUARD_CHANNEL, { bindingId, guard }),
  listEvents: (bindingId) =>
    ipcRenderer.invoke(
      Channels.FWAI_SYNC_LIST_EVENTS_CHANNEL,
      bindingId === undefined ? {} : { bindingId },
    ),
  onEvent: (listener) =>
    subscribe<FwaiSyncEvent>(ipcRenderer, Channels.FWAI_SYNC_EVENT_CHANNEL, listener),
});
