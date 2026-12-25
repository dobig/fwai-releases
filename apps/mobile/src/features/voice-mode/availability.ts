/**
 * Whether voice mode exists: off in store builds until voice, which runs Doubao's LLM on our
 * key, has a China mainland generative-AI filing. EXPO_PUBLIC_FWAI_VOICE_MODE=1 opts a build in;
 * then it needs the native audio module (iOS). Whether the relay serves voice to this account is
 * shown inside the tab, so a refusal can be seen.
 */
import { voiceAudio } from "./nativeAudio";

const voiceModeShipped = process.env.EXPO_PUBLIC_FWAI_VOICE_MODE === "1";

export function voiceModeAvailable(): boolean {
  return voiceModeShipped && voiceAudio !== null;
}
