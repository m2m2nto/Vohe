import XCTest
import SwiftData
@testable import Vohe

/// The app's half of contract/*.json: it must send those requests and understand
/// those answers. web/tests/contract.test.ts holds the server to the same files.
@MainActor
final class ContractTests: XCTestCase {
    private struct Exchange {
        let method: String, path: String, status: Int
        let request: NSDictionary?
        let response: Data
    }

    /// Plays the server: answers one exchange and keeps what it was asked.
    private final class Server: URLProtocol {
        nonisolated(unsafe) static var answer: (status: Int, body: Data) = (200, Data())
        nonisolated(unsafe) static var asked: (method: String?, path: String?, body: Data) = (nil, nil, Data())

        override class func canInit(with request: URLRequest) -> Bool { true }
        override class func canonicalRequest(for request: URLRequest) -> URLRequest { request }
        override func stopLoading() {}
        override func startLoading() {
            var body = Data()
            if let stream = request.httpBodyStream {
                stream.open()
                var buffer = [UInt8](repeating: 0, count: 4096)
                while case let read = stream.read(&buffer, maxLength: buffer.count), read > 0 {
                    body.append(contentsOf: buffer[..<read])
                }
                stream.close()
            }
            Self.asked = (request.httpMethod, request.url?.path, body)
            let response = HTTPURLResponse(
                url: request.url!, statusCode: Self.answer.status, httpVersion: nil, headerFields: nil
            )!
            client?.urlProtocol(self, didReceive: response, cacheStoragePolicy: .notAllowed)
            client?.urlProtocol(self, didLoad: Self.answer.body)
            client?.urlProtocolDidFinishLoading(self)
        }
    }

    private static let directory = URL(fileURLWithPath: #filePath)
        .deletingLastPathComponent().deletingLastPathComponent()
        .appendingPathComponent("contract")

    private var client: BackendClient!
    private var container: ModelContainer!
    private var context: ModelContext!

    override func setUp() async throws {
        let configuration = URLSessionConfiguration.ephemeral
        configuration.protocolClasses = [Server.self]
        client = BackendClient(
            settings: BackendSettings(address: "https://vohe.test", username: "ada", token: "t"),
            session: URLSession(configuration: configuration)
        )
        container = try ModelContainer(
            for: Schema([Deck.self, Card.self, SessionResult.self, PausedSession.self]),
            configurations: [ModelConfiguration(isStoredInMemoryOnly: true)]
        )
        context = ModelContext(container)
    }

    private func exchange(_ name: String) throws -> Exchange {
        let data = try Data(contentsOf: Self.directory.appendingPathComponent("\(name).json"))
        let json = try XCTUnwrap(JSONSerialization.jsonObject(with: data) as? [String: Any])
        return Exchange(
            method: try XCTUnwrap(json["method"] as? String),
            path: try XCTUnwrap(json["path"] as? String),
            status: try XCTUnwrap(json["status"] as? Int),
            request: json["request"] as? NSDictionary,
            response: try JSONSerialization.data(withJSONObject: try XCTUnwrap(json["response"]))
        )
    }

    private func words(_ exchange: Exchange) throws -> [RemoteWord] {
        let entries = try XCTUnwrap(exchange.request?["entries"])
        return try JSONDecoder().decode(
            [RemoteWord].self, from: JSONSerialization.data(withJSONObject: entries)
        )
    }

    /// Runs one call against its recorded answer and checks what it asked for.
    private func play<T>(_ name: String, _ call: (Exchange) async throws -> T) async throws -> T {
        let recorded = try exchange(name)
        Server.answer = (recorded.status, recorded.response)
        let result = try await call(recorded)
        XCTAssertEqual(Server.asked.method, recorded.method, name)
        XCTAssertEqual(Server.asked.path, recorded.path, name)
        if let request = recorded.request {
            XCTAssertEqual(
                try JSONSerialization.jsonObject(with: Server.asked.body) as? NSDictionary, request, name
            )
        }
        return result
    }

    func testTheAppSpeaksEveryExchange() async throws {
        let files = try FileManager.default.contentsOfDirectory(atPath: Self.directory.path)
        XCTAssertEqual(
            Set(files),
            ["session.json", "catalog.json", "dictionary.json", "submit.json", "proposal-status.json", "error.json"],
            "a new exchange needs a check here too"
        )

        let token = try await play("session") { _ in
            try await client.signIn(username: "ada", password: "secret")
        }
        XCTAssertEqual(token, "app.3.800000000.mac")

        let catalog = try await play("catalog") { _ in try await client.catalog() }
        XCTAssertEqual(catalog, [RemoteDictionarySummary(
            id: 7, name: "Croatian-Italian", language1: "Croatian", language2: "Italian",
            version: 3, wordCount: 2
        )])

        let dictionary = try await play("dictionary") { _ in try await client.dictionary(id: 7) }
        XCTAssertEqual(dictionary.version, 3)
        XCTAssertEqual(dictionary.entries.map(\.word), ["pas", "tako-tako"])
        XCTAssertEqual(dictionary.entries.map(\.translation), ["cane", "così così"])

        let receipt = try await play("submit") { try await client.submit(try words($0), toDictionary: 7) }
        XCTAssertEqual(receipt.accepted, 1)
        XCTAssertEqual(receipt.alreadyPending, 1)
        XCTAssertEqual(receipt.invalid.map(\.word), ["a - b"])

        let answer = try await play("proposal-status") {
            try await client.proposalStatuses(of: try words($0), inDictionary: 7)
        }
        XCTAssertEqual(answer.version, 4)
        XCTAssertEqual(answer.statuses, [.pending, .approved, .rejected, .unknown])

        let refused = try exchange("error")
        Server.answer = (refused.status, refused.response)
        do {
            _ = try await client.submit([], toDictionary: 7)
            XCTFail("a 400 must throw")
        } catch BackendError.server(let message) {
            XCTAssertEqual(message, "'entries' is empty.")
        }
    }

    // MARK: - What the statuses do to the cards

    private func waitingDeck(_ words: [RemoteWord], synced: Int) -> (Deck, [Card]) {
        let deck = Deck(name: "Croatian-Italian", language1: "Croatian", language2: "Italian")
        deck.remoteID = 7
        deck.syncedVersion = synced
        context.insert(deck)
        let cards = words.map { word in
            let card = Card(front: word.word, back: word.translation)
            card.deck = deck
            card.pendingReview = true
            context.insert(card)
            return card
        }
        return (deck, cards)
    }

    private func isWaiting(_ word: String, in deck: Deck) -> Bool? {
        deck.cards.first { $0.front == word }?.pendingReview
    }

    /// A rejected word used to wait forever: nothing ever told the app.
    func testOnlySettledWordsStopWaiting() async throws {
        let recorded = try exchange("proposal-status")
        Server.answer = (recorded.status, recorded.response)
        let (deck, _) = waitingDeck(try words(recorded), synced: 3)

        await DictionarySync.refreshProposals(in: [deck], using: client)

        XCTAssertEqual(isWaiting("kuća", in: deck), true, "still in the queue")
        XCTAssertEqual(isWaiting("mačka", in: deck), true, "approved in v4, which this deck hasn't pulled")
        XCTAssertEqual(isWaiting("pas", in: deck), false, "rejected")
        XCTAssertEqual(isWaiting("a - b", in: deck), false, "never queued")
        XCTAssertTrue(deck.updateAvailable, "an approval is an update to take")
        XCTAssertEqual(Set(DictionarySync.cardsToSubmit(in: deck).map(\.front)), ["pas", "a - b"])
    }

    /// Approved, then taken out of the dictionary again: no update will clear it.
    func testAnApprovedWordTheLatestVersionLacksStopsWaiting() async throws {
        let recorded = try exchange("proposal-status")
        Server.answer = (recorded.status, recorded.response)
        let (deck, _) = waitingDeck(try words(recorded), synced: 4)

        await DictionarySync.refreshProposals(in: [deck], using: client)

        XCTAssertEqual(isWaiting("mačka", in: deck), false)
        XCTAssertEqual(isWaiting("kuća", in: deck), true)
    }

    /// Offline, an older server without the route, or an answer of the wrong
    /// length must never be read as a verdict.
    func testNoAnswerChangesNothing() async throws {
        for answer in [(404, "{}"), (500, "oops"), (200, #"{"version":9,"statuses":["rejected"]}"#)] {
            Server.answer = (answer.0, Data(answer.1.utf8))
            let (deck, cards) = waitingDeck(
                [RemoteWord(word: "a", translation: "b"), RemoteWord(word: "c", translation: "d")], synced: 3
            )
            await DictionarySync.refreshProposals(in: [deck], using: client)
            XCTAssertTrue(cards.allSatisfy(\.pendingReview), "\(answer)")
            XCTAssertFalse(deck.updateAvailable, "\(answer)")
        }
    }

    func testARefusedWordIsNotMarkedWaiting() {
        let (_, cards) = waitingDeck(
            [RemoteWord(word: "kuća", translation: "casa"), RemoteWord(word: "a - b", translation: "c")], synced: 3
        )
        cards.forEach { $0.pendingReview = false }

        DictionarySync.markSubmitted(cards, refused: ["a - b"])

        XCTAssertEqual(cards.map(\.pendingReview), [true, false])
    }
}
