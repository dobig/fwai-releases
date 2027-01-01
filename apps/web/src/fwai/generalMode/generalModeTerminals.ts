// fwai: general mode has no terminals (dobig/fwai_code#840). While it is on, those left open in
// professional mode are parked: taken out of the stored panel and drawer into one field beside
// them, with their sessions running. The rest of the app works on that state as it is. While the
// mode is not known yet nothing is parked and nothing comes back.
import { useAtomValue } from "@effect/atom-react";

import type { RightPanelSurface, ThreadRightPanelState } from "../../rightPanelStore";
import { appAtomRegistry } from "../../rpc/atomRegistry";
import { BOT_JOBS_SURFACE } from "../botJobs/botJobsSurface";
import { professionalModeAtom, savedModeAtom } from "./professionalModeAtom";

type Panel = ThreadRightPanelState;

// The atom, not `useProfessionalMode`: the settings hooks load the connection runtime, which the
// terminal and panel stores that import this module do without.
export const showsTerminals = (): boolean => appAtomRegistry.get(professionalModeAtom);

const isTerminal = (surface: RightPanelSurface) => surface.kind === "terminal";

/**
 * `parked` is a panel of its own: the terminal tabs, and which one was selected, whether the panel
 * was open and how large. Nothing is selected in it when the panel was on another tab, or once the
 * user picks one.
 */
function park(
  panel: Panel,
  withoutSurfaces: (panel: Panel, closing: ReadonlySet<string>) => Panel,
): Panel {
  const terminals = panel.surfaces.filter(isTerminal);
  if (terminals.length === 0) return panel;
  const ids = new Set<string>(terminals.map((surface) => surface.id));
  const { fwaiParkedTerminals: earlier, ...rest } = withoutSurfaces(panel, ids);
  const surfaces = [...(earlier?.surfaces.filter(({ id }) => !ids.has(id)) ?? []), ...terminals];
  if (panel.activeSurfaceId === null || !ids.has(panel.activeSurfaceId)) {
    const selection = earlier ?? { isOpen: false, activeSurfaceId: null };
    return { ...rest, fwaiParkedTerminals: { ...selection, surfaces } };
  }
  // The size was the terminal's: the tab shown in its place must not cover the chat.
  const { maximized, ...shown } = rest;
  return {
    ...shown,
    fwaiParkedTerminals: {
      isOpen: panel.isOpen,
      activeSurfaceId: panel.activeSurfaceId,
      surfaces,
      ...(maximized ? { maximized } : {}),
    },
  };
}

function unpark(panel: Panel): Panel {
  const { fwaiParkedTerminals: parked, ...rest } = panel;
  if (parked === undefined) return panel;
  const known = new Set(rest.surfaces.map((surface) => surface.id));
  const surfaces = [...rest.surfaces, ...parked.surfaces.filter(({ id }) => !known.has(id))];
  // A tab an agent opened stays in front of a terminal whose panel was closed.
  const covered = rest.isOpen && rest.activeSurfaceId !== null && !parked.isOpen;
  if (parked.activeSurfaceId === null || covered)
    // A panel with tabs always has one selected, and general mode may have closed all of its own.
    return { ...rest, surfaces, activeSurfaceId: rest.activeSurfaceId ?? surfaces[0]?.id ?? null };
  const { maximized: _shown, ...base } = rest;
  return {
    ...base,
    surfaces,
    isOpen: rest.isOpen || parked.isOpen,
    activeSurfaceId: parked.activeSurfaceId,
    ...(parked.maximized ? { maximized: parked.maximized } : {}),
  };
}

/** Every change to a stored panel ends here, so none holds a terminal tab in general mode. */
export function panelForMode(panel: Panel, withoutSurfaces: Parameters<typeof park>[1]): Panel {
  const professionalMode = appAtomRegistry.get(savedModeAtom);
  if (professionalMode === null) return panel;
  return professionalMode ? unpark(panel) : park(panel, withoutSurfaces);
}

/** Once the user picks another tab, no parked terminal is selected again. */
export function afterUserAction(panel: Panel, before: Panel, closesTabs: boolean): Panel {
  const parked = panel.fwaiParkedTerminals;
  if (panel === before || closesTabs || panel.activeSurfaceId === null) return panel;
  if (!parked || parked.activeSurfaceId === null) return panel;
  return {
    ...panel,
    fwaiParkedTerminals: { isOpen: false, activeSurfaceId: null, surfaces: parked.surfaces },
  };
}

/** Drops a parked terminal whose session ended, as the store drops one from its tabs. */
export function withoutParkedTerminal(
  panel: Panel,
  terminalId: string,
  withoutTerminal: (panel: Panel, surfaceId: string, terminalId: string) => Panel,
): Panel {
  const { fwaiParkedTerminals: parked, ...rest } = panel;
  const surface = parked?.surfaces.find(
    (entry) => entry.kind === "terminal" && entry.terminalIds.includes(terminalId),
  );
  if (!parked || !surface) return panel;
  const left = withoutTerminal(parked, surface.id, terminalId);
  return left.surfaces.length === 0 ? rest : { ...rest, fwaiParkedTerminals: left };
}

export const withParkedSurfaces = (panel: Panel): RightPanelSurface[] => [
  ...panel.surfaces,
  ...(panel.fwaiParkedTerminals?.surfaces ?? []),
];

/** Puts parked tabs back before a migration, which knows only upstream's fields. */
export function unparkSaved(saved: unknown): unknown {
  const panels = (saved as { byThreadKey?: Record<string, Panel | null> } | null)?.byThreadKey;
  if (!panels) return saved;
  const byThreadKey = Object.fromEntries(
    Object.entries(panels).map(([key, panel]) => [
      key,
      panel?.fwaiParkedTerminals ? unpark(panel) : panel,
    ]),
  );
  return { ...(saved as object), byThreadKey };
}

interface Drawer {
  readonly terminalOpen: boolean;
  readonly fwaiParkedOpen?: true;
}

/** The drawer closes in general mode, with a mark that it was open. */
export function drawerForMode<T extends Drawer>(next: T, current: T = next): T {
  const professionalMode = appAtomRegistry.get(savedModeAtom);
  if (professionalMode === false && next.terminalOpen)
    return { ...next, terminalOpen: false, fwaiParkedOpen: true };
  // The store rebuilds a drawer from upstream's fields, so the mark is read from before the change.
  if (!current.fwaiParkedOpen) return next;
  if (!professionalMode) return next.fwaiParkedOpen ? next : { ...next, fwaiParkedOpen: true };
  const { fwaiParkedOpen: _mark, ...drawer } = next;
  return { ...(drawer as T), terminalOpen: true };
}

interface Store<S> {
  readonly getState: () => S;
  readonly setState: (state: Partial<S>) => void;
}

/** Parks or brings back what is stored, now and at every switch. */
function followMode(apply: () => void): void {
  appAtomRegistry.subscribe(savedModeAtom, apply, { immediate: true });
}

export function panelsFollowMode<S extends { readonly byThreadKey: Record<string, Panel> }>(
  store: Store<S>,
  updateThread: (state: S, threadKey: string, updater: (panel: Panel) => Panel) => Partial<S>,
): void {
  followMode(() => {
    const before = store.getState();
    const after = { ...before };
    for (const key of Object.keys(before.byThreadKey))
      Object.assign(
        after,
        updateThread(after, key, (panel) => panel),
      );
    if (after.byThreadKey !== before.byThreadKey) store.setState(after);
  });
}

export function drawersFollowMode<
  T extends Drawer,
  S extends { readonly terminalUiStateByThreadKey: Record<string, T> },
>(store: Store<S>): void {
  followMode(() => {
    const before = Object.entries(store.getState().terminalUiStateByThreadKey);
    const after = before.map(([key, drawer]) => [key, drawerForMode(drawer)] as const);
    if (after.some(([, drawer], index) => drawer !== before[index]?.[1]))
      store.setState({ terminalUiStateByThreadKey: Object.fromEntries(after) } as Partial<S>);
  });
}

/** By label, so an entry upstream adds stays out until it is listed here. */
const GENERAL_MODE_SURFACES: ReadonlySet<string> = new Set([
  "Browser",
  "Files",
  "Side chat",
  BOT_JOBS_SURFACE,
]);

/** What fwai Bot's window leaves out, for no code is worked on there. */
const CODE_SURFACES: ReadonlySet<string> = new Set(["Diff", "Pull request", "Linked items"]);

/**
 * What the right panel's launcher and + menu offer in general mode. The other surfaces still work
 * where the app opens one itself, such as a page clicked in the chat.
 */
export function useModeSurfaceActions(botJobs = false) {
  const professionalMode = useAtomValue(professionalModeAtom);
  return <T extends { readonly label: string }>(actions: ReadonlyArray<T>): ReadonlyArray<T> =>
    professionalMode
      ? actions.filter((action) => !botJobs || !CODE_SURFACES.has(action.label))
      : actions.filter((action) => GENERAL_MODE_SURFACES.has(action.label));
}
