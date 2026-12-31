import Foundation

/// Everything a Session decides, with no SwiftUI in it: which card is next, what
/// a Grade writes, what survives a pause, and which showings are timed.
/// `SessionView` only draws this and forwards gestures, so every rule here can
/// be tested — most of the app's past bugs were these rules living in the view.
struct SessionEngine {
    static let reinforcementCap = 2

    private(set) var order: [Card]
    private(set) var index = 0
    private(set) var correct = 0
    private(set) var wrongIDs: [UUID] = []
    private(set) var startedAt: Date
    private(set) var gradedIDs: Set<UUID> = []
    private(set) var againCounts: [UUID: Int] = [:]
    /// True from a Grade until `finishTransition`; a second swipe landing in
    /// between must not grade the card twice.
    private(set) var isTransitioning = false

    /// When the card on screen appeared, and when it was first revealed.
    /// Together they time one answer; `flippedAt` stays nil until the reveal.
    private var shownAt: Date
    private var flippedAt: Date?
    /// Set when something that isn't recall eats into the clocks — the editor
    /// sheet, or the app leaving the foreground. The showing still grades and
    /// still counts towards `seen`; it just doesn't become a timed sample.
    private var sampleVoided = false

    init(order: [Card] = [], now: Date = .now) {
        self.order = order
        startedAt = now
        shownAt = now
    }

    /// Continues the same Session: the once-per-card scheduling guard and the
    /// reinforcement counters come back with it.
    init(resuming paused: PausedSession, cards: [Card], now: Date = .now) {
        let byID = Dictionary(cards.map { ($0.id, $0) }, uniquingKeysWith: { first, _ in first })
        order = paused.cardOrderIDs.compactMap { byID[$0] }
        index = min(paused.currentIndex, max(order.count - 1, 0))
        correct = paused.correct
        wrongIDs = paused.wrongCardIDs
        gradedIDs = Set(paused.gradedCardIDs)
        againCounts = paused.againCounts
        startedAt = paused.startedAt == .distantPast ? now : paused.startedAt
        shownAt = now
    }

    var currentCard: Card? { index < order.count ? order[index] : nil }

    // MARK: - Orders

    /// `slot` 0 is the "All" sentinel.
    static func capped(_ cards: [Card], slot: Int) -> [Card] {
        slot == 0 ? cards : Array(cards.prefix(slot))
    }

    /// Due (most overdue first), then New, then Undue as filler.
    static func deckOrder(
        _ cards: [Card],
        slot: Int,
        now: Date = .now,
        calendar: Calendar = .current
    ) -> [Card] {
        let tomorrowStart = calendar.date(
            byAdding: .day, value: 1, to: calendar.startOfDay(for: now)
        ) ?? now

        let new = cards.filter { $0.boxIndex == 0 }
        let scheduled = cards.filter { $0.boxIndex >= 1 }
        let due = scheduled.filter { $0.nextDue < tomorrowStart }
        let undue = scheduled.filter { $0.nextDue >= tomorrowStart }

        // Shuffle first so ties on nextDue stay randomized; ascending sort puts most-overdue first.
        let dueSorted = due.shuffled().sorted { $0.nextDue < $1.nextDue }
        return capped(dueSorted + new.shuffled() + undue.shuffled(), slot: slot)
    }

    /// Worst wrong-rate first, drillable cards only.
    static func hardestOrder(_ cards: [Card], deckName: String, slot: Int) -> [Card] {
        let scored = cards.compactMap { card in
            DifficultyStore.shared
                .drillScore(deckName: deckName, front: card.front, back: card.back)
                .map { (card, $0) }
        }
        return capped(scored.sorted { $0.1 > $1.1 }.map(\.0), slot: slot)
    }

    // MARK: - One showing

    /// Only the first reveal is timed; flipping back and forth after that
    /// doesn't restart the clock.
    mutating func reveal(at now: Date = .now) {
        if flippedAt == nil { flippedAt = now }
    }

    mutating func voidSample() { sampleVoided = true }

    /// The card to open in the editor. Reading it there is not recall, so asking
    /// for it voids the showing.
    mutating func beginEditing() -> Card? {
        guard let card = currentCard else { return nil }
        voidSample()
        return card
    }

    /// Grades the card on screen. Returns false, changing nothing, while the
    /// previous Grade is still animating out or when there is no card.
    mutating func grade(wasCorrect: Bool, at now: Date = .now) -> Bool {
        guard !isTransitioning, let card = currentCard else { return false }
        isTransitioning = true
        // Reinforcement puts an Again card back in the order, and by the time it
        // comes round again the answer has just been read. Only a card's first
        // showing is a genuine recall, so only that one is scheduled and timed.
        let isFirstShowing = gradedIDs.insert(card.id).inserted
        card.wrongLastSession = !wasCorrect

        // Box/due is written exactly once per card per session — on the first grade.
        // Re-queued cards' subsequent grades only record DifficultyStore stats.
        if isFirstShowing {
            let (box, due) = LeitnerScheduler.apply(
                grade: wasCorrect ? .good : .again,
                currentBox: card.boxIndex,
                isValidated: !card.needsValidation,
                now: now
            )
            card.boxIndex = box
            card.nextDue = due
        }

        if wasCorrect {
            correct += 1
        } else if !wrongIDs.contains(card.id) {
            wrongIDs.append(card.id)
        }
        DifficultyStore.shared.recordAnswer(
            deckName: card.deck?.name ?? "",
            front: card.front,
            back: card.back,
            wasCorrect: wasCorrect,
            timing: wasCorrect && isFirstShowing && !sampleVoided
                ? ReactionSample.from(shownAt: shownAt, flippedAt: flippedAt, swipedAt: now)
                : nil
        )

        // Within-session reinforcement: re-queue an Again card up to `reinforcementCap` extra times.
        if !wasCorrect {
            let extras = againCounts[card.id, default: 0]
            if extras < Self.reinforcementCap {
                order.append(card)
                againCounts[card.id] = extras + 1
            }
        }
        return true
    }

    /// Moves to the next card once the graded one is off screen. Returns true
    /// when that was the last card and the Session is over.
    mutating func finishTransition(at now: Date = .now) -> Bool {
        flippedAt = nil
        sampleVoided = false
        isTransitioning = false
        guard index + 1 < order.count else { return true }
        index += 1
        shownAt = now
        return false
    }

    // MARK: - Pausing

    /// A new record for a first pause, or `existing` brought up to date.
    /// Reinforcement grows `order` mid-session, so the order is always re-saved.
    func paused(
        into existing: PausedSession?,
        inverted: Bool,
        wordCount: Int,
        now: Date = .now
    ) -> PausedSession {
        guard let existing else {
            return PausedSession(
                cardOrderIDs: order.map(\.id),
                currentIndex: index,
                correct: correct,
                inverted: inverted,
                wordCount: wordCount,
                startedAt: startedAt,
                wrongCardIDs: wrongIDs,
                gradedCardIDs: Array(gradedIDs),
                againCounts: againCounts
            )
        }
        existing.cardOrderIDs = order.map(\.id)
        existing.currentIndex = index
        existing.correct = correct
        existing.pausedAt = now
        existing.wrongCardIDs = wrongIDs
        existing.gradedCardIDs = Array(gradedIDs)
        existing.againCounts = againCounts
        if existing.startedAt == .distantPast { existing.startedAt = startedAt }
        return existing
    }
}
