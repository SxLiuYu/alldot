/// Splits a server-sent-events byte stream into `data:` payloads.
///
/// Chat-completions endpoints put each chunk on a single `data:` line, so every data line is
/// one payload. Blank lines, comments (": ping") and other fields are skipped. Lines end at
/// "\n", "\r\n" or "\r", and a line is decoded as UTF-8 only once complete, so a character split
/// across network reads arrives whole. As the SSE standard requires, an unterminated line at the
/// end of the stream is discarded: it may have been cut off.
struct ServerSentEventDecoder {
    private var line: [UInt8] = []
    private var afterCarriageReturn = false

    /// Adds one byte and returns the payload of the data line it completes, if any.
    mutating func push(_ byte: UInt8) -> String? {
        let wasAfterCarriageReturn = afterCarriageReturn
        afterCarriageReturn = byte == 0x0D
        switch byte {
        case 0x0A where wasAfterCarriageReturn: return nil
        case 0x0A, 0x0D: return endLine()
        default:
            line.append(byte)
            return nil
        }
    }

    private static let dataField = Array("data:".utf8)

    private mutating func endLine() -> String? {
        defer { line.removeAll(keepingCapacity: true) }
        guard line.starts(with: Self.dataField) else { return nil }
        var value = line.dropFirst(Self.dataField.count)
        if value.first == 0x20 { value = value.dropFirst() }
        return String(decoding: value, as: UTF8.self)
    }
}
