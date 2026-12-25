import { requireOptionalNativeModule } from "expo";

export type MicMode = "headsetOnTurn" | "phone" | "headsetAlways";

interface Subscription {
  remove(): void;
}

/** `modules/t3-voice-audio`: iOS only; voice mode is not offered where it is missing. */
interface VoiceAudioModule {
  requestPermission(): Promise<boolean>;
  start(micMode: MicMode, lockScreen: boolean): void;
  stop(): void;
  setMicMode(micMode: MicMode): void;
  setLockScreen(on: boolean): void;
  startCapture(): void;
  stopCapture(after: number): void;
  enqueueSpeech(base64: string, rate: number): void;
  stopSpeech(): void;
  /** The mic in use, e.g. "BluetoothHFP:AirPods Pro". */
  inputRoute(): string;
  whenSpeechDone(): Promise<boolean>;
  beep(freqs: ReadonlyArray<number>): Promise<boolean>;
  /** Lock screen and Control Center. */
  setNowPlaying(title: string, subtitle: string): void;
  addListener(event: "micFrame", listener: (event: { data: string }) => void): Subscription;
  addListener(event: "remote", listener: (event: { action: string }) => void): Subscription;
  addListener(event: "log", listener: (event: { text: string }) => void): Subscription;
}

export const voiceAudio = requireOptionalNativeModule<VoiceAudioModule>("T3VoiceAudio");
