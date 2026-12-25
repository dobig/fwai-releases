import AVFoundation
import ExpoModulesCore
import MediaPlayer

/// Voice mode's audio: the microphone as 100 ms frames of 16 kHz PCM, speech playback,
/// beeps, and the headset buttons (one press talks, two read the inbox, three replay).
/// Audio crosses to JavaScript as base64, about 4 kB ten times a second.
@ExpoModule("T3VoiceAudio")
public final class T3VoiceAudioModule: Module {
  private lazy var audio: T3VoiceAudioController = {
    let audio = T3VoiceAudioController()
    audio.onLog = { [weak self] text in self?.sendEvent("log", ["text": text]) }
    audio.onMicFrame = { [weak self] frame in
      self?.sendEvent("micFrame", ["data": frame.base64EncodedString()])
    }
    return audio
  }()
  private var remoteTargets: [(MPRemoteCommand, Any)] = []
  private var nowPlayingTitle = "fwai 语音"
  private var nowPlayingSubtitle = ""

  public func definition() -> ModuleDefinition {
    Events("micFrame", "remote", "log")

    AsyncFunction("requestPermission") { () async -> Bool in
      await T3VoiceAudioController.requestPermission()
    }

    Function("start") { (micMode: String, lockScreen: Bool) in
      DispatchQueue.main.async {
        self.audio.setMicMode(T3VoiceAudioController.MicMode(rawValue: micMode) ?? .headsetOnTurn)
        self.audio.setLockScreen(lockScreen)
        self.audio.resume()
        self.enableRemoteCommands()
      }
    }

    Function("stop") {
      DispatchQueue.main.async {
        self.disableRemoteCommands()
        self.audio.suspend()
      }
    }

    Function("setMicMode") { (micMode: String) in
      DispatchQueue.main.async {
        self.audio.setMicMode(T3VoiceAudioController.MicMode(rawValue: micMode) ?? .headsetOnTurn)
      }
    }

    Function("setLockScreen") { (on: Bool) in
      DispatchQueue.main.async { self.audio.setLockScreen(on) }
    }

    Function("startCapture") {
      DispatchQueue.main.async { self.audio.startCapture() }
    }

    Function("stopCapture") { (after: Double) in
      DispatchQueue.main.async { self.audio.stopCapture(after: after) }
    }

    Function("enqueueSpeech") { (base64: String, rate: Double) in
      guard let data = Data(base64Encoded: base64) else { return }
      DispatchQueue.main.async { self.audio.enqueueSpeech(data, rate: rate) }
    }

    // Which mic is in use, e.g. "BluetoothHFP:AirPods Pro": voice levels are kept per mic.
    Function("inputRoute") { () -> String in
      guard let input = AVAudioSession.sharedInstance().currentRoute.inputs.first else { return "none" }
      return "\(input.portType.rawValue):\(input.portName)"
    }

    Function("stopSpeech") {
      DispatchQueue.main.async { self.audio.stopSpeech() }
    }

    /// Resolves once everything queued so far has been heard; never if more speech follows.
    AsyncFunction("whenSpeechDone") { (promise: Promise) in
      DispatchQueue.main.async { self.audio.whenSpeechDone { promise.resolve(true) } }
    }

    /// Resolves once the beep has been heard (played back, plus the output delay).
    AsyncFunction("beep") { (freqs: [Double], promise: Promise) in
      DispatchQueue.main.async {
        guard self.audio.running else { return promise.resolve(false) }
        self.audio.beep(freqs) { promise.resolve(true) }
      }
    }

    // Lock screen and Control Center: what voice is doing, and what it last heard or said.
    Function("setNowPlaying") { (title: String, subtitle: String) in
      DispatchQueue.main.async {
        self.nowPlayingTitle = title
        self.nowPlayingSubtitle = subtitle
        self.updateNowPlaying()
      }
    }
  }

  private func enableRemoteCommands() {
    guard remoteTargets.isEmpty else { return updateNowPlaying() }
    let center = MPRemoteCommandCenter.shared()
    let pairs: [(MPRemoteCommand, String)] = [
      (center.togglePlayPauseCommand, "toggle"), (center.playCommand, "play"),
      (center.pauseCommand, "pause"), (center.nextTrackCommand, "next"),
      (center.previousTrackCommand, "previous"),
    ]
    for (command, name) in pairs {
      command.isEnabled = true
      let target = command.addTarget { [weak self] _ in
        self?.sendEvent("remote", ["action": name])
        return .success
      }
      remoteTargets.append((command, target))
    }
    updateNowPlaying()
  }

  private func disableRemoteCommands() {
    for (command, target) in remoteTargets { command.removeTarget(target) }
    remoteTargets.removeAll()
    MPNowPlayingInfoCenter.default().nowPlayingInfo = nil
  }

  private func updateNowPlaying() {
    guard !remoteTargets.isEmpty else { return }
    MPNowPlayingInfoCenter.default().nowPlayingInfo = [
      MPMediaItemPropertyTitle: nowPlayingTitle,
      MPMediaItemPropertyArtist: nowPlayingSubtitle,
      MPNowPlayingInfoPropertyPlaybackRate: 1.0,
    ]
  }
}
