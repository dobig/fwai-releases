export interface FwaiRunningUpdate {
  readonly isEnabled: boolean;
  readonly isEmbeddedLaunch: boolean;
  readonly createdAt: Date | null;
}

export function fwaiOtaUpdateTimeLabel(
  update: FwaiRunningUpdate,
  options: { readonly dev: boolean; readonly locale: string },
): string | null {
  if (options.dev || !update.isEnabled || update.isEmbeddedLaunch || !update.createdAt) {
    return null;
  }
  return new Intl.DateTimeFormat(options.locale, {
    dateStyle: "medium",
    timeStyle: "short",
  }).format(update.createdAt);
}
