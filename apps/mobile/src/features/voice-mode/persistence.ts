/**
 * Voice mode's files: the brain's state, what was heard and said, the settings and the
 * diagnostics log. They live in Documents, so they survive app updates.
 * The brain reads its state synchronously, so everything is loaded once before it starts
 * and written back in the background.
 */
import type { HistoryEvent, VoiceHistory } from "@t3tools/shared/voice/hub";
import type { VoiceState, VoiceStateStore } from "@t3tools/shared/voice/sessions";
import { Directory, File, Paths } from "expo-file-system";

import { writeFileAtomically } from "../../lib/atomic-file";
import type { MicMode } from "./nativeAudio";

export interface VoiceSettings {
  /** Voice mode stays on across app restarts until turned off. */
  readonly enabled: boolean;
  /** After news is read, listen a few seconds for a reply to it. */
  readonly followup: boolean;
  /** How long the reply window waits for a first word, counted from the beep. */
  readonly followupSeconds: number;
  readonly micMode: MicMode;
  /** Keep the phone mic open while idle, so turns work with the screen locked. */
  readonly lockScreen: boolean;
  /** Read out news from every session, not only the current one. */
  readonly announceAll: boolean;
}

export const DEFAULT_VOICE_SETTINGS: VoiceSettings = {
  enabled: false,
  followup: true,
  followupSeconds: 4,
  micMode: "headsetOnTurn",
  lockScreen: true,
  announceAll: false,
};

const HISTORY_LIMIT = 100;
export const DEBUG_LIMIT = 300;

interface Saved {
  readonly state?: VoiceState;
  readonly history?: ReadonlyArray<HistoryEvent>;
  readonly settings?: Partial<VoiceSettings>;
  /** Diagnostics lines, oldest first. */
  readonly debug?: ReadonlyArray<string>;
  /** The user's speaking level (RMS) per mic, learned from their turns. */
  readonly voiceLevels?: Readonly<Record<string, number>>;
}

function file(): File {
  const directory = new Directory(Paths.document, "voice-mode");
  directory.create({ idempotent: true, intermediates: true });
  return new File(directory, "voice.json");
}

export class VoicePersistence implements VoiceHistory {
  private state: VoiceState = {};
  private history: Array<HistoryEvent> = [];
  private debugLines: Array<string> = [];
  private voiceLevels: Record<string, number> = {};
  settings: VoiceSettings = DEFAULT_VOICE_SETTINGS;
  private writing: Promise<void> = Promise.resolve();
  private dirty = false;
  /** Nothing is written until the saved file is read, or the write would replace it. */
  private loaded = false;
  private changedWhileLoading = false;

  async preload(): Promise<void> {
    await this.read();
    this.loaded = true;
    if (this.changedWhileLoading) this.flush();
  }

  private async read(): Promise<void> {
    try {
      const target = file();
      if (!target.exists) return;
      const saved = JSON.parse(await target.text()) as Saved;
      this.state = saved.state ?? {};
      this.history = [...(saved.history ?? [])].slice(-HISTORY_LIMIT);
      this.settings = { ...DEFAULT_VOICE_SETTINGS, ...saved.settings };
      this.voiceLevels = { ...saved.voiceLevels };
      // Lines logged while the file was loading come after the saved ones.
      this.debugLines = [...(saved.debug ?? []), ...this.debugLines].slice(-DEBUG_LIMIT);
    } catch {
      // A damaged file starts voice mode afresh.
    }
  }

  /** `VoiceStateStore.load`: the brain's state as loaded. */
  readState(): VoiceState {
    return this.state;
  }

  save(state: VoiceState): void {
    this.state = state;
    this.flush();
  }

  add(kind: HistoryEvent["kind"], text: string, session: string | null = null): void {
    this.history.push({ at: Date.now() / 1000, kind, text, session });
    if (this.history.length > HISTORY_LIMIT)
      this.history.splice(0, this.history.length - HISTORY_LIMIT);
    this.flush();
  }

  recent(): ReadonlyArray<HistoryEvent> {
    return this.history;
  }

  addDebug(text: string): void {
    this.debugLines.push(text);
    if (this.debugLines.length > DEBUG_LIMIT)
      this.debugLines.splice(0, this.debugLines.length - DEBUG_LIMIT);
    this.flush();
  }

  /** Oldest first. */
  debugLog(): ReadonlyArray<string> {
    return this.debugLines;
  }

  voiceLevel(mic: string): number | null {
    return this.voiceLevels[mic] ?? null;
  }

  /** Blends a turn's level into the mic's, so one shouted or whispered turn moves it a little. */
  learnVoiceLevel(mic: string, level: number): void {
    const old = this.voiceLevels[mic];
    this.voiceLevels = { ...this.voiceLevels, [mic]: old ? 0.7 * old + 0.3 * level : level };
    this.flush();
  }

  setSettings(settings: VoiceSettings): void {
    this.settings = settings;
    this.flush();
  }

  private flush(): void {
    if (!this.loaded) {
      this.changedWhileLoading = true;
      return;
    }
    if (this.dirty) return;
    this.dirty = true;
    this.writing = this.writing.then(async () => {
      this.dirty = false;
      const saved: Saved = {
        state: this.state,
        history: this.history,
        settings: this.settings,
        debug: this.debugLines,
        voiceLevels: this.voiceLevels,
      };
      await writeFileAtomically(file(), JSON.stringify(saved)).catch(() => {});
    });
  }
}

/** The brain's store: `load` must be synchronous, so it hands back what was preloaded. */
export function stateStore(persistence: VoicePersistence): VoiceStateStore {
  return { load: () => persistence.readState(), save: (state) => persistence.save(state) };
}
