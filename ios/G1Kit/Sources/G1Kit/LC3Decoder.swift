import Foundation

/// Decodes the glasses' LC3 microphone stream to PCM.
///
/// Input: the payload of one 0xF1 packet (normally 200 bytes = 10 frames of 20 bytes).
/// Output: 16-bit signed little-endian mono PCM at 16 kHz (3200 bytes for 200 bytes in),
/// which `SpeechTranscriber.appendPCM16` expects. Parameters from the demo's
/// PcmConverter.m; see `G1Audio`.
///
/// No real implementation ships here: LC3 needs a native library. See ios/README.md,
/// "LC3 decoding", for the options.
public protocol LC3Decoder {
    /// False for the stub, so the app falls back to the phone's microphone.
    var isAvailable: Bool { get }
    func decode(_ lc3: Data) -> Data?
}

/// STUB. Always returns nil. Replace with a real decoder (see README).
public struct StubLC3Decoder: LC3Decoder {
    public init() {}
    public var isAvailable: Bool { false }
    public func decode(_ lc3: Data) -> Data? { nil }
}
