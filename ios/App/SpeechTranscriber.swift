// On-device speech recognition for spoken instructions.
//
// The PCM path (`appendPCM16`) is adapted from Even Realities' EvenDemoApp
// ios/Runner/SpeechStreamRecognizer.swift (BSD-2-Clause, Copyright (c) 2024
// even-realities); see ios/THIRD_PARTY_NOTICES.md. Like the demo it requires
// on-device recognition. Unlike the demo it waits for the final result instead
// of stitching partial results together.
//
// Audio sources:
//   - glasses: 16 kHz mono Int16 PCM from an LC3 decoder (none ships; see README)
//   - phone:   the iPhone microphone through AVAudioEngine (fallback, and for
//              testing without glasses)

import AVFoundation
import Foundation
import Speech

@MainActor
final class SpeechTranscriber {
    enum Failure: LocalizedError {
        case notAuthorized
        case unavailable
        case onDeviceUnsupported

        var errorDescription: String? {
            switch self {
            case .notAuthorized: return "Speech recognition or microphone permission not granted"
            case .unavailable: return "Speech recogniser unavailable for this language"
            case .onDeviceUnsupported: return "On-device recognition is not supported for this language on this phone"
            }
        }
    }

    private var request: SFSpeechAudioBufferRecognitionRequest?
    private var task: SFSpeechRecognitionTask?
    private var latest = ""
    private var finished = false
    private var finalWaiter: CheckedContinuation<String, Never>?
    private let engine = AVAudioEngine()
    private let pcmFormat = AVAudioFormat(commonFormat: .pcmFormatInt16, sampleRate: 16_000, channels: 1, interleaved: false)!

    static func requestAuthorization() async -> Bool {
        let speech = await withCheckedContinuation { c in
            SFSpeechRecognizer.requestAuthorization { c.resume(returning: $0 == .authorized) }
        }
        let mic = await AVAudioApplication.requestRecordPermission()
        return speech && mic
    }

    func start(localeIdentifier: String) throws {
        cancel()
        guard SFSpeechRecognizer.authorizationStatus() == .authorized else { throw Failure.notAuthorized }
        guard let recognizer = SFSpeechRecognizer(locale: Locale(identifier: localeIdentifier)),
              recognizer.isAvailable else { throw Failure.unavailable }
        guard recognizer.supportsOnDeviceRecognition else { throw Failure.onDeviceUnsupported }

        let req = SFSpeechAudioBufferRecognitionRequest()
        req.requiresOnDeviceRecognition = true
        req.shouldReportPartialResults = true
        latest = ""
        finished = false
        request = req
        task = recognizer.recognitionTask(with: req) { [weak self] result, error in
            let text = result?.bestTranscription.formattedString
            let isFinal = result?.isFinal ?? false
            Task { @MainActor in
                guard let self else { return }
                if let text { self.latest = text }
                if isFinal || error != nil { self.finish() }
            }
        }
    }

    /// Appends 16 kHz mono signed 16-bit little-endian PCM (from the LC3 decoder).
    func appendPCM16(_ pcm: Data) {
        guard let request, pcm.count >= 2 else { return }
        let frames = AVAudioFrameCount(pcm.count / 2)
        guard let buffer = AVAudioPCMBuffer(pcmFormat: pcmFormat, frameCapacity: frames),
              let channel = buffer.int16ChannelData?.pointee else { return }
        buffer.frameLength = frames
        pcm.withUnsafeBytes { raw in
            guard let src = raw.baseAddress?.assumingMemoryBound(to: Int16.self) else { return }
            channel.update(from: src, count: Int(frames))
        }
        request.append(buffer)
    }

    /// Records from the iPhone's own microphone. UNVERIFIED: iOS may refuse to start
    /// recording while the app is in the background.
    func startPhoneMic() throws {
        let session = AVAudioSession.sharedInstance()
        try session.setCategory(.record, mode: .measurement, options: [.duckOthers])
        try session.setActive(true, options: .notifyOthersOnDeactivation)
        let input = engine.inputNode
        let format = input.outputFormat(forBus: 0)
        let req = request
        input.installTap(onBus: 0, bufferSize: 1024, format: format) { buffer, _ in
            req?.append(buffer)
        }
        engine.prepare()
        try engine.start()
    }

    /// Ends the audio and returns the final transcript (waits up to 2 s for it).
    func stop() async -> String {
        stopEngine()
        request?.endAudio()
        if task != nil && !finished {
            _ = await withCheckedContinuation { (c: CheckedContinuation<String, Never>) in
                finalWaiter = c
                DispatchQueue.main.asyncAfter(deadline: .now() + 2) { [weak self] in self?.finish() }
            }
        }
        let text = latest
        cancel()
        return text
    }

    func cancel() {
        stopEngine()
        task?.cancel()
        task = nil
        request = nil
        finish()
    }

    private func finish() {
        finished = true
        if let waiter = finalWaiter {
            finalWaiter = nil
            waiter.resume(returning: latest)
        }
    }

    private func stopEngine() {
        guard engine.isRunning else { return }
        engine.stop()
        engine.inputNode.removeTap(onBus: 0)
        try? AVAudioSession.sharedInstance().setActive(false, options: .notifyOthersOnDeactivation)
    }
}
