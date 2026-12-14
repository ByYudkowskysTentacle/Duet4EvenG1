import Foundation

/// Greedy word wrap into display lines, plus pagination into screens.
///
/// The demo (dart evenai.dart measureStringList) splits on newlines, trims each
/// paragraph, drops empty ones, and wraps with Flutter's TextPainter at 488 px and
/// font size 21. Here the width function is injected: the app passes a UIFont-based
/// measurer, tests pass a fixed per-character width. Either way it only
/// approximates the glasses' own font.
public struct TextLayout {
    public var maxWidth: Double
    public var measure: (String) -> Double

    public init(maxWidth: Double = G1.displayWidth, measure: @escaping (String) -> Double) {
        self.maxWidth = maxWidth
        self.measure = measure
    }

    /// Fixed width per character. Useful for tests and as a rough fallback.
    public static func fixed(charWidth: Double, maxWidth: Double = G1.displayWidth) -> TextLayout {
        TextLayout(maxWidth: maxWidth) { Double($0.count) * charWidth }
    }

    public func wrap(_ text: String) -> [String] {
        var out: [String] = []
        let paragraphs = text
            .replacingOccurrences(of: "\t", with: " ")
            .components(separatedBy: .newlines)
            .map { $0.trimmingCharacters(in: .whitespaces) }
            .filter { !$0.isEmpty }

        for paragraph in paragraphs {
            var line = ""
            for word in paragraph.split(separator: " ", omittingEmptySubsequences: true).map(String.init) {
                let candidate = line.isEmpty ? word : line + " " + word
                if measure(candidate) <= maxWidth {
                    line = candidate
                    continue
                }
                if !line.isEmpty {
                    out.append(line)
                    line = ""
                }
                if measure(word) <= maxWidth {
                    line = word
                } else {
                    // A single word wider than the display: break it by characters.
                    var piece = ""
                    for ch in word {
                        if !piece.isEmpty && measure(piece + String(ch)) > maxWidth {
                            out.append(piece)
                            piece = String(ch)
                        } else {
                            piece.append(ch)
                        }
                    }
                    line = piece
                }
            }
            if !line.isEmpty { out.append(line) }
        }
        return out
    }
}

/// Splits items into pages of `perPage`. Always returns at least one (possibly empty) page.
public func paginate<T>(_ items: [T], perPage: Int) -> [[T]] {
    let size = max(1, perPage)
    guard !items.isEmpty else { return [[]] }
    return stride(from: 0, to: items.count, by: size).map {
        Array(items[$0..<min($0 + size, items.count)])
    }
}
