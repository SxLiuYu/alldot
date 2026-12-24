import Foundation

/// What this client sends to Soniox's real-time API
/// (https://soniox.com/docs/stt/api-reference/websocket-api).
enum SonioxRequest {
    static let url = URL(string: "wss://stt-rt.soniox.com/transcribe-websocket")!

    /// The WebSocket request. The key travels in the Authorization header: Soniox refuses a key sent
    /// only in the start request from 15 January 2027.
    static func connection(apiKey: String) -> URLRequest {
        var request = URLRequest(url: url)
        request.setValue("Bearer \(apiKey)", forHTTPHeaderField: "Authorization")
        return request
    }

    /// The first message of every stream: raw mono 16-bit little-endian PCM with endpoint detection.
    static func start(model: String, languageHints: [String], sampleRate: Int, endpoint: SonioxEndpointSettings) -> String {
        let request = Start(
            model: model,
            sampleRate: sampleRate,
            languageHints: languageHints.isEmpty ? nil : languageHints,
            maxEndpointDelayMs: Int((endpoint.maxDelay / .milliseconds(1)).rounded()),
            endpointSensitivity: endpoint.sensitivity,
            endpointLatencyAdjustmentLevel: endpoint.latencyAdjustmentLevel
        )
        let encoder = JSONEncoder()
        encoder.outputFormatting = .sortedKeys
        // Encoding a struct of strings and numbers cannot fail.
        return String(decoding: try! encoder.encode(request), as: UTF8.self)
    }

    /// Asks for a pong, which proves the connection is alive. Any message also resets Soniox's
    /// 20-second idle timeout, so pings keep a stream open while no audio is sent.
    static func ping(id: Int) -> String { #"{"type":"ping","id":\#(id)}"# }

    /// Asks Soniox to finalize all audio sent so far; it answers with a `<fin>` token.
    static let finalize = #"{"type":"finalize"}"#

    /// An empty text frame ends the stream; Soniox answers with a `finished` response and closes.
    static let endOfStream = ""

    private struct Start: Encodable {
        let model: String
        let audioFormat = "pcm_s16le"
        let sampleRate: Int
        let numChannels = 1
        let languageHints: [String]?
        let enableEndpointDetection = true
        let maxEndpointDelayMs: Int
        let endpointSensitivity: Double
        let endpointLatencyAdjustmentLevel: Int

        enum CodingKeys: String, CodingKey {
            case model
            case audioFormat = "audio_format"
            case sampleRate = "sample_rate"
            case numChannels = "num_channels"
            case languageHints = "language_hints"
            case enableEndpointDetection = "enable_endpoint_detection"
            case maxEndpointDelayMs = "max_endpoint_delay_ms"
            case endpointSensitivity = "endpoint_sensitivity"
            case endpointLatencyAdjustmentLevel = "endpoint_latency_adjustment_level"
        }
    }
}

/// One recognized piece of text. Soniox sends each final token once, and resends every non-final
/// token in each response until it becomes final or is replaced.
struct SonioxToken: Equatable, Decodable {
    /// Text including its leading space, or a marker: `<end>` for an endpoint, `<fin>` for a
    /// completed finalize request.
    var text: String
    var isFinal: Bool

    static let endpointMarker = "<end>"
    static let finalizeMarker = "<fin>"

    var isMarker: Bool { text == Self.endpointMarker || text == Self.finalizeMarker }

    init(_ text: String, isFinal: Bool) {
        self.text = text
        self.isFinal = isFinal
    }

    private enum CodingKeys: String, CodingKey {
        case text
        case isFinal = "is_final"
    }

    init(from decoder: Decoder) throws {
        let container = try decoder.container(keyedBy: CodingKeys.self)
        text = try container.decode(String.self, forKey: .text)
        isFinal = try container.decodeIfPresent(Bool.self, forKey: .isFinal) ?? false
    }
}

/// A transcription response.
struct SonioxTranscript: Equatable {
    var tokens: [SonioxToken]
    /// Milliseconds of the stream's audio, from its start, that Soniox has turned into final tokens.
    var finalAudioMs: Double
    /// Includes tentative words and silence, not just final tokens.
    var totalAudioMs: Double
    /// The last response of a stream that the client ended.
    var finished: Bool
}

/// An error Soniox reported. Soniox closes the connection after sending one.
struct SonioxServiceError: Equatable {
    /// An HTTP status: 400 invalid request, 401 bad key, 402 balance or budget exhausted,
    /// 403 no permission, 408 idle or timeout, 413 stream too long, 429 rate or concurrency
    /// limit, 5xx server trouble.
    var code: Int
    var message: String

    /// Whether a new stream may succeed. 400 to 403 mean the request, key or account is wrong;
    /// the rest end this stream but not the next one.
    var isRetryable: Bool { !(400...403).contains(code) }
}

enum SonioxServerMessage: Equatable {
    case transcript(SonioxTranscript)
    case pong(id: Int?)
    case error(SonioxServiceError)

    /// Reads one text frame from Soniox. Returns nil for message types this client does not use,
    /// and throws when the frame is not a Soniox message at all.
    static func parse(_ text: String) throws -> SonioxServerMessage? {
        let wire = try JSONDecoder().decode(Wire.self, from: Data(text.utf8))
        if let code = wire.errorCode {
            return .error(SonioxServiceError(code: code, message: wire.errorMessage ?? ""))
        }
        if let type = wire.type {
            return type == "pong" ? .pong(id: wire.id) : nil
        }
        return .transcript(SonioxTranscript(
            tokens: wire.tokens ?? [],
            finalAudioMs: wire.finalAudioMs ?? 0,
            totalAudioMs: wire.totalAudioMs ?? wire.finalAudioMs ?? 0,
            finished: wire.finished ?? false
        ))
    }

    private struct Wire: Decodable {
        var type: String?
        var id: Int?
        var tokens: [SonioxToken]?
        var finalAudioMs: Double?
        var totalAudioMs: Double?
        var finished: Bool?
        var errorCode: Int?
        var errorMessage: String?

        enum CodingKeys: String, CodingKey {
            case type, id, tokens, finished
            case finalAudioMs = "final_audio_proc_ms"
            case totalAudioMs = "total_audio_proc_ms"
            case errorCode = "error_code"
            case errorMessage = "error_message"
        }
    }
}
