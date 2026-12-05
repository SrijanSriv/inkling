import Foundation

/// Written forms Kokoro says wrong, rewritten as a person would say them. Each rule came from a Kokoro + Whisper
/// round trip (cascade/pron_check.py): "Dec 6" came back "Deck 6", "~20" as "tilled at 20", "9-5" as "95".
/// Order matters: units and money before the generic number rules.
enum Speakable {
    private static let months = ["Jan": "January", "Feb": "February", "Mar": "March", "Apr": "April", "Jun": "June", "Jul": "July",
                                 "Aug": "August", "Sep": "September", "Sept": "September", "Oct": "October", "Nov": "November", "Dec": "December"]
    private static let days = ["Mon": "Monday", "Tue": "Tuesday", "Wed": "Wednesday", "Thu": "Thursday", "Fri": "Friday", "Sat": "Saturday", "Sun": "Sunday"]

    private static let rules: [(String, String)] = [
        (#"(?:₹|\bRs\.?\s?)(\d[\d,]*(?:\.\d+)?)"#, "$1 rupees"),
        (#"(\d)\s?°\s?C\b"#, "$1 degrees"),
        (#"(\d)\s?°\s?F\b"#, "$1 degrees Fahrenheit"),
        (#"(\d)\s?°"#, "$1 degrees"),
        (#"(\d)\s?km\b"#, "$1 kilometers"),
        (#"(\d)\s?kg\b"#, "$1 kilograms"),
        (#"(\d)\s?mins?\b"#, "$1 minutes"),
        (#"(\d)\s?hrs?\b"#, "$1 hours"),
        // No space before M, K, B: "Gate 4 B" is a gate, "4B" is a number.
        (#"(\d)(?:\s?bn|B)\b"#, "$1 billion"),
        (#"(\d)M\b"#, "$1 million"),
        (#"(\d)[Kk]\b"#, "$1 thousand"),
        (#"~\s?(?=\d)"#, "about "),
        (#"\be\.g\.,?"#, "for example"),
        (#"\bi\.e\.,?"#, "that is"),
        (#"\betc\."#, "and so on"),
        (#"\b[Aa]pprox\.?"#, "about"),
        (#"\bDr\.\s"#, "Doctor "),
        (#"\bMr\.\s"#, "Mister "),
        (#"\bMs\.\s"#, "Miz "),
        (#"\bGST\b"#, "G S T"),
        (#"\b(\d{1,2})\s?[-–]\s?(\d{1,2})\b(?![/:-])"#, "$1 to $2"),
    ]

    static func text(_ s: String) -> String {
        var s = s
        for (short, full) in days {
            s = s.replacingOccurrences(of: #"\b\#(short)\s?[-–]\s?(Mon|Tue|Wed|Thu|Fri|Sat|Sun)\b"#, with: "\(full) to $1", options: .regularExpression)
        }
        for (short, full) in days { s = s.replacingOccurrences(of: #"\bto \#(short)\b"#, with: "to \(full)", options: .regularExpression) }
        for (short, full) in months {
            s = s.replacingOccurrences(of: #"\b\#(short)\.?(?=\s\d)"#, with: full, options: .regularExpression)
        }
        // "December 6" reads as a date only with its ordinal: "December 6th".
        if let re = try? NSRegularExpression(pattern: #"\b(January|February|March|April|May|June|July|August|September|October|November|December) (\d{1,2})\b(?![:\d]|st|nd|rd|th)"#) {
            for m in re.matches(in: s, range: NSRange(s.startIndex..., in: s)).reversed() {
                guard let r = Range(m.range(at: 2), in: s), let d = Int(s[r]) else { continue }
                let suffix = (11...13).contains(d % 100) ? "th" : [1: "st", 2: "nd", 3: "rd"][d % 10] ?? "th"
                s.replaceSubrange(r, with: "\(d)\(suffix)")
            }
        }
        for (pattern, template) in rules { s = s.replacingOccurrences(of: pattern, with: template, options: .regularExpression) }
        return s
    }
}
