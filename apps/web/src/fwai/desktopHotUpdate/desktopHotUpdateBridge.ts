// fwai: desktop hot updates in the web client. The desktop window shows them through the existing
// update button, card and settings row; browsers and remote clients have no `fwaiHotUpdate`.
import {
  type DesktopBridge,
  type DesktopUpdateState,
  type FwaiDesktopHotUpdateState,
  withFwaiDesktopHotUpdate,
} from "@t3tools/contracts";

type UpdateStateBridge = Pick<DesktopBridge, "getUpdateState" | "onUpdateState">;

/**
 * The desktop's update state with its hot update folded in (`withFwaiDesktopHotUpdate`), so every
 * place that shows the full update offers the hot one when there is no full one.
 */
export function withFwaiHotUpdateState(
  bridge: (UpdateStateBridge & Pick<DesktopBridge, "fwaiHotUpdate">) | undefined,
): UpdateStateBridge | undefined {
  const hot = bridge?.fwaiHotUpdate;
  if (bridge === undefined || hot === undefined) return bridge;
  const readHot = () => hot.getState().catch(() => null);
  return {
    getUpdateState: async () => {
      const [full, hotState] = await Promise.all([bridge.getUpdateState(), readHot()]);
      return withFwaiDesktopHotUpdate(full, hotState);
    },
    onUpdateState: (listener) => {
      let full: DesktopUpdateState | null = null;
      let hotState: FwaiDesktopHotUpdateState | null = null;
      const emit = () => {
        if (full !== null) listener(withFwaiDesktopHotUpdate(full, hotState));
      };
      const stopFull = bridge.onUpdateState((state) => {
        full = state;
        emit();
      });
      const stopHot = hot.onState((state) => {
        hotState = state;
        if (full !== null) return emit();
        // A hot update can change before the full update has said anything.
        void bridge
          .getUpdateState()
          .then((state) => {
            full ??= state;
            emit();
          })
          .catch(() => undefined);
      });
      return () => {
        stopFull();
        stopHot();
      };
    },
  };
}

/** The whole bridge, with its update state read through `withFwaiHotUpdateState`. */
export function withFwaiHotUpdateBridge(bridge: DesktopBridge): DesktopBridge {
  const folded = withFwaiHotUpdateState(bridge);
  return folded === bridge || folded === undefined ? bridge : { ...bridge, ...folded };
}

/** The web client has started; a new hot update counts as working once its server is ready too. */
export function confirmFwaiDesktopUiLoaded(): void {
  if (typeof window === "undefined") return;
  void window.desktopBridge?.fwaiHotUpdate?.confirmLoaded().catch(() => undefined);
}
