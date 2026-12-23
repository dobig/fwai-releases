/// <reference types="vite-plus/client" />

import type { DesktopBridge, ThreadId } from "@t3tools/contracts";

interface ImportMetaEnv {
  readonly VITE_HTTP_URL: string;
  readonly VITE_WS_URL: string;
  readonly VITE_HOSTED_APP_URL: string;
  readonly VITE_HOSTED_APP_CHANNEL: string;
  readonly VITE_RELEASE_CHANNEL: string;
  readonly VITE_T3CODE_FWAI_GATEWAY_URL: string;
  readonly VITE_T3CODE_FWAI_CLOUD_URL: string; // fwai: cloud environment
  readonly VITE_T3CODE_FWAI_CLIENT_ID: string;
  /** fwai: picks the desktop app a Codex sign-in hands off to (`fwai` or `fwai-staging`). */
  readonly VITE_T3CODE_FWAI_STAGE: string;
  readonly VITE_T3CODE_FWAI_CHAT_FIXTURE: string; // fwai: "1" shows the local chat fixture in dev
  readonly VITE_T3CODE_FWAI_FOCUS_FIXTURE: string; // fwai: "1" shows the local Focus fixture in dev
  readonly VITE_RELAY_OTLP_TRACES_URL: string;
  readonly VITE_RELAY_OTLP_TRACES_DATASET: string;
  readonly VITE_RELAY_OTLP_TRACES_TOKEN: string;
  readonly T3CODE_DESKTOP_UPDATE_REPOSITORY: string;
  readonly APP_VERSION: string;
}

interface ImportMeta {
  readonly env: ImportMetaEnv;
}

declare global {
  interface Window {
    desktopBridge?: DesktopBridge;
    /** Dev builds only, from DevReplayHost. Agents call these from the browser console. */
    t3dev?: {
      readonly replayScenarios: () => ReadonlyArray<string>;
      readonly replay: (scenario?: string) => Promise<ThreadId>;
    };
  }
}
