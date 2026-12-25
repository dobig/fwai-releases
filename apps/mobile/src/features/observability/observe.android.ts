// Android does not link expo-observe (apps/mobile/package.json): its native module needs an
// EAS project id, which fwai has none of, so crash reporting is iOS only.
export const crashReportingAvailable = false;

export function reportError(_error: unknown) {}

export function setCrashReportsEnabled(_enabled: boolean): Promise<void> {
  return Promise.resolve();
}
