import XCTest
import SwiftData
@testable import Vohe

/// The rules of a Session. Each test named after a past bug says which commit
/// fixed it, so a failure here reads as "this one is back".
@MainActor
final class SessionEngineTests: XCTestCase {
    private var container: ModelContainer!
    private var context: ModelContext!
    private var deck: Deck!
    private let start = Date(timeIntervalSinceReferenceDate: 800_000_000)

    override func setUp() async throws {
        let schema = Schema([Deck.self, Card.self, SessionResult.self, PausedSession.self])
        container = try ModelContainer(
            for: schema, configurations: [ModelConfiguration(isStoredInMemoryOnly: true)]
        )
        context = ModelContext(container)
        deck = Deck(name: "SessionEngineTests-\(UUID().uuidString)", language1: "A", language2: "B")
        context.insert(deck)
    }

    override func tearDown() async throws {
        DifficultyStore.shared.removeDeck(named: deck.name)
    }

    private func makeCards(_ count: Int) -> [Card] {
        (0..<count).map { i in
            let card = Card(front: "f\(i)", back: "b\(i)")
            card.deck = deck
            context.insert(card)
            return card
        }
    }

    private func stats(_ card: Card) -> CardStats? {
        DifficultyStore.shared.stats(deckName: deck.name, front: card.front, back: card.back)
    }

    /// One whole showing: revealed after 2s, swiped 1s later.
    @discardableResult
    private func answer(_ engine: inout SessionEngine, _ correct: Bool, at: Date) -> Bool {
        engine.reveal(at: at.addingTimeInterval(2))
        XCTAssertTrue(engine.grade(wasCorrect: correct, at: at.addingTimeInterval(3)))
        return engine.finishTransition(at: at.addingTimeInterval(3))
    }

    // MARK: - Grading

    /// 7a533cd: a second swipe during the exit animation graded the card twice.
    func testASecondSwipeDuringTheTransitionChangesNothing() {
        let cards = makeCards(2)
        var engine = SessionEngine(order: cards, now: start)

        XCTAssertTrue(engine.grade(wasCorrect: true, at: start))
        XCTAssertFalse(engine.grade(wasCorrect: true, at: start))

        XCTAssertEqual(engine.correct, 1)
        XCTAssertEqual(stats(cards[0])?.seen, 1)
        XCTAssertEqual(cards[0].boxIndex, 1)
        XCTAssertFalse(engine.finishTransition(at: start))
        XCTAssertEqual(engine.index, 1)
    }

    func testAnAgainCardComesBackTwiceAndIsScheduledOnce() {
        let card = makeCards(1)[0]
        card.boxIndex = 3
        var engine = SessionEngine(order: [card], now: start)

        XCTAssertFalse(answer(&engine, false, at: start))
        XCTAssertFalse(answer(&engine, false, at: start))
        XCTAssertTrue(answer(&engine, false, at: start), "no third repeat")

        XCTAssertEqual(engine.order.count, 1 + SessionEngine.reinforcementCap)
        XCTAssertEqual(engine.wrongIDs, [card.id], "one wrong card, however often it was missed")
        XCTAssertEqual(stats(card)?.wrong, 3)
        XCTAssertEqual(card.boxIndex, 1)
    }

    func testAGoodRepeatDoesNotPromoteTheCardJustMissed() {
        let card = makeCards(1)[0]
        var engine = SessionEngine(order: [card], now: start)

        answer(&engine, false, at: start)
        let due = card.nextDue
        answer(&engine, true, at: start.addingTimeInterval(86_400))

        XCTAssertEqual(card.boxIndex, 1)
        XCTAssertEqual(card.nextDue, due)
    }

    // MARK: - Orders

    /// 7a533cd: building an order wiped the flag before any card was graded.
    func testBuildingAnOrderLeavesTheCardsAlone() {
        let cards = makeCards(3)
        for card in cards {
            card.wrongLastSession = true
            for _ in 0..<3 {
                DifficultyStore.shared.recordAnswer(
                    deckName: deck.name, front: card.front, back: card.back, wasCorrect: false
                )
            }
        }

        XCTAssertEqual(SessionEngine.deckOrder(cards, slot: 0).count, 3)
        XCTAssertEqual(SessionEngine.hardestOrder(cards, deckName: deck.name, slot: 0).count, 3)

        XCTAssertTrue(cards.allSatisfy(\.wrongLastSession))
    }

    /// The Due boundary is strict: tomorrow's midnight is not today (597a74b).
    func testDeckOrderIsDueThenNewThenUndue() {
        let calendar = Calendar.current
        let today = calendar.startOfDay(for: start)
        func day(_ n: Int) -> Date { calendar.date(byAdding: .day, value: n, to: today)! }
        let cards = makeCards(4)
        (cards[0].boxIndex, cards[0].nextDue) = (1, day(1))
        (cards[2].boxIndex, cards[2].nextDue) = (1, day(0))
        (cards[3].boxIndex, cards[3].nextDue) = (2, day(-4))

        let order = SessionEngine.deckOrder(cards, slot: 0, now: start)

        XCTAssertEqual(order.map(\.id), [cards[3], cards[2], cards[1], cards[0]].map(\.id))
        XCTAssertEqual(SessionEngine.deckOrder(cards, slot: 2, now: start).map(\.id), [cards[3].id, cards[2].id])
    }

    /// a8cd0ac: the button counted one set of cards and the session drew another,
    /// so it could open empty. Every seen/wrong mix must agree.
    func testTheHardestGateCountsExactlyWhatTheSessionDrills() {
        for seen in 0...4 {
            for wrong in 0...seen {
                let card = Card(front: "s\(seen)", back: "w\(wrong)")
                for i in 0..<seen {
                    DifficultyStore.shared.recordAnswer(
                        deckName: deck.name, front: card.front, back: card.back, wasCorrect: i >= wrong
                    )
                }
                let gate = DifficultyStore.shared.hardestCount(
                    deckName: deck.name, fronts: [(card.front, card.back)]
                )
                let order = SessionEngine.hardestOrder([card], deckName: deck.name, slot: 0)
                XCTAssertEqual(gate, order.count, "seen \(seen), wrong \(wrong)")
                XCTAssertEqual(order.count, seen >= 3 && wrong > 0 ? 1 : 0, "seen \(seen), wrong \(wrong)")
            }
        }
    }

    // MARK: - Pause and resume

    /// 7a533cd: resuming forgot which cards were graded and how often they had
    /// come back, and pausing again dropped the repeats added since.
    func testPausingTwiceContinuesTheSameSession() {
        let cards = makeCards(2)
        var engine = SessionEngine(order: cards, now: start)
        answer(&engine, false, at: start)
        let record = engine.paused(into: nil, inverted: true, wordCount: 5)
        XCTAssertEqual(record.cardOrderIDs, [cards[0].id, cards[1].id, cards[0].id])
        XCTAssertTrue(record.inverted)
        XCTAssertEqual(record.wordCount, 5)

        var resumed = SessionEngine(resuming: record, cards: cards, now: start)
        XCTAssertEqual(resumed.order.map(\.id), engine.order.map(\.id))
        XCTAssertEqual(resumed.index, 1)
        XCTAssertEqual(resumed.gradedIDs, engine.gradedIDs)
        XCTAssertEqual(resumed.againCounts, engine.againCounts)
        XCTAssertEqual(resumed.wrongIDs, engine.wrongIDs)
        XCTAssertEqual(resumed.startedAt, engine.startedAt)

        answer(&resumed, false, at: start)
        XCTAssertTrue(resumed.paused(into: record, inverted: true, wordCount: 5) === record)
        XCTAssertEqual(record.cardOrderIDs, resumed.order.map(\.id))
        XCTAssertEqual(record.currentIndex, 2)
        XCTAssertEqual(Set(record.gradedCardIDs), Set(cards.map(\.id)))
        XCTAssertEqual(record.againCounts, resumed.againCounts)
    }

    // MARK: - Timed samples

    func testAGoodFirstShowingIsTimed() {
        let card = makeCards(1)[0]
        var engine = SessionEngine(order: [card], now: start)
        answer(&engine, true, at: start)
        XCTAssertEqual(stats(card)?.timed, 1)
        XCTAssertEqual(stats(card)?.flipSeconds ?? 0, 2, accuracy: 0.001)
        XCTAssertEqual(stats(card)?.swipeSeconds ?? 0, 1, accuracy: 0.001)
    }

    /// 59c1107: a repeat was timed although its answer had just been read.
    func testARepeatIsNeverTimed() {
        let card = makeCards(1)[0]
        var engine = SessionEngine(order: [card], now: start)
        answer(&engine, false, at: start)
        answer(&engine, true, at: start.addingTimeInterval(3))
        XCTAssertEqual(stats(card)?.seen, 2)
        XCTAssertEqual(stats(card)?.timed, 0)
    }

    /// 5bb67d1: time spent in the editor or in another app counted as recall.
    func testAnInterruptedShowingIsNotTimedButTheNextOneIs() {
        let interruptions: [(inout SessionEngine) -> Void] = [
            { $0.voidSample() },
            { XCTAssertNotNil($0.beginEditing()) },
        ]
        for interrupt in interruptions {
            let cards = [Card(front: UUID().uuidString, back: "b"), Card(front: UUID().uuidString, back: "b")]
            for card in cards { card.deck = deck; context.insert(card) }
            var engine = SessionEngine(order: cards, now: start)
            interrupt(&engine)
            answer(&engine, true, at: start)
            answer(&engine, true, at: start.addingTimeInterval(3))
            XCTAssertEqual(stats(cards[0])?.seen, 1)
            XCTAssertEqual(stats(cards[0])?.timed, 0)
            XCTAssertEqual(stats(cards[1])?.timed, 1)
        }
    }

    func testOnlyTheFirstRevealStartsTheSwipeClock() {
        let card = makeCards(1)[0]
        var engine = SessionEngine(order: [card], now: start)
        engine.reveal(at: start.addingTimeInterval(1))
        engine.reveal(at: start.addingTimeInterval(5))
        XCTAssertTrue(engine.grade(wasCorrect: true, at: start.addingTimeInterval(6)))
        XCTAssertEqual(stats(card)?.swipeSeconds ?? 0, 5, accuracy: 0.001)
    }

    // MARK: - Any session at all

    /// Bugs nobody has thought of yet: random swipes, double swipes, edits,
    /// interruptions and pauses, with what must hold after every step. A failure
    /// prints the seed that reproduces it.
    func testRandomSessionsKeepTheirPromises() {
        struct Seeded: RandomNumberGenerator {
            var state: UInt64
            mutating func next() -> UInt64 {
                state = state &* 6_364_136_223_846_793_005 &+ 1_442_695_040_888_963_407
                return state ^ (state >> 33)
            }
        }
        for seed in UInt64(1)...60 {
            var random = Seeded(state: seed)
            let cards = (0..<Int.random(in: 1...6, using: &random)).map { i in
                let card = Card(front: "s\(seed)c\(i)", back: "b")
                card.deck = deck
                context.insert(card)
                return card
            }
            var engine = SessionEngine(order: cards, now: start)
            var record: PausedSession?
            var grades = 0
            var firstBoxes: [UUID: Int] = [:]
            var finished = false

            while !finished {
                XCTAssertLessThan(grades, cards.count * 3 + 1, "seed \(seed) never ends")
                guard grades <= cards.count * 3, let card = engine.currentCard else { break }
                if Int.random(in: 0..<4, using: &random) == 0 { engine.voidSample() }
                if Int.random(in: 0..<4, using: &random) == 0 {
                    record = engine.paused(into: record, inverted: false, wordCount: 0, now: start)
                    engine = SessionEngine(resuming: record!, cards: cards, now: start)
                }
                XCTAssertEqual(engine.currentCard?.id, card.id, "seed \(seed): a pause changed the card")
                engine.reveal(at: start.addingTimeInterval(1))
                let correct = Bool.random(using: &random)
                XCTAssertTrue(engine.grade(wasCorrect: correct, at: start.addingTimeInterval(2)))
                if Bool.random(using: &random) {
                    XCTAssertFalse(engine.grade(wasCorrect: !correct, at: start), "seed \(seed)")
                }
                grades += 1
                if let box = firstBoxes[card.id] {
                    XCTAssertEqual(card.boxIndex, box, "seed \(seed): scheduled twice")
                } else {
                    firstBoxes[card.id] = card.boxIndex
                }
                XCTAssertEqual(card.wrongLastSession, !correct, "seed \(seed)")
                finished = engine.finishTransition(at: start)
            }

            XCTAssertEqual(grades, engine.order.count, "seed \(seed): every place in the order is graded once")
            XCTAssertEqual(engine.gradedIDs, Set(cards.map(\.id)), "seed \(seed): no card is skipped")
            XCTAssertEqual(cards.compactMap { stats($0)?.seen }.reduce(0, +), grades, "seed \(seed)")
            XCTAssertEqual(cards.compactMap { stats($0)?.wrong }.reduce(0, +), grades - engine.correct, "seed \(seed)")
            XCTAssertTrue(cards.allSatisfy { (stats($0)?.timed ?? 0) <= 1 }, "seed \(seed): timed twice")
        }
    }

    // MARK: - Around the session

    /// 12f36bb: on a cold launch the tap arrived before the decks, and was lost.
    func testAReminderTapWaitsForADeckWithCards() {
        let router = NotificationRouter.shared
        router.requestQuickSession()

        XCTAssertNil(router.takeQuickSession(from: nil))
        XCTAssertNil(router.takeQuickSession(from: deck))
        XCTAssertTrue(router.quickSessionRequested, "nothing opened, so the tap still counts")

        _ = makeCards(1)
        XCTAssertNotNil(router.takeQuickSession(from: deck))
        XCTAssertFalse(router.quickSessionRequested)
        XCTAssertNil(router.takeQuickSession(from: deck), "one tap, one session")
    }

    /// 5c04b4e: the footer said "Fastest first" over a list sorted by count.
    func testEverySortPutsFirstWhatItsNotePromises() {
        func timing(_ name: String, times: Int, seconds: Double) -> CardTiming {
            CardTiming(deckName: "d", front: name, back: "b", times: times,
                       averageFlipSeconds: seconds, averageSwipeSeconds: seconds)
        }
        let timings = [timing("slow", times: 9, seconds: 8), timing("fast", times: 1, seconds: 1)]
        for sort in ReactionTimesView.Sort.allCases {
            let first = ReactionTimesView.sorted(timings, by: sort).first?.front
            switch sort.orderNote {
            case "Fastest first.": XCTAssertEqual(first, "fast", "\(sort)")
            case "Most times first.": XCTAssertEqual(first, "slow", "\(sort)")
            default: XCTFail("\(sort) has a note this test cannot check: \(sort.orderNote)")
            }
        }
    }
}
