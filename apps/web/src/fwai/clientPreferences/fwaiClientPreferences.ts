// fwai: web and desktop take the preferences their own environments push, once per push, and
// report what they have in effect (dobig/fwai_code#631). Shared environments are someone else's:
// their pushes are ignored and they get no report.
import {
  createFwaiClientPreferencesReportCommand,
  createFwaiClientPreferencesReporter,
  type FwaiAdoptedClientPreferences,
  fwaiAdoptedAfterOwnWrite,
  fwaiClientPreferencesToAdopt,
} from "@t3tools/client-runtime/fwai/client-preferences";
import { runAtomCommand } from "@t3tools/client-runtime/state/runtime";
import {
  type ClientSettings,
  type EnvironmentId,
  FWAI_WEB_PREFERENCE_KEYS,
  fwaiClientPreferenceProblem,
  type FwaiClientPreferencesReport,
  type FwaiWebPreferenceKey,
} from "@t3tools/contracts";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import * as Schema from "effect/Schema";

import { APP_VERSION } from "../../branding";
import { clientPresentationMetadata } from "../../connection/clientMetadata";
import { connectionAtomRuntime } from "../../connection/runtime";
import { isElectron } from "../../env";
import {
  ensureClientSettingsHydrated,
  getClientSettings,
  getClientSettingsHydratedSnapshot,
  persistClientSettingsUpdate,
  subscribeClientSettings,
  subscribeClientSettingsHydration,
} from "../../hooks/useSettings";
import { randomUUID } from "../../lib/utils";
import { appAtomRegistry } from "../../rpc/atomRegistry";
import { environmentServerConfigsAtom } from "../../state/server";
import { readIsSharedEnvironment } from "../../state/sharing";
import { liveShellEnvironmentIdsAtom } from "../../state/shell";
import { FWAI_WEB_PREFERENCES } from "./webPreferences";

const ADOPTED_STORAGE_KEY = "t3code:fwai-client-preferences-adopted:v1";
const CLIENT_ID_STORAGE_KEY = "t3code:fwai-client-id:v1";
/** Coalesces a burst of local changes, such as dragging a slider, into one report. */
const REPORT_DELAY_MS = 1000;

const AdoptedSchema = Schema.Record(Schema.String, Schema.String);
const decodeAdopted = Schema.decodeUnknownOption(Schema.fromJsonString(AdoptedSchema));

const reportCommand = createFwaiClientPreferencesReportCommand(connectionAtomRuntime);

function readStorage(key: string): string | null {
  try {
    return window.localStorage.getItem(key);
  } catch {
    return null;
  }
}

function writeStorage(key: string, value: string): boolean {
  try {
    window.localStorage.setItem(key, value);
    return true;
  } catch {
    return false;
  }
}

function readAdopted(): FwaiAdoptedClientPreferences {
  const stored = readStorage(ADOPTED_STORAGE_KEY);
  if (stored === null) return {};
  const decoded = decodeAdopted(stored);
  return decoded._tag === "Some" ? decoded.value : {};
}

let clientId: string | null = null;
function readClientId(): string {
  if (clientId !== null) return clientId;
  const stored = readStorage(CLIENT_ID_STORAGE_KEY);
  // Storage can be blocked; then this page load is its own client.
  clientId = stored ?? randomUUID();
  if (stored === null) writeStorage(CLIENT_ID_STORAGE_KEY, clientId);
  return clientId;
}

function ownEnvironmentIds(environmentIds: Iterable<EnvironmentId>): Set<EnvironmentId> {
  return new Set([...environmentIds].filter((id) => !readIsSharedEnvironment(id)));
}

function ownPushes() {
  const configs = appAtomRegistry.get(environmentServerConfigsAtom);
  return [...ownEnvironmentIds(configs.keys())].map(
    (id) => configs.get(id)?.settings.fwaiClientPreferences,
  );
}

let adopting = false;
let adoptAgain = false;

async function adopt(): Promise<void> {
  if (adopting) {
    adoptAgain = true;
    return;
  }
  const adoption = fwaiClientPreferencesToAdopt({
    pushes: ownPushes(),
    blocks: ["clientSettings", "webPreferences"],
    adopted: readAdopted(),
  });
  if (adoption === null) return;
  adopting = true;
  try {
    const settings = adoption.values.clientSettings;
    if (settings !== undefined) {
      await persistClientSettingsUpdate((current): ClientSettings => ({
        ...current,
        ...(settings as Partial<ClientSettings>),
      }));
    }
    for (const [key, value] of Object.entries(adoption.values.webPreferences ?? {})) {
      const preference = FWAI_WEB_PREFERENCES[key as FwaiWebPreferenceKey];
      // A value this client cannot read stays adopted, so it is not tried again.
      const checked = preference.check(value);
      if (checked._tag === "Some") preference.apply(checked.value);
    }
    // Recorded after the values, so a failed save is adopted again on the next config change.
    writeStorage(ADOPTED_STORAGE_KEY, JSON.stringify(adoption.adopted));
  } catch (error) {
    console.error("[fwai] Could not adopt pushed client preferences.", error);
  } finally {
    adopting = false;
    if (adoptAgain) {
      adoptAgain = false;
      void adopt();
    }
  }
}

function readWebPreferences(): Record<string, Schema.Json> {
  const preferences: Record<string, Schema.Json> = {};
  for (const key of FWAI_WEB_PREFERENCE_KEYS) {
    const value = FWAI_WEB_PREFERENCES[key].read();
    if (value !== undefined) preferences[key] = value as Schema.Json;
  }
  return preferences;
}

function clientName(): string {
  const metadata = clientPresentationMetadata({
    appVersion: APP_VERSION,
    hosted: !isElectron,
    identity: {
      userAgent: navigator.userAgent,
      platform: navigator.platform,
      maxTouchPoints: navigator.maxTouchPoints,
    },
    desktopBridge: window.desktopBridge,
  });
  const os = metadata.os ?? "Unknown";
  return isElectron ? os : `${metadata.browser ?? "Browser"} on ${os}`;
}

function currentReport(): FwaiClientPreferencesReport {
  return {
    clientId: readClientId(),
    kind: isElectron ? "desktop" : "web",
    name: clientName().slice(0, 128),
    clientSettings: JSON.parse(JSON.stringify(getClientSettings())) as Schema.JsonObject,
    webPreferences: readWebPreferences(),
  };
}

/**
 * Applies values a tool asked this client for, as its settings screens would, and answers what it
 * has in effect with the `block/key` of each value it did not take (mobile's, or invalid).
 */
export async function applyFwaiClientPreferenceValues(values: {
  readonly clientSettings?: Readonly<Record<string, unknown>>;
  readonly webPreferences?: Readonly<Record<string, unknown>>;
  readonly mobilePreferences?: Readonly<Record<string, unknown>>;
}): Promise<{ readonly report: FwaiClientPreferencesReport; readonly rejected: Array<string> }> {
  // The saved settings first: a change and the report go on what the user has, not defaults.
  await ensureClientSettingsHydrated();
  const rejected = Object.keys(values.mobilePreferences ?? {}).map(
    (key) => `mobilePreferences/${key}`,
  );
  const taken: Array<string> = [];
  const settings: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(values.clientSettings ?? {})) {
    if (fwaiClientPreferenceProblem("clientSettings", key, value) === null) {
      settings[key] = value;
      taken.push(`clientSettings/${key}`);
    } else rejected.push(`clientSettings/${key}`);
  }
  if (Object.keys(settings).length > 0) {
    await persistClientSettingsUpdate((current): ClientSettings => ({
      ...current,
      ...(settings as Partial<ClientSettings>),
    }));
  }
  for (const [key, value] of Object.entries(values.webPreferences ?? {})) {
    const preference = FWAI_WEB_PREFERENCES[key as FwaiWebPreferenceKey];
    const checked =
      preference === undefined || fwaiClientPreferenceProblem("webPreferences", key, value) !== null
        ? undefined
        : preference.check(value);
    if (checked?._tag === "Some") {
      preference.apply(checked.value);
      taken.push(`webPreferences/${key}`);
    } else rejected.push(`webPreferences/${key}`);
  }
  // What the user's tool set now outlives the pushes made before it.
  const adopted = fwaiAdoptedAfterOwnWrite({
    pushes: ownPushes(),
    keys: taken,
    adopted: readAdopted(),
  });
  if (adopted !== null) writeStorage(ADOPTED_STORAGE_KEY, JSON.stringify(adopted));
  return { report: currentReport(), rejected };
}

const report = createFwaiClientPreferencesReporter((environmentId, input) =>
  runAtomCommand(
    appAtomRegistry,
    reportCommand,
    { environmentId, input },
    { reportFailure: false, reportDefect: false },
  ).then(AsyncResult.isSuccess),
);

let reportTimer: ReturnType<typeof setTimeout> | null = null;

function reportNow(): void {
  if (reportTimer !== null) clearTimeout(reportTimer);
  reportTimer = null;
  // Defaults are not what the user has; wait until their settings are read.
  if (!getClientSettingsHydratedSnapshot()) return;
  report(ownEnvironmentIds(appAtomRegistry.get(liveShellEnvironmentIdsAtom)), currentReport());
}

function reportSoon(): void {
  if (reportTimer !== null) clearTimeout(reportTimer);
  reportTimer = setTimeout(reportNow, REPORT_DELAY_MS);
}

/** Adopts pushes as environments' settings arrive and reports on each connection and change. */
export function startFwaiClientPreferences(): () => void {
  const unsubscribes = [
    appAtomRegistry.subscribe(environmentServerConfigsAtom, () => void adopt()),
    // A new connection starts with no report on the server, so it gets one right away.
    appAtomRegistry.subscribe(liveShellEnvironmentIdsAtom, reportNow),
    // Without saved settings, hydration changes no settings; it only lets the first report go.
    subscribeClientSettingsHydration(reportNow),
    subscribeClientSettings(reportSoon),
    ...FWAI_WEB_PREFERENCE_KEYS.map((key) => FWAI_WEB_PREFERENCES[key].subscribe(reportSoon)),
  ];
  void adopt();
  reportNow();
  return () => {
    if (reportTimer !== null) clearTimeout(reportTimer);
    for (const unsubscribe of unsubscribes) unsubscribe();
  };
}
