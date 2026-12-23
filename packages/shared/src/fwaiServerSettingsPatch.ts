import type {
  ProjectSettingsOverrides,
  ServerSettings,
  ServerSettingsPatch,
} from "@t3tools/contracts";

/**
 * fwai: `fwaiMergeProjectSettings` turns a project's entry in `projectSettingsOverrides` into a
 * change on the saved overrides. Applied inside `applyServerSettingsPatch`, which the settings
 * service runs under its write lock, so a concurrent edit to the same project is not lost.
 */
export function fwaiMergeProjectSettingsPatch(
  current: Pick<ServerSettings, "projectSettingsOverrides">,
  patch: ServerSettingsPatch,
): ServerSettingsPatch {
  const { fwaiMergeProjectSettings: merges, ...rest } = patch;
  if (merges === undefined) return patch;
  const entries: Record<string, ProjectSettingsOverrides | null> = {
    ...rest.projectSettingsOverrides,
  };
  for (const [projectId, { reset }] of Object.entries(merges)) {
    const next: Record<string, unknown> = {
      ...(current.projectSettingsOverrides as Readonly<Record<string, ProjectSettingsOverrides>>)[
        projectId
      ],
      ...entries[projectId],
    };
    for (const key of reset) delete next[key];
    entries[projectId] = Object.keys(next).length === 0 ? null : (next as ProjectSettingsOverrides);
  }
  return { ...rest, projectSettingsOverrides: entries } as ServerSettingsPatch;
}

/** fwai: settings a patch replaces whole rather than merging into the saved value. */
export function fwaiServerSettingsReplacements(
  patch: ServerSettingsPatch,
): Partial<Pick<ServerSettings, "usageModelFilter">> {
  if (patch.usageModelFilter === undefined) return {};
  // Undefined drops the key when the settings are normalized.
  return { usageModelFilter: patch.usageModelFilter ?? undefined };
}
