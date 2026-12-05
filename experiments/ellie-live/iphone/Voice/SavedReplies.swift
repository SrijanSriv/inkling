import Foundation

/// Replies the phone says itself, at once, to small talk: greetings, "how are you", "can you hear me", thanks and
/// goodbyes, plus the time and date from the phone's clock. Only when the whole turn is one of these ("hi, what's on
/// my calendar" goes to Ellie). Nothing factual, personal or from Ellie's memory is saved: a stale answer there
/// would be wrong, not just slow. The Pi still records each turn, so Ellie's history matches what was said
/// (docs/ellie-live/speculation-audit.md).
enum SavedReplies {
    enum Kind: String, CaseIterable { case greeting, howAreYou, hearMe, thanks, bye, time, date }

    /// Kinds whose words never change, so one can be synthesized ahead.
    static let fixed: [Kind] = [.greeting, .howAreYou, .hearMe, .thanks, .bye]

    nonisolated static func kind(of words: String) -> Kind? {
        var w = words.lowercased().replacingOccurrences(of: #"[^a-z' ]"#, with: " ", options: .regularExpression)
        w = w.replacingOccurrences(of: #"\b(ellie|elly|ellie's|eli|elle|lee|ely)\b"#, with: " ", options: .regularExpression)
        w = w.split(separator: " ").joined(separator: " ")
        func whole(_ p: String) -> Bool { w.range(of: "^(?:\(p))$", options: .regularExpression) != nil }
        let lead = #"(?:(?:oh|ok|okay|so|um|uh|hey|hi|hello|yeah) )*"#
        if whole(lead + #"(?:what time is it|what's the time|whats the time|what is the time)(?: now| right now)?"#) { return .time }
        if whole(lead + #"(?:what's the date|whats the date|what is the date|what day is it|what's today's date|what is today's date)(?: today)?"#) { return .date }
        if whole(lead + #"(?:can you hear me|are you there|you there|are you listening|is this working|hello hello)(?: now)?"#) { return .hearMe }
        if whole(lead + #"(?:how are you|how are you doing|how's it going|hows it going|how are things|what's up|whats up|how's your day|how is your day going)(?: today)?"#) { return .howAreYou }
        if whole(lead + #"(?:thanks|thank you|thanks a lot|thank you so much|thanks so much|cool thanks|great thanks|perfect thanks)"#) { return .thanks }
        if whole(lead + #"(?:bye|bye bye|goodbye|good bye|see you|see ya|see you later|talk to you later|talk later|good night|goodnight)"#) { return .bye }
        if whole(#"(?:oh |ok |okay )?(?:hi|hey|hello|hiya|heya|yo|hey there|hi there|hello there|good morning|good afternoon|good evening)"#) { return .greeting }
        return nil
    }

    static let replies: [Kind: [String]] = [
        .greeting: ["Hey! What's up?", "Hi! What's on your mind?", "Hey there. What can I do for you?", "Hello! Good to hear you.",
                    "Hey! How's it going?", "Hi! I'm here."],
        .howAreYou: ["I'm good, thanks! How about you?", "Doing well. How are you?", "Pretty good! What's going on with you?",
                     "All good here. How's your day going?", "I'm great, thanks for asking. You?"],
        .hearMe: ["Yes, I can hear you.", "Yep, loud and clear.", "I'm here. Go ahead.", "Yes, I'm listening.", "Loud and clear. What's up?"],
        .thanks: ["You're welcome!", "Anytime.", "Happy to help.", "No problem.", "Of course!"],
        .bye: ["Bye! Talk soon.", "See you later!", "Take care!", "Bye for now.", "Talk to you later."],
    ]

    /// Replies used lately, so the same one does not come back twice running.
    @MainActor private static var recent: [String] = []

    /// A reply of this kind; the time and the date come from the phone's clock at the moment it is said.
    @MainActor static func pick(_ kind: Kind, now: Date = Date()) -> String {
        switch kind {
        case .time: return "It's " + now.formatted(date: .omitted, time: .shortened) + "."
        case .date: return "It's " + now.formatted(.dateTime.weekday(.wide).month(.wide).day()) + "."
        default:
            let all = replies[kind]!
            let fresh = all.filter { !recent.contains($0) }
            let r = (fresh.isEmpty ? all : fresh).randomElement()!
            recent.append(r)
            if recent.count > 6 { recent.removeFirst() }
            return r
        }
    }
}
