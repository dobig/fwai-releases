import type { DesktopIpcInvokeEvent } from "../ipc/DesktopIpc.ts";

interface TrustedContents {
  readonly id: number;
  readonly mainFrame: unknown;
  readonly isDestroyed: () => boolean;
}

const trusted = new Set<TrustedContents>();

/**
 * Lets a renderer other than the main window use the app's IPC. Only for our own windows that
 * load the app's origin with its preload and no guests, such as the hidden sync host.
 */
export function trustFwaiSender(contents: TrustedContents): () => void {
  trusted.add(contents);
  return () => {
    trusted.delete(contents);
  };
}

export function isFwaiTrustedSender(event: DesktopIpcInvokeEvent): boolean {
  for (const contents of trusted) {
    if (contents.isDestroyed()) continue;
    if (contents.id === event.sender.id && contents.mainFrame === event.senderFrame) return true;
  }
  return false;
}
