// fwai: the phone takes the preferences and default theme its own environments push, once per push,
// and reports what it has in effect (dobig/fwai_code#631). Shared environments are someone else's:
// their pushes are ignored and they get no report.
import { isSharedEnvironmentEntry } from "@t3tools/client-runtime/connection";
import {
  createFwaiClientPreferencesReportCommand,
  createFwaiClientPreferencesReporter,
} from "@t3tools/client-runtime/fwai/client-preferences";
import { enabledEnvironmentIds } from "@t3tools/client-runtime/state/connections";
import { runAtomCommand } from "@t3tools/client-runtime/state/runtime";
import {
  type EnvironmentId,
  FWAI_MOBILE_PREFERENCE_KEYS,
  type FwaiClientPreferencesReport,
  type ServerConfig,
} from "@t3tools/contracts";
import * as Device from "expo-device";
import { AsyncResult, Atom } from "effect/reactivity";
import type * as Schema from "effect/Schema";
import { Platform } from "react-native";

import { environmentCatalog } from "../../connection/catalog";
import { refreshAgentAwarenessRegistration } from "../../features/agent-awareness/remoteRegistration";
import { setConnectionTracesEnabled } from "../../features/observability/diagnosticsSetting";
import { setCrashReportsEnabled } from "../../features/observability/observe";
import { runtime } from "../../lib/runtime";
import { connectionAtomRuntime } from "../../connection/runtime";
import { uuidv4 } from "../../lib/uuid";
import { loadOrCreateAgentAwarenessDeviceId } from "../../persistence/imperative";
import { fwaiSanitizePreferences, type Preferences } from "../../persistence/mobile-preferences";
import { appAtomRegistry } from "../../state/atom-registry";
import { mobilePreferencesAtom, saveMobilePreferences } from "../../state/preferences";
import { environmentServerConfigsAtom } from "../../state/server";
import { environmentShell } from "../../state/shell";
import { fwaiPrivacyChanges, fwaiPushedPreferencesPatch } from "./fwaiPushedPreferences";

/** Coalesces a burst of changes, such as stepping a font size, into one report. */
const REPORT_DELAY_MS = 1000;

const reportCommand = createFwaiClientPreferencesReportCommand(connectionAtomRuntime);

function ownEnvironmentIds(): ReadonlyArray<EnvironmentId> {
  const catalog = appAtomRegistry.get(environmentCatalog.catalogValueAtom);
  return [...enabledEnvironmentIds(catalog)].filter((id) => {
    const entry = catalog.entries.get(id);
    return entry !== undefined && !isSharedEnvironmentEntry(entry);
  });
}

export function ownConfigs(): ReadonlyArray<ServerConfig> {
  const configs = appAtomRegistry.get(environmentServerConfigsAtom);
  return ownEnvironmentIds().flatMap((id) => {
    const config = configs.get(id);
    return config === undefined ? [] : [config];
  });
}

export function currentReport(
  clientId: string,
  preferences: Preferences,
): FwaiClientPreferencesReport {
  const values = preferences as Record<string, unknown>;
  const mobilePreferences: Record<string, Schema.Json> = {};
  for (const key of FWAI_MOBILE_PREFERENCE_KEYS) {
    if (values[key] !== undefined) mobilePreferences[key] = values[key] as Schema.Json;
  }
  return {
    clientId,
    kind: "mobile",
    name: (Device.modelName?.trim() || Platform.OS).slice(0, 128),
    mobilePreferences,
  };
}

/** The phone's own environments whose connection is live, as a key that changes with the set. */
const liveOwnEnvironmentsKeyAtom = Atom.make((get) => {
  const catalog = get(environmentCatalog.catalogValueAtom);
  return [...enabledEnvironmentIds(catalog)]
    .filter((id) => {
      const entry = catalog.entries.get(id);
      return (
        entry !== undefined &&
        !isSharedEnvironmentEntry(entry) &&
        get(environmentShell.statusAtom(id)) === "live"
      );
    })
    .sort()
    .join("\n");
}).pipe(Atom.withLabel("fwai:client-preferences:live-environments"));

function liveOwnEnvironmentIds(): Set<EnvironmentId> {
  const key = appAtomRegistry.get(liveOwnEnvironmentsKeyAtom);
  return new Set(key === "" ? [] : (key.split("\n") as Array<EnvironmentId>));
}

/** Starts or stops what an adopted privacy switch governs, as its settings screen does. */
export function applyPrivacyChanges(before: Preferences, after: Preferences): void {
  const changes = fwaiPrivacyChanges(before, after);
  if (changes.crashReports !== undefined) void setCrashReportsEnabled(changes.crashReports);
  if (changes.connectionTraces !== undefined) setConnectionTracesEnabled(changes.connectionTraces);
  // The relay reads the phone's Live Activity choice from its device registration.
  if (changes.liveActivities !== undefined) {
    void runtime.runPromise(refreshAgentAwarenessRegistration());
  }
}

/** Adopts pushes as environments' settings arrive and reports on each connection and change. */
export function installFwaiClientPreferences(): () => void {
  // One save at a time, checking again when it ends; a failed save waits for the next change.
  let saving = false;
  const adopt = () => {
    const preferences = appAtomRegistry.get(mobilePreferencesAtom);
    if (saving || !AsyncResult.isSuccess(preferences)) return;
    if (
      fwaiPushedPreferencesPatch(preferences.value, ownConfigs(), fwaiSanitizePreferences) === null
    )
      return;
    saving = true;
    const before = preferences.value;
    // Planned again inside the locked save, so an edit made meanwhile still wins.
    void runAtomCommand(appAtomRegistry, saveMobilePreferences, {
      transform: (current) =>
        fwaiPushedPreferencesPatch(current, ownConfigs(), fwaiSanitizePreferences) ?? {},
    }).then((result) => {
      saving = false;
      if (!AsyncResult.isSuccess(result)) return;
      const after = appAtomRegistry.get(mobilePreferencesAtom);
      if (AsyncResult.isSuccess(after)) applyPrivacyChanges(before, after.value);
      adopt();
    });
  };

  const report = createFwaiClientPreferencesReporter((environmentId, input) =>
    runAtomCommand(
      appAtomRegistry,
      reportCommand,
      { environmentId, input },
      { reportFailure: false, reportDefect: false },
    ).then(AsyncResult.isSuccess),
  );
  let reportTimer: ReturnType<typeof setTimeout> | null = null;
  // The install's device id, kept in secure storage, so a reload replaces its earlier report.
  let clientId: string | null = null;
  const reportNow = () => {
    if (reportTimer !== null) clearTimeout(reportTimer);
    reportTimer = null;
    const preferences = appAtomRegistry.get(mobilePreferencesAtom);
    if (clientId === null || !AsyncResult.isSuccess(preferences)) return;
    report(liveOwnEnvironmentIds(), currentReport(clientId, preferences.value));
  };
  void loadOrCreateAgentAwarenessDeviceId()
    .catch(() => uuidv4())
    .then((id) => {
      clientId = id;
      reportNow();
    });
  const reportSoon = () => {
    if (reportTimer !== null) clearTimeout(reportTimer);
    reportTimer = setTimeout(reportNow, REPORT_DELAY_MS);
  };

  const unsubscribes = [
    appAtomRegistry.subscribe(environmentServerConfigsAtom, adopt, { immediate: true }),
    appAtomRegistry.subscribe(mobilePreferencesAtom, () => {
      adopt();
      reportSoon();
    }),
    // A new connection starts with no report on the server, so it gets one right away.
    appAtomRegistry.subscribe(liveOwnEnvironmentsKeyAtom, reportNow),
  ];
  reportNow();
  return () => {
    if (reportTimer !== null) clearTimeout(reportTimer);
    for (const unsubscribe of unsubscribes) unsubscribe();
  };
}
