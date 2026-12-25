// fwai: a tool's preferences for this phone, applied as its settings screens would, then what it
// has in effect. Live Activities go through their own switch's flow, the others through the save.
import { runAtomCommand } from "@t3tools/client-runtime/state/runtime";
import { fwaiClientPreferenceProblem, type FwaiClientPreferencesReport } from "@t3tools/contracts";
import { AsyncResult } from "effect/reactivity";

import { updateAgentAwarenessRegistrationPreferences } from "../../features/agent-awareness/remoteRegistration";
import { runtime } from "../../lib/runtime";
import { loadOrCreateAgentAwarenessDeviceId } from "../../persistence/imperative";
import { fwaiSanitizePreferences, type Preferences } from "../../persistence/mobile-preferences";
import { uuidv4 } from "../../lib/uuid";
import { appAtomRegistry } from "../../state/atom-registry";
import { mobilePreferencesAtom, saveMobilePreferences } from "../../state/preferences";
import {
  applyPrivacyChanges,
  currentReport,
  ownConfigs,
} from "../clientPreferences/fwaiClientPreferences";
import { fwaiRequestedPreferencesPlan } from "../clientPreferences/fwaiPushedPreferences";
import { setFwaiLiveActivities } from "./liveActivities";

const readPreferences = (): Preferences | null => {
  const preferences = appAtomRegistry.get(mobilePreferencesAtom);
  return AsyncResult.isSuccess(preferences) ? preferences.value : null;
};

export async function applyFwaiMobilePreferenceValues(values: {
  readonly clientSettings?: Readonly<Record<string, unknown>>;
  readonly webPreferences?: Readonly<Record<string, unknown>>;
  readonly mobilePreferences?: Readonly<Record<string, unknown>>;
}): Promise<{ readonly report: FwaiClientPreferencesReport; readonly rejected: Array<string> }> {
  const before = readPreferences();
  if (before === null) throw new Error("This phone's preferences are not loaded yet; try again.");
  const plan = fwaiRequestedPreferencesPlan({
    current: before,
    values,
    configs: ownConfigs(),
    sanitize: fwaiSanitizePreferences,
    problem: (key, value) => fwaiClientPreferenceProblem("mobilePreferences", key, value),
  });
  // Live Activities first: its checks may refuse it, and then nothing else is half applied.
  if (plan.liveActivities !== undefined) {
    await setFwaiLiveActivities(plan.liveActivities, before.liveActivitiesEnabled !== false);
  }
  if (plan.patch !== null) {
    const patch = plan.patch;
    // Read again: the Live Activities flow above saved its own switch meanwhile.
    const saving = readPreferences() ?? before;
    const result = await runAtomCommand(appAtomRegistry, saveMobilePreferences, {
      transform: (current) =>
        patch.fwaiClientPreferencesAdopted === undefined
          ? patch
          : {
              ...patch,
              fwaiClientPreferencesAdopted: {
                ...current.fwaiClientPreferencesAdopted,
                ...patch.fwaiClientPreferencesAdopted,
              },
            },
    });
    if (!AsyncResult.isSuccess(result)) throw new Error("This phone could not save its settings.");
    const after = readPreferences();
    if (after !== null) applyPrivacyChanges(saving, after);
    if (
      "notificationsOnlyWhenNeeded" in patch &&
      patch.notificationsOnlyWhenNeeded !== before.notificationsOnlyWhenNeeded
    ) {
      // Saved either way; an unreachable relay takes it the next time the app opens.
      await runtime
        .runPromise(
          updateAgentAwarenessRegistrationPreferences({
            notificationsOnlyWhenNeeded: patch.notificationsOnlyWhenNeeded === true,
          }),
        )
        .catch(() => undefined);
    }
  }
  const clientId = await loadOrCreateAgentAwarenessDeviceId().catch(() => uuidv4());
  return {
    report: currentReport(clientId, readPreferences() ?? before),
    rejected: [...plan.rejected],
  };
}
