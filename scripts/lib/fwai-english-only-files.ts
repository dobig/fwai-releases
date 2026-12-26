// fwai: fwai-only screens and helpers whose copy is English until fwai is translated; upstream
// files are never listed, so `t3code/no-untranslated-copy` still covers every upstream string and
// fwai copy inside upstream files. Remove a file once its copy goes through msg()/gt()/<T>.
export const FWAI_ENGLISH_ONLY_FILES: ReadonlyArray<string> = [
  "apps/mobile/src/features/cloud/FwaiAccountGate.tsx",
  "apps/mobile/src/features/cloud/useFwaiGatewayRouting.ts",
  "apps/mobile/src/features/personalAgent/PersonalAgentHomeRow.tsx",
  "apps/mobile/src/features/personalAgent/personalAgentActions.ts",
  "apps/mobile/src/features/settings/SettingsAgentRouteScreen.tsx",
  "apps/mobile/src/features/settings/SettingsSecretsRouteScreen.tsx",
  "apps/mobile/src/features/settings/SettingsSecretsSyncSection.tsx",
  "apps/mobile/src/features/settings/SettingsSharingRouteScreen.tsx",
  "apps/mobile/src/features/settings/SettingsTeamRouteScreen.tsx",
  "apps/mobile/src/features/sharing/ThreadShareSheet.tsx",
  "apps/mobile/src/features/sharing/ThreadShareStatusBar.tsx",
  "apps/mobile/src/features/threads/AgentRequestSections.tsx",
  "apps/mobile/src/features/threads/SharedThreadSections.tsx",
  "apps/mobile/src/features/threads/ThreadInviteRouteScreen.tsx",
  "apps/mobile/src/features/threads/ThreadLinkPickerSheet.tsx",
  "apps/mobile/src/features/threads/ThreadLinksSheet.tsx",
  "apps/mobile/src/features/threads/thread-links.ts",
  "apps/mobile/src/features/threads/use-composer-team-commands.ts",
  "apps/mobile/src/features/threads/useThreadQuota.ts",
  "apps/mobile/src/features/voice-mode/VoiceModeScreen.tsx",
  "apps/mobile/src/features/voice-mode/VoiceModeSettings.tsx",
  "packages/client-runtime/src/account/fwaiAccountSession.ts",
  "packages/client-runtime/src/sharing/personalAgent.ts",
];
