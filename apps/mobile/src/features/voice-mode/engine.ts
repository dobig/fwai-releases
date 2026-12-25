/**
 * Voice mode: the brain from `@t3tools/shared/voice` running on the phone across every
 * connected computer, Doubao through the relay, and the turn state machine VoicePilot had
 * (idle → starting → listening → thinking → idle). The hub's socket protocol stays, with
 * this module as its only, in-process client. See docs/fwai/voice-mobile.md.
 */
import {
  DEFAULT_VOICE_CONFIG,
  TTS_SAMPLE_RATE,
  type VoiceConfig,
} from "@t3tools/shared/voice/config";
import { EndOfSpeech } from "@t3tools/shared/voice/endOfSpeech";
import { type HistoryEvent, type VoiceConnection, VoiceHub } from "@t3tools/shared/voice/hub";
import { DoubaoLlm } from "@t3tools/shared/voice/llm";
import { type Logger, type SessionRow, Sessions } from "@t3tools/shared/voice/sessions";
import { Speaker } from "@t3tools/shared/voice/speaker";
import { decodeBase64 } from "@t3tools/shared/voice/tts";
import { managedRelaySessionAtom } from "@t3tools/client-runtime/relay";

import {
  acquireAudioSession,
  hasAudioSessionOwner,
  isAudioSessionOwner,
  releaseAudioSession,
} from "../../lib/audioSession";
import { appAtomRegistry } from "../../state/atom-registry";
import { mobileT3, watchEnvironments } from "./mobileT3";
import { voiceAudio } from "./nativeAudio";
import {
  DEBUG_LIMIT,
  DEFAULT_VOICE_SETTINGS,
  stateStore,
  VoicePersistence,
  type VoiceSettings,
} from "./persistence";
import { probeVoice, voiceRelay } from "./relay";
import { synthesize, transcribe } from "./transports";

const POLL_MILLIS = 2_000;
const PROBE_MILLIS = 5 * 60 * 1000;
const REACQUIRE_MILLIS = 3_000;
const LEVEL_MILLIS = 90;
export const LEVEL_BARS = 5;
const VERSION = "mobile";

export type TurnState = "idle" | "starting" | "listening" | "thinking";

export interface VoiceEntry {
  readonly id: string;
  readonly kind: "heard" | "said" | "error";
  readonly text: string;
  readonly at: number;
  readonly session: string | null;
}

export interface VoiceModeState {
  /** The relay offers voice to this account. */
  readonly available: boolean;
  /** Why voice cannot start, when it cannot. */
  readonly problem: string | null;
  readonly running: boolean;
  /** Another part of the app (dictation, a video) has the audio for now. */
  readonly suspended: boolean;
  readonly turn: TurnState;
  /** Speech is playing; a press cuts it off. */
  readonly speaking: boolean;
  /** What recognition has so far while the user talks. */
  readonly partial: string;
  /** Recent mic loudness, 0 to 1, newest last, while listening. */
  readonly levels: ReadonlyArray<number>;
  readonly testing: boolean;
  readonly replyingTo: string | null;
  readonly current: string;
  readonly sessions: ReadonlyArray<SessionRow>;
  readonly passive: boolean;
  readonly detailed: boolean;
  readonly entries: ReadonlyArray<VoiceEntry>;
  readonly settings: VoiceSettings;
  readonly micAllowed: boolean;
  readonly debug: ReadonlyArray<{ readonly id: string; readonly text: string }>;
}

const INITIAL: VoiceModeState = {
  available: false,
  problem: null,
  running: false,
  suspended: false,
  turn: "idle",
  speaking: false,
  partial: "",
  levels: [],
  testing: false,
  replyingTo: null,
  current: "",
  sessions: [],
  passive: false,
  detailed: false,
  entries: [],
  settings: DEFAULT_VOICE_SETTINGS,
  micAllowed: true,
  debug: [],
};

/** A falling two-tone: something meant to be heard was not. */
const ERROR_BEEP = [440, 330];
const SELF_TEST_TEXT = "语音正常。能听到这句话，说明中转和语音合成都是通的。";

const TURN_WORDS: Record<TurnState, string> = {
  idle: "fwai 语音",
  starting: "在听",
  listening: "在听",
  thinking: "在想",
};

const BASE64 = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";

function encodeBase64(bytes: Uint8Array): string {
  let out = "";
  for (let i = 0; i < bytes.length; i += 3) {
    const a = bytes[i]!;
    const b = bytes[i + 1];
    const c = bytes[i + 2];
    out += BASE64[a >> 2]!;
    out += BASE64[((a & 3) << 4) | ((b ?? 0) >> 4)]!;
    out += b === undefined ? "=" : BASE64[((b & 15) << 2) | ((c ?? 0) >> 6)]!;
    out += c === undefined ? "=" : BASE64[c & 63]!;
  }
  return out;
}

const pad = (n: number) => String(n).padStart(2, "0");

/** Lines span days once they are kept, so they carry the date. */
function stamp(at: Date): string {
  return `${pad(at.getMonth() + 1)}-${pad(at.getDate())} ${pad(at.getHours())}:${pad(at.getMinutes())}:${pad(at.getSeconds())}`;
}

const errorText = (error: unknown) => (error instanceof Error ? error.message : String(error));

let entrySerial = 0;
const entryId = () => `e${++entrySerial}`;

class VoiceModeEngine {
  private state: VoiceModeState = INITIAL;
  private readonly listeners = new Set<() => void>();
  private readonly persistence = new VoicePersistence();
  private loaded: Promise<void> | null = null;
  private relayOffered = false;
  /** The Voice tab is turned on in Settings. */
  private allowed = false;
  private probedAt = 0;

  private hub: VoiceHub | null = null;
  private sessions: Sessions | null = null;
  private connection: VoiceConnection | null = null;
  private abort: AbortController | null = null;
  private releases: Array<() => void> = [];
  private audioToken: ReturnType<typeof acquireAudioSession> | null = null;
  private speechFollowup: string | null = null;
  private speechRate = TTS_SAMPLE_RATE;
  private lastPress = 0;
  /** This turn's end-of-speech detector and the mic it hears, for the per-mic voice level. */
  private detector: EndOfSpeech | null = null;
  private turnMic: string | null = null;

  subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  };

  getSnapshot = (): VoiceModeState => this.state;

  private set(patch: Partial<VoiceModeState>): void {
    this.state = { ...this.state, ...patch };
    this.showOnLockScreen();
    for (const listener of this.listeners) listener();
  }

  private nowPlaying = "";

  /** Lock screen and Control Center: what voice is doing and the last thing heard or said. */
  private showOnLockScreen(): void {
    const { running, turn, speaking, partial, entries, current } = this.state;
    if (!running) return;
    const title = speaking ? "在念" : TURN_WORDS[turn];
    const subtitle = (turn !== "idle" && partial) || entries[0]?.text || current;
    const key = `${title}\n${subtitle}`;
    if (key === this.nowPlaying) return;
    this.nowPlaying = key;
    voiceAudio?.setNowPlaying(title, subtitle);
  }

  private readonly logger: Logger = {
    info: (message) => this.debug(message),
    warn: (message, error) =>
      this.debug(
        `${message}${error ? `: ${error instanceof Error ? error.message : String(error)}` : ""}`,
      ),
  };

  /** Kept across restarts and app updates; the newest lines show first. */
  debug(text: string): void {
    const line = `${stamp(new Date())} ${text}`;
    this.persistence.addDebug(line);
    this.set({
      debug: [{ id: entryId(), text: line }, ...this.state.debug].slice(0, DEBUG_LIMIT),
    });
  }

  private debugEntries(): VoiceModeState["debug"] {
    return [...this.persistence.debugLog()].reverse().map((text) => ({ id: entryId(), text }));
  }

  private ensureLoaded(): Promise<void> {
    this.loaded ??= this.persistence.preload().then(() => {
      this.set({
        settings: this.persistence.settings,
        entries: this.historyEntries(),
        debug: this.debugEntries(),
      });
      this.debug("app started");
    });
    return this.loaded;
  }

  setAllowed(allowed: boolean): void {
    this.allowed = allowed;
    if (!allowed && this.state.running) this.stop(false);
  }

  /** Asks the relay (at most every five minutes) whether voice is offered; starts voice mode if it was on. */
  async refreshAvailability(force = false): Promise<void> {
    await this.ensureLoaded();
    if (voiceAudio === null) return this.setAvailable(false, "这台设备不支持语音模式");
    if (appAtomRegistry.get(managedRelaySessionAtom) === null) {
      // Signed out: nothing to offer until the next sign-in asks again.
      this.probedAt = 0;
      if (this.state.running) this.stop();
      return this.setAvailable(false, "先登录 fwai 账号");
    }
    if (!force && Date.now() - this.probedAt < PROBE_MILLIS) return;
    const { offered, problem } = await probeVoice();
    if (problem) this.debug(`voice offer: ${problem}`);
    if (offered === null) return this.set({ problem });
    this.probedAt = Date.now();
    this.relayOffered = offered;
    this.setAvailable(offered, problem);
    if (offered && this.allowed && this.persistence.settings.enabled && !this.state.running)
      await this.start();
    if (!offered && this.state.running) this.stop();
  }

  private setAvailable(available: boolean, problem: string | null = null): void {
    this.set({ available, problem: available ? null : problem });
  }

  private config = (): VoiceConfig => ({
    ...DEFAULT_VOICE_CONFIG,
    relay: this.relayOffered ? voiceRelay() : null,
    followupSeconds: this.persistence.settings.followupSeconds,
    announceAll: this.persistence.settings.announceAll,
  });

  async start(): Promise<void> {
    await this.ensureLoaded();
    if (this.state.running || voiceAudio === null) return;
    if (!this.relayOffered) await this.refreshAvailability(true);
    if (!this.relayOffered) return;
    const audio = voiceAudio;
    const micAllowed = await audio.requestPermission();
    this.set({ micAllowed });
    if (!micAllowed) return this.debug("microphone permission denied");
    this.updateSettings({ enabled: true });

    const abort = new AbortController();
    this.abort = abort;
    this.releases = [watchEnvironments()];
    const store = stateStore(this.persistence);
    const speaker = new Speaker(
      this.config,
      (config, text) => synthesize(config, text),
      {
        play: (chunks, rate) => this.hub!.play(chunks, rate),
        stop: () => this.hub!.stop(),
        cue: (name) => this.hub!.cue(name),
      },
      (text, followup) => this.hub!.announce(text, followup),
    );
    const sessions = new Sessions({
      config: this.config,
      t3: mobileT3,
      llm: new DoubaoLlm(this.config),
      speaker,
      store,
      logger: this.logger,
    });
    // What finished before voice mode was on is not news.
    sessions.initialized = false;
    const hub = new VoiceHub({
      config: this.config,
      sessions,
      speaker,
      store: this.persistence,
      transcribe,
      endOfSpeech: async (startTimeout) => {
        this.detector = new EndOfSpeech(null, this.config().silenceSeconds, startTimeout);
        this.turnMic = null;
        return this.detector;
      },
      version: VERSION,
      logger: this.logger,
    });
    this.sessions = sessions;
    this.hub = hub;
    this.connection = hub.connect({ send: (message) => this.receive(message) });

    const subscriptions = [
      audio.addListener("micFrame", ({ data }) => {
        const frame = decodeBase64(data);
        this.connection?.receive(frame);
        this.meter(frame);
      }),
      audio.addListener("remote", ({ action }) => this.headset(action)),
      audio.addListener("log", ({ text }) => this.debug(text)),
    ];
    this.releases.push(() => subscriptions.forEach((subscription) => subscription.remove()));

    this.set({ running: true, suspended: false, turn: "idle" });
    this.takeAudio();
    void speaker.run(abort.signal, (error) => this.speechFailed(error));
    void this.loop(abort.signal);
  }

  /** `forget`: turned off by the user, so it does not start again by itself. */
  stop(forget = true): void {
    if (forget) this.updateSettings({ enabled: false });
    if (!this.state.running) return;
    this.abort?.abort();
    this.abort = null;
    this.connection?.close();
    this.connection = null;
    this.releases.forEach((release) => release());
    this.releases = [];
    voiceAudio?.stop();
    if (this.audioToken) void releaseAudioSession(this.audioToken).catch(() => {});
    this.audioToken = null;
    this.hub = null;
    this.sessions = null;
    this.nowPlaying = "";
    this.set({
      running: false,
      suspended: false,
      turn: "idle",
      speaking: false,
      partial: "",
      replyingTo: null,
    });
  }

  /** The mic is live: start from the user's level on it, so other voices are ignored at once. */
  private primeVoiceLevel(): void {
    if (!this.detector || !voiceAudio) return;
    const mic = voiceAudio.inputRoute();
    this.turnMic = mic;
    const level = this.persistence.voiceLevel(mic);
    if (level) this.detector.prime(level);
    this.debug(
      `mic ${mic}: ${level ? `your level ${Math.round(level)}` : "first use, learning your level"}`,
    );
  }

  private learnVoiceLevel(): void {
    const level = this.detector?.voiceLevel;
    if (this.turnMic && level) this.persistence.learnVoiceLevel(this.turnMic, level);
    this.detector = null;
  }

  private meteredAt = 0;

  /** Loudness for the talk button's bars, a few times a second while listening. */
  private meter(frame: Uint8Array): void {
    if (this.state.turn !== "listening") return;
    const now = Date.now();
    if (now - this.meteredAt < LEVEL_MILLIS) return;
    this.meteredAt = now;
    const aligned = frame.byteOffset % 2 === 0 ? frame : frame.slice();
    const samples = new Int16Array(aligned.buffer, aligned.byteOffset, aligned.byteLength >> 1);
    let sum = 0;
    for (const sample of samples) sum += sample * sample;
    const rms = Math.sqrt(sum / Math.max(samples.length, 1)) / 32768;
    // Speech sits around 0.01–0.2 RMS; a log scale spreads that over the bar.
    const level = Math.min(1, Math.max(0, (Math.log10(rms + 1e-4) + 3) / 2.3));
    this.set({ levels: [...this.state.levels, level].slice(-LEVEL_BARS) });
  }

  /** Never fail silently: the text is on screen already, so say it was not read out. */
  private speechFailed(error: unknown): void {
    this.logger.warn("voice playback failed", error);
    this.speechFollowup = null;
    this.add("error", `这条没念出来：${errorText(error)}`);
    this.set({ speaking: false });
    void voiceAudio?.beep(ERROR_BEEP);
  }

  /** Synthesizes and plays a sentence, to check the relay and speech without waiting for news. */
  async selfTest(): Promise<void> {
    if (!this.ready || this.state.testing) return;
    const audio = voiceAudio!;
    this.set({ testing: true });
    try {
      audio.stopSpeech();
      let bytes = 0;
      for await (const chunk of synthesize(this.config(), SELF_TEST_TEXT)) {
        if (bytes === 0) this.set({ speaking: true });
        bytes += chunk.length;
        audio.enqueueSpeech(encodeBase64(chunk), TTS_SAMPLE_RATE);
      }
      if (bytes === 0) throw new Error("没有收到声音");
      this.add("said", "试一下：中转和语音合成都通了。");
      this.debug(`self test: ${bytes} bytes of speech`);
      void audio.whenSpeechDone().then(() => this.set({ speaking: false }));
    } catch (error) {
      this.logger.warn("voice self test failed", error);
      this.add("error", `试一下失败：${errorText(error)}`);
      this.set({ speaking: false });
      void audio.beep(ERROR_BEEP);
    } finally {
      this.set({ testing: false });
    }
  }

  /** Stop talking: cut the current announcement and drop the queued ones. */
  silence(): void {
    if (!this.ready) return;
    this.speechFollowup = null;
    this.send({ type: "silence" });
    voiceAudio?.stopSpeech();
    this.set({ speaking: false });
  }

  /** Voice owns the audio session like dictation or a video would; it gives way to them. */
  private takeAudio(): void {
    const token = acquireAudioSession("recording", () => this.suspendAudio());
    this.audioToken = token;
    const { micMode, lockScreen } = this.persistence.settings;
    voiceAudio?.start(micMode, lockScreen);
    this.set({ suspended: false });
  }

  private suspendAudio(): void {
    voiceAudio?.stop();
    this.audioToken = null;
    this.set({ suspended: true, turn: "idle", replyingTo: null });
    this.debug("audio taken by another part of the app");
  }

  private async loop(signal: AbortSignal): Promise<void> {
    let lastReacquire = 0;
    while (!signal.aborted) {
      try {
        await this.sessions?.poll();
        this.hub?.publishState();
        if (this.state.suspended && Date.now() - lastReacquire > REACQUIRE_MILLIS) {
          lastReacquire = Date.now();
          if (!hasAudioSessionOwner()) this.takeAudio();
        } else if (
          this.audioToken &&
          !isAudioSessionOwner(this.audioToken) &&
          !this.state.suspended
        ) {
          this.suspendAudio();
        }
      } catch (error) {
        this.logger.warn("voice: reading threads failed", error);
      }
      await new Promise((resolve) => setTimeout(resolve, POLL_MILLIS));
    }
  }

  updateSettings(patch: Partial<VoiceSettings>): void {
    const settings = { ...this.persistence.settings, ...patch };
    this.persistence.setSettings(settings);
    this.set({ settings });
    if (!this.state.running || this.state.suspended) return;
    if (patch.micMode !== undefined) voiceAudio?.setMicMode(patch.micMode);
    if (patch.lockScreen !== undefined) voiceAudio?.setLockScreen(patch.lockScreen);
  }

  setPassive(on: boolean): void {
    this.set({ passive: on });
    this.send({ type: "passive", on });
  }

  setDetailed(on: boolean): void {
    this.set({ detailed: on });
    this.send({ type: "detail", on });
  }

  select(id: string): void {
    this.send({ type: "select", id });
  }

  private send(message: Record<string, unknown>): void {
    this.connection?.receive(JSON.stringify(message));
  }

  private receive(message: Record<string, unknown> | Uint8Array): void {
    if (message instanceof Uint8Array) {
      voiceAudio?.enqueueSpeech(encodeBase64(message), this.speechRate);
      return;
    }
    const text = typeof message.text === "string" ? message.text : "";
    switch (message.type) {
      case "live":
        this.primeVoiceLevel();
        // The wait for a first word counts from the beep, not from the first mic frame.
        void voiceAudio?.beep([660, 990]).then(() => this.send({ type: "ready" }));
        return this.set({ turn: "listening" });
      case "mic_stop":
        return this.endTurnLocally();
      case "partial":
        return this.set({ partial: text });
      case "heard":
        this.learnVoiceLevel();
        this.add("heard", text);
        return this.set({ replyingTo: null, turn: "idle", partial: "" });
      case "error":
        this.add("error", text);
        voiceAudio?.stopCapture(0);
        return this.set({ turn: "idle", replyingTo: null, partial: "" });
      case "say":
        this.add("said", text);
        this.speechFollowup =
          typeof message.followup === "string" && message.followup ? message.followup : null;
        return;
      case "audio_end": {
        // The reply window is for the last announcement only.
        const thread = this.persistence.settings.followup ? this.speechFollowup : null;
        this.speechFollowup = null;
        void voiceAudio?.whenSpeechDone().then(() => {
          this.set({ speaking: false });
          if (thread) this.startFollowup(thread);
        });
        return;
      }
      case "nothing":
        return this.set({ replyingTo: null, turn: "idle", partial: "" });
      case "current":
        return this.set({ current: text });
      case "history":
        return;
      case "tag": {
        const session = typeof message.session === "string" ? message.session : null;
        const index = this.state.entries.findIndex((entry) => entry.kind === "heard");
        if (index < 0) return;
        const entries = [...this.state.entries];
        entries[index] = { ...entries[index]!, session };
        return this.set({ entries });
      }
      case "sessions":
        return this.set({ sessions: (message.items as ReadonlyArray<SessionRow>) ?? [] });
      case "audio_start":
        this.speechRate = typeof message.rate === "number" ? message.rate : TTS_SAMPLE_RATE;
        return this.set({ speaking: true });
      case "audio_stop":
        this.speechFollowup = null;
        this.set({ speaking: false });
        return voiceAudio?.stopSpeech();
      case "chime":
        void voiceAudio?.beep([1320, 1760]);
        return;
      case "sent":
        void voiceAudio?.beep([1046]);
        return;
      case "passive":
        return this.set({ passive: Boolean(message.on) });
      case "detail":
        return this.set({ detailed: Boolean(message.on) });
    }
  }

  private historyEntries(): ReadonlyArray<VoiceEntry> {
    return [...this.persistence.recent()].reverse().map((event: HistoryEvent) => ({
      id: entryId(),
      kind: event.kind,
      text: event.text,
      at: event.at * 1000,
      session: event.session,
    }));
  }

  private add(kind: VoiceEntry["kind"], text: string): void {
    const entry = { id: entryId(), kind, text, at: Date.now(), session: null };
    this.set({ entries: [entry, ...this.state.entries].slice(0, 60) });
  }

  private get ready(): boolean {
    return this.state.running && !this.state.suspended && this.connection !== null;
  }

  private startFollowup(thread: string): void {
    if (!this.persistence.settings.followup || !this.ready || this.state.turn !== "idle") return;
    const name = this.state.sessions.find((session) => session.id === thread)?.name ?? "它";
    this.set({ replyingTo: name, turn: "starting", partial: "", levels: [] });
    this.send({
      type: "start",
      followup: thread,
      followupSeconds: this.persistence.settings.followupSeconds,
    });
    voiceAudio?.startCapture();
  }

  toggleTurn(): void {
    if (!this.ready) return;
    switch (this.state.turn) {
      case "idle":
        voiceAudio?.stopSpeech();
        this.set({ replyingTo: null, turn: "starting", partial: "", speaking: false, levels: [] });
        this.send({ type: "start" });
        voiceAudio?.startCapture();
        return;
      case "starting":
      case "listening":
        this.send({ type: "stop" });
        return this.endTurnLocally();
      case "thinking":
        return;
    }
  }

  /** The mic closes: a falling beep says "got it"; the switch back to music mode waits for it. */
  private endTurnLocally(): void {
    if (this.state.turn !== "starting" && this.state.turn !== "listening") return;
    const heard = this.state.turn === "listening";
    if (heard) void voiceAudio?.beep([990, 660]);
    voiceAudio?.stopCapture(heard ? 0.35 : 0);
    this.set({ turn: "thinking" });
  }

  readInbox(): void {
    if (!this.ready) return;
    if (this.state.turn === "starting" || this.state.turn === "listening") {
      voiceAudio?.stopCapture(0);
      this.set({ turn: "idle" });
    }
    this.send({ type: "inbox" });
  }

  replay(): void {
    if (!this.ready || this.state.turn !== "idle") return;
    this.send({ type: "replay" });
  }

  /** One press talks; "next" or a quick second press reads the inbox; "previous" replays. */
  private headset(action: string): void {
    this.debug(`headset: ${action}`);
    if (!this.ready) return;
    const now = Date.now();
    const double = now - this.lastPress < 700;
    this.lastPress = now;
    if (action === "previous" && this.state.turn === "idle") return this.replay();
    if (
      action === "next" ||
      (double && (this.state.turn === "starting" || this.state.turn === "listening"))
    )
      return this.readInbox();
    this.toggleTurn();
  }
}

export const voiceMode = new VoiceModeEngine();
