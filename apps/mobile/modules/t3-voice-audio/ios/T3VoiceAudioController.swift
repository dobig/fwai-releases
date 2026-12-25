import AVFoundation

/// Microphone and speaker, both through one always-running AVAudioEngine.
///
/// The engine never stops while the app runs: an active play-and-record session is
/// what lets iOS keep the app alive with the screen locked and keeps it the "now
/// playing" app, so headset buttons come here.
///
/// Bluetooth headsets have two modes, and iOS gives you one or the other:
/// - music (A2DP): the headset's button reaches the app, its mic can't be used;
/// - call (HFP): its mic works, but iOS takes the button as call control.
/// So by default (`.headsetOnTurn`) the headset idles in music mode waiting for the
/// button; a turn switches to its mic (call mode) and the end of the turn switches back.
///
/// Locked screen: iOS won't let a backgrounded app *start* recording (tried: the engine
/// fails with 'what', or records silence). So with `lockScreen` on (the default) the
/// phone's mic keeps recording into the void while idle, and a turn only changes the
/// input; the cost is the mic indicator staying on. Off: idle is playback only, no
/// indicator, but turns only work with the screen on.
final class T3VoiceAudioController {
    enum MicMode: String, CaseIterable {
        case headsetOnTurn  // headset mic during a turn, music mode otherwise
        case phone          // always the phone's mic; headset stays in music mode
        case headsetAlways  // always the headset mic; its button can't reach the app
    }

    static let micRate = 16_000.0     // what the server's ASR wants
    static let speechRate = 24_000.0  // what the server's TTS sends

    /// Mic audio as 100 ms frames of 16 kHz mono s16le, delivered while capturing.
    var onMicFrame: ((Data) -> Void)?
    var onLog: ((String) -> Void)?

    // Rebuilt from scratch whenever the audio route changes: a graph made for the old
    // route keeps its old formats, and tapping the mic with a stale format throws.
    private var engine = AVAudioEngine()
    private var speech = AVAudioPlayerNode()
    private var beeps = AVAudioPlayerNode()
    private var silence = AVAudioPlayerNode()
    private let speechFormat = AVAudioFormat(standardFormatWithSampleRate: speechRate, channels: 1)!
    private let micFormat = AVAudioFormat(commonFormat: .pcmFormatInt16, sampleRate: micRate, channels: 1, interleaved: true)!

    private(set) var micMode: MicMode = .headsetOnTurn
    private(set) var lockScreen = true
    /// Off until voice mode is turned on, and while another part of the app owns the audio.
    private(set) var running = false

    func setLockScreen(_ on: Bool) {
        lockScreen = on
        if running { restart(on ? "lock screen: mic kept open" : "lock screen: mic only while talking", force: true) }
    }
    private var inTurn = false          // a turn is running (headset mic wanted in .headsetOnTurn)
    private var turnStarted = Date()
    private var heardSound = false      // first non-silent frame of this turn seen
    private var pendingSpeech: [AVAudioPCMBuffer] = []  // arrived while the engine was restarting

    private let lock = NSLock()
    private var capturing = false
    private var pending = Data()
    private var converter: AVAudioConverter?
    private var tapInstalled = false

    init() {
        buildGraph()
        let center = NotificationCenter.default
        center.addObserver(self, selector: #selector(interrupted(_:)),
                           name: AVAudioSession.interruptionNotification, object: nil)
        center.addObserver(self, selector: #selector(configurationChanged(_:)),
                           name: .AVAudioEngineConfigurationChange, object: nil)
        center.addObserver(self, selector: #selector(mediaServicesReset(_:)),
                           name: AVAudioSession.mediaServicesWereResetNotification, object: nil)
    }

    private func buildGraph() {
        engine = AVAudioEngine()
        speech = AVAudioPlayerNode()
        beeps = AVAudioPlayerNode()
        silence = AVAudioPlayerNode()
        for node in [speech, beeps, silence] {
            engine.attach(node)
            engine.connect(node, to: engine.mainMixerNode, format: speechFormat)
        }
    }

    static func requestPermission() async -> Bool {
        await AVAudioApplication.requestRecordPermission()
    }

    func setMicMode(_ mode: MicMode) {
        micMode = mode
        if running { restart("mic mode: \(mode.rawValue)", force: true) }
    }

    // MARK: - Lifecycle

    /// Whether the headset's mic should be the input right now.
    private var wantsHeadsetMic: Bool {
        micMode == .headsetAlways || (micMode == .headsetOnTurn && inTurn)
    }

    /// Whether to record at all right now: only during a turn, unless the mode keeps
    /// the headset mic open for good.
    private var inputActive: Bool { micMode == .headsetAlways || inTurn || lockScreen }

    /// Voice mode on (or back after another owner of the audio session let go).
    func resume() {
        running = true
        restart("voice on", force: true)
    }

    /// Voice mode off, or the app's dictation or a video needs the audio session.
    func suspend() {
        running = false
        lock.lock(); capturing = false; pending.removeAll(); lock.unlock()
        inTurn = false
        pendingSpeech.removeAll()
        engine.stop()
        if tapInstalled {
            engine.inputNode.removeTap(onBus: 0)
            tapInstalled = false
        }
        buildGraph()
        try? AVAudioSession.sharedInstance().setActive(false, options: .notifyOthersOnDeactivation)
        onLog?("audio stopped")
    }

    private func start() {
        guard running else { return }
        guard inputActive else { return startPlaybackOnly() }
        do {
            let session = AVAudioSession.sharedInstance()
            var options: AVAudioSession.CategoryOptions = [.allowBluetoothA2DP, .defaultToSpeaker]
            if wantsHeadsetMic { options.insert(.allowBluetoothHFP) }
            try session.setCategory(.playAndRecord, mode: .default, options: options)
            try session.setPreferredIOBufferDuration(0.02)
            try session.setActive(true)
            let wanted: [AVAudioSession.Port] = wantsHeadsetMic ? [.bluetoothHFP] : [.builtInMic]
            if let port = session.availableInputs?.first(where: { wanted.contains($0.portType) }) {
                try? session.setPreferredInput(port)
            } else if wantsHeadsetMic {
                onLog?("no headset mic available, using \(session.currentRoute.inputs.first?.portName ?? "-")")
            }
            installTap()
            engine.prepare()
            if !engine.isRunning { try engine.start() }
            loopSilence()
            flushPendingSpeech()
            let input = session.currentRoute.inputs.first, output = session.currentRoute.outputs.first
            onLog?("audio running (\(micMode.rawValue)\(inTurn ? ", turn" : "")): "
                   + "in \(input?.portName ?? "-") [\(input?.portType.rawValue ?? "-")], "
                   + "out \(output?.portName ?? "-") [\(output?.portType.rawValue ?? "-")]")
        } catch {
            let code = (error as NSError).code
            let hint = code == 561_145_187 ? " — iOS 不允许后台开始录音" : ""  // '!rec'
            onLog?("audio start failed: \(error.localizedDescription) (\(code))\(hint)")
        }
    }

    /// Idle: play only. No input node is touched, so iOS shows no mic indicator.
    private func startPlaybackOnly() {
        do {
            let session = AVAudioSession.sharedInstance()
            try session.setCategory(.playback, mode: .default)
            try session.setActive(true)
            engine.prepare()
            if !engine.isRunning { try engine.start() }
            loopSilence()
            flushPendingSpeech()
            let output = session.currentRoute.outputs.first
            onLog?("audio running (\(micMode.rawValue), playback only): "
                   + "out \(output?.portName ?? "-") [\(output?.portType.rawValue ?? "-")]")
        } catch {
            onLog?("playback start failed: \(error.localizedDescription) (\((error as NSError).code))")
        }
    }

    private var lastRestart = Date.distantPast

    /// Rebuild after anything that stops the engine (route change, interruption).
    /// One route change can post several notifications; restart once, unless forced
    /// (we are changing the route ourselves and must apply it now).
    private func restart(_ reason: String, force: Bool = false) {
        guard running else { return }
        guard force || Date().timeIntervalSince(lastRestart) > 1 else { return }
        lastRestart = Date()
        onLog?("audio restart: \(reason)")
        engine.stop()
        if tapInstalled {  // touching inputNode otherwise would create one (and the mic indicator)
            engine.inputNode.removeTap(onBus: 0)
            tapInstalled = false
        }
        buildGraph()
        start()
    }

    @objc private func interrupted(_ note: Notification) {
        guard let raw = note.userInfo?[AVAudioSessionInterruptionTypeKey] as? UInt,
              let type = AVAudioSession.InterruptionType(rawValue: raw) else { return }
        if type == .began {
            onLog?("audio interrupted (call, Siri, another app)")
        } else {
            DispatchQueue.main.asyncAfter(deadline: .now() + 0.5) { self.restart("interruption ended") }
        }
    }

    @objc private func configurationChanged(_ note: Notification) {
        guard note.object as? AVAudioEngine === engine else { return }  // not an old, discarded engine
        DispatchQueue.main.async { self.restart("route or format changed") }
    }

    @objc private func mediaServicesReset(_ note: Notification) {
        DispatchQueue.main.async { self.restart("media services reset", force: true) }
    }

    // MARK: - Microphone

    /// A turn starts: route to the headset mic if that's the mode, then deliver frames.
    func startCapture() {
        turnToken += 1  // cancels a pending switch back to music mode
        inTurn = true
        turnStarted = Date()
        heardSound = false
        if micMode != .headsetAlways {
            restart(micMode == .headsetOnTurn && headsetConnected ? "turn: mic on (headset)" : "turn: mic on", force: true)
        }
        lock.lock(); capturing = true; pending.removeAll(); lock.unlock()
    }

    private var turnToken = 0

    /// The turn is over: stop delivering frames and give the headset back its music mode.
    /// `after` delays the switch so a closing beep isn't cut off by the engine restart.
    func stopCapture(after delay: TimeInterval = 0) {
        lock.lock(); capturing = false; pending.removeAll(); lock.unlock()
        guard inTurn else { return }
        inTurn = false
        guard micMode != .headsetAlways else { return }
        turnToken += 1
        let token = turnToken
        DispatchQueue.main.asyncAfter(deadline: .now() + delay) {
            // A new turn in the meantime keeps the headset mic.
            guard token == self.turnToken, !self.inTurn else { return }
            self.restart("turn over: mic off", force: true)
        }
    }

    private var headsetConnected: Bool {
        let bluetooth: Set<AVAudioSession.Port> = [.bluetoothA2DP, .bluetoothHFP, .bluetoothLE]
        return AVAudioSession.sharedInstance().currentRoute.outputs.contains { bluetooth.contains($0.portType) }
    }

    private func installTap() {
        let input = engine.inputNode
        let format = input.outputFormat(forBus: 0)
        let hardware = input.inputFormat(forBus: 0)
        guard format.sampleRate > 0, format.channelCount > 0 else {
            onLog?("no microphone input")
            return
        }
        // installTap throws an Objective-C exception (a crash) on a format the hardware
        // doesn't run at, e.g. mid-switch to a Bluetooth headset. Skip and retry instead.
        guard hardware.sampleRate == format.sampleRate else {
            onLog?("mic format not settled (\(Int(hardware.sampleRate)) vs \(Int(format.sampleRate))), retrying")
            DispatchQueue.main.asyncAfter(deadline: .now() + 1.2) { self.restart("mic format settled") }
            return
        }
        converter = AVAudioConverter(from: format, to: micFormat)
        input.removeTap(onBus: 0)
        input.installTap(onBus: 0, bufferSize: 1024, format: format) { [weak self] buffer, _ in
            self?.captured(buffer)
        }
        tapInstalled = true
    }

    private func captured(_ buffer: AVAudioPCMBuffer) {  // audio thread
        lock.lock()
        let on = capturing
        lock.unlock()
        guard on, let converter else { return }
        let ratio = micFormat.sampleRate / buffer.format.sampleRate
        let capacity = AVAudioFrameCount(Double(buffer.frameLength) * ratio) + 32
        guard let out = AVAudioPCMBuffer(pcmFormat: micFormat, frameCapacity: capacity) else { return }
        var fed = false
        var error: NSError?
        converter.convert(to: out, error: &error) { _, status in
            if fed { status.pointee = .noDataNow; return nil }
            fed = true
            status.pointee = .haveData
            return buffer
        }
        guard error == nil, out.frameLength > 0, let samples = out.int16ChannelData else { return }
        let bytes = Data(bytes: samples[0], count: Int(out.frameLength) * 2)
        if !heardSound, (0..<Int(out.frameLength)).contains(where: { samples[0][$0] != 0 }) {
            heardSound = true
            let after = Date().timeIntervalSince(turnStarted)
            let port = AVAudioSession.sharedInstance().currentRoute.inputs.first?.portType.rawValue ?? "-"
            DispatchQueue.main.async { self.onLog?(String(format: "mic live after %.1fs [%@]", after, port)) }
        }
        let frameBytes = Int(Self.micRate) / 10 * 2  // 100 ms
        var frames: [Data] = []
        lock.lock()
        pending.append(bytes)
        while pending.count >= frameBytes {
            frames.append(pending.prefix(frameBytes))
            pending.removeFirst(frameBytes)
        }
        lock.unlock()
        frames.forEach { onMicFrame?($0) }
    }

    // MARK: - Speaker

    /// One chunk of 24 kHz mono s16le speech; plays right after what is already queued.
    /// Chunks that arrive while the engine is restarting (route switch) wait for it.
    func enqueueSpeech(_ data: Data, rate: Double = speechRate) {
        let count = data.count / 2
        guard count > 0, let buffer = AVAudioPCMBuffer(pcmFormat: speechFormat, frameCapacity: AVAudioFrameCount(count)) else { return }
        buffer.frameLength = AVAudioFrameCount(count)
        let out = buffer.floatChannelData![0]
        data.withUnsafeBytes { raw in
            let pcm = raw.bindMemory(to: Int16.self)
            for i in 0..<count { out[i] = Float(pcm[i]) / 32768 }
        }
        guard engine.isRunning else {  // play() on a stopped engine throws
            speechSerial += 1
            pendingSpeech.append(buffer)
            return
        }
        speechSerial += 1
        speech.scheduleBuffer(buffer)
        if !speech.isPlaying { speech.play() }
    }

    private func flushPendingSpeech() {
        guard engine.isRunning, !pendingSpeech.isEmpty else { return }
        pendingSpeech.forEach { speech.scheduleBuffer($0) }
        pendingSpeech.removeAll()
        speech.play()
    }

    func stopSpeech() {
        pendingSpeech.removeAll()
        speechToken += 1  // whenSpeechDone callbacks of cut-off speech must not fire
        speech.stop()  // drops everything scheduled
    }

    private var speechToken = 0

    /// Calls `done` once everything queued so far has actually been heard, not merely
    /// received: a one-sample marker after it reports when it is played back.
    ///
    /// Only fires if nothing was queued after it (more speech coming means this wasn't the
    /// end), and only after the output latency too: Bluetooth plays a few hundred ms
    /// behind the engine, and switching the headset to its mic would cut that tail off.
    func whenSpeechDone(_ done: @escaping () -> Void) {
        guard engine.isRunning, let marker = AVAudioPCMBuffer(pcmFormat: speechFormat, frameCapacity: 1) else { return }
        marker.frameLength = 1
        let token = speechToken
        let serial = speechSerial
        speech.scheduleBuffer(marker, completionCallbackType: .dataPlayedBack) { _ in
            DispatchQueue.main.async {
                let session = AVAudioSession.sharedInstance()
                let tail = session.outputLatency + session.ioBufferDuration + 0.15
                DispatchQueue.main.asyncAfter(deadline: .now() + tail) {
                    if token == self.speechToken && serial == self.speechSerial { done() }
                }
            }
        }
        if !speech.isPlaying { speech.play() }
    }

    private var speechSerial = 0  // bumps with every chunk of speech queued

    /// `done` runs once the beep has been heard: played back, plus the Bluetooth output delay.
    func beep(_ freqs: [Double], done: (() -> Void)? = nil) {
        let rate = Self.speechRate, length = Int(rate * 0.07)
        guard let buffer = AVAudioPCMBuffer(pcmFormat: speechFormat, frameCapacity: AVAudioFrameCount(length * freqs.count)) else { return }
        buffer.frameLength = buffer.frameCapacity
        let out = buffer.floatChannelData![0]
        for (n, f) in freqs.enumerated() {
            for i in 0..<length {
                let window = 0.5 - 0.5 * cos(2 * .pi * Double(i) / Double(length - 1))
                out[n * length + i] = Float(sin(2 * .pi * f * Double(i) / rate) * window * 0.25)
            }
        }
        guard engine.isRunning else { return }
        beeps.scheduleBuffer(buffer, at: nil, options: .interrupts, completionCallbackType: .dataPlayedBack) { _ in
            guard let done else { return }
            DispatchQueue.main.async {
                let session = AVAudioSession.sharedInstance()
                DispatchQueue.main.asyncAfter(deadline: .now() + session.outputLatency + session.ioBufferDuration, execute: done)
            }
        }
        if !beeps.isPlaying { beeps.play() }
    }

    /// Endless silence: keeps the engine producing output, so the app stays "playing".
    private func loopSilence() {
        guard engine.isRunning,
              let buffer = AVAudioPCMBuffer(pcmFormat: speechFormat, frameCapacity: AVAudioFrameCount(Self.speechRate)) else { return }
        buffer.frameLength = buffer.frameCapacity  // zero-filled
        silence.stop()
        silence.scheduleBuffer(buffer, at: nil, options: .loops)
        silence.play()
    }
}
