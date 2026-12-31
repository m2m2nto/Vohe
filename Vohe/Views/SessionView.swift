import SwiftUI
import SwiftData

struct SessionView: View {
    enum Mode {
        case perDeck(Deck)
        case global([Card])
    }

    @Environment(\.dismiss) private var dismiss
    @Environment(\.modelContext) private var context
    @Environment(\.scenePhase) private var scenePhase
    @Query private var allPaused: [PausedSession]
    let mode: Mode
    let inverted: Bool
    let wordCount: Int
    let onlyHardest: Bool
    let resume: PausedSession?

    init(deck: Deck, inverted: Bool, wordCount: Int, onlyHardest: Bool, resume: PausedSession?) {
        self.mode = .perDeck(deck)
        self.inverted = inverted
        self.wordCount = wordCount
        self.onlyHardest = onlyHardest
        self.resume = resume
    }

    init(globalCards: [Card], wordCount: Int) {
        self.mode = .global(globalCards)
        self.inverted = false
        self.wordCount = wordCount
        self.onlyHardest = false
        self.resume = nil
    }

    private var deck: Deck? {
        if case .perDeck(let d) = mode { return d }
        return nil
    }

    private var isGlobal: Bool {
        if case .global = mode { return true }
        return false
    }

    // A session that is already a resume can always re-pause; new sessions
    // can pause only while there's room under the cap.
    private var canPause: Bool {
        resume != nil || allPaused.count < PausedSession.cap
    }

    @State private var engine = SessionEngine()
    @State private var isFlipped = false
    @State private var dragOffset: CGSize = .zero
    @State private var showResults = false
    @State private var showExitDialog = false
    @State private var editingCard: Card?
    @State private var fileError: String?

    var body: some View {
        VStack(spacing: 24) {
            header
            Spacer(minLength: 0)
            cardArea
            Spacer(minLength: 0)
            footer
        }
        .padding(20)
        .background(Color(.systemGroupedBackground).ignoresSafeArea())
        .onAppear(perform: buildOrder)
        .onChange(of: scenePhase) { _, phase in
            if phase != .active { engine.voidSample() }
        }
        .confirmationDialog("Exit session?", isPresented: $showExitDialog, titleVisibility: .visible) {
            if !isGlobal && canPause {
                Button("Pause") { pauseAndExit() }
            }
            Button("Discard", role: .destructive) { discardAndExit() }
            Button("Keep going", role: .cancel) {}
        }
        .fullScreenCover(isPresented: $showResults) {
            ResultsView(total: engine.order.count, correct: engine.correct) {
                showResults = false
                dismiss()
            }
        }
        .sheet(item: $editingCard) { card in
            if let cardDeck = card.deck {
                CardEditorSheet(deck: cardDeck, mode: .edit(card)) { front, back, _ in
                    updateCard(card, front: front, back: back)
                }
            }
        }
        .alert(
            "Couldn't Update File",
            isPresented: Binding(
                get: { fileError != nil },
                set: { if !$0 { fileError = nil } }
            )
        ) {
            Button("OK", role: .cancel) { fileError = nil }
        } message: {
            Text(fileError ?? "")
        }
    }

    @ViewBuilder
    private var cardArea: some View {
        if let card = engine.currentCard {
            FlashCard(
                card: card,
                inverted: inverted,
                isFlipped: isFlipped
            )
            .offset(x: dragOffset.width, y: dragOffset.height / 4)
            .rotationEffect(.degrees(Double(dragOffset.width) / 20))
            .overlay(alignment: .topLeading) {
                feedbackBadge(text: "WRONG", color: .red, visible: dragOffset.width < -20)
            }
            .overlay(alignment: .topTrailing) {
                feedbackBadge(text: "CORRECT", color: .green, visible: dragOffset.width > 20)
            }
            .onTapGesture {
                engine.reveal()
                withAnimation(.spring(duration: 0.35)) {
                    isFlipped.toggle()
                }
            }
            .gesture(swipeGesture)
            .id(engine.index)
        }
    }

    private func feedbackBadge(text: String, color: Color, visible: Bool) -> some View {
        Text(text)
            .font(.headline.bold())
            .padding(.horizontal, 10)
            .padding(.vertical, 4)
            .background(color.opacity(0.15))
            .foregroundStyle(color)
            .clipShape(RoundedRectangle(cornerRadius: 6))
            .padding(12)
            .opacity(visible ? min(1, abs(dragOffset.width) / 80) : 0)
    }

    private var header: some View {
        HStack {
            Button("Cancel", role: .cancel) { showExitDialog = true }
            Spacer()
            Text("\(min(engine.index + 1, max(engine.order.count, 1))) / \(engine.order.count)")
                .monospacedDigit()
                .font(.callout.weight(.medium))
            Spacer()
            Text("✓ \(engine.correct)")
                .monospacedDigit()
                .font(.callout.weight(.medium))
                .foregroundStyle(.green)
            Button {
                editingCard = engine.beginEditing()
            } label: {
                Image(systemName: "pencil")
            }
            .accessibilityLabel("Edit card")
            .disabled(engine.currentCard == nil)
        }
    }

    private var footer: some View {
        VStack(spacing: 12) {
            if isFlipped, let card = engine.currentCard, card.needsValidation {
                Button {
                    card.needsValidation = false
                    try? context.save()
                } label: {
                    Label("Translation looks right", systemImage: "checkmark.seal")
                }
                .buttonStyle(.bordered)
                .tint(.orange)
            }
            Text(isFlipped ? "Swipe right if you knew it, left if not" : "Tap the card to reveal")
                .font(.footnote)
                .foregroundStyle(.secondary)
                .multilineTextAlignment(.center)
        }
    }

    private var swipeGesture: some Gesture {
        DragGesture()
            .onChanged { value in
                guard isFlipped, !engine.isTransitioning else { return }
                dragOffset = value.translation
            }
            .onEnded { value in
                guard isFlipped, !engine.isTransitioning else { return }
                let threshold: CGFloat = 100
                if value.translation.width > threshold {
                    advance(wasCorrect: true)
                } else if value.translation.width < -threshold {
                    advance(wasCorrect: false)
                } else {
                    withAnimation(.spring()) { dragOffset = .zero }
                }
            }
    }

    private func buildOrder() {
        guard engine.order.isEmpty else { return }
        switch mode {
        case .global(let cards):
            // Caller supplies the sorted-by-overdueness list; just truncate.
            engine = SessionEngine(order: SessionEngine.capped(cards, slot: wordCount))
        case .perDeck(let deck):
            if let paused = resume {
                engine = SessionEngine(resuming: paused, cards: deck.cards)
            } else if onlyHardest {
                engine = SessionEngine(
                    order: SessionEngine.hardestOrder(deck.cards, deckName: deck.name, slot: wordCount)
                )
            } else {
                engine = SessionEngine(order: SessionEngine.deckOrder(deck.cards, slot: wordCount))
            }
        }
    }

    private func advance(wasCorrect: Bool) {
        guard engine.grade(wasCorrect: wasCorrect) else { return }
        try? context.save()

        withAnimation(.easeOut(duration: 0.25)) {
            dragOffset = CGSize(width: wasCorrect ? 600 : -600, height: 0)
        }
        DispatchQueue.main.asyncAfter(deadline: .now() + 0.25) {
            dragOffset = .zero
            isFlipped = false
            guard engine.finishTransition() else { return }
            if !isGlobal {
                let result = SessionResult(
                    total: engine.order.count,
                    correct: engine.correct,
                    inverted: inverted,
                    startedAt: engine.startedAt,
                    wrongCardIDs: engine.wrongIDs
                )
                result.deck = deck
                context.insert(result)
                if let paused = resume {
                    context.delete(paused)
                }
                try? context.save()
            }
            showResults = true
        }
    }

    private func pauseAndExit() {
        guard let deck = deck else { dismiss(); return }
        let paused = engine.paused(into: resume, inverted: inverted, wordCount: wordCount)
        if resume == nil {
            paused.deck = deck
            context.insert(paused)
        }
        try? context.save()
        dismiss()
    }

    private func discardAndExit() {
        if let paused = resume {
            context.delete(paused)
            try? context.save()
        }
        dismiss()
    }

    private func updateCard(_ card: Card, front: String, back: String) {
        let oldFront = card.front
        let oldBack = card.back
        let changed = card.edit(front: front, back: back)
        try? context.save()
        guard changed, let cardDeck = card.deck else { return }
        DifficultyStore.shared.rename(
            deckName: cardDeck.name,
            oldFront: oldFront, oldBack: oldBack,
            newFront: front, newBack: back
        )
        do {
            try DeckFileStore.write(cardDeck)
        } catch {
            fileError = error.localizedDescription
        }
    }
}

private struct FlashCard: View {
    let card: Card
    let inverted: Bool
    let isFlipped: Bool

    private var frontText: String { inverted ? card.back : card.front }
    private var backText: String { inverted ? card.front : card.back }

    // The suggested text is always `card.back`, which sits on the revealed face
    // normally and on the front face when the session is inverted.
    private var flagsFront: Bool { card.needsValidation && inverted }
    private var flagsBack: Bool { card.needsValidation && !inverted }

    var body: some View {
        ZStack {
            face(text: frontText, accent: false, flagged: flagsFront)
                .opacity(isFlipped ? 0 : 1)
            face(text: backText, accent: true, flagged: flagsBack)
                .rotation3DEffect(.degrees(180), axis: (x: 0, y: 1, z: 0))
                .opacity(isFlipped ? 1 : 0)
        }
        .rotation3DEffect(.degrees(isFlipped ? 180 : 0), axis: (x: 0, y: 1, z: 0))
        .animation(.spring(duration: 0.45), value: isFlipped)
    }

    private func face(text: String, accent: Bool, flagged: Bool) -> some View {
        Text(text)
            .font(.system(size: 38, weight: .semibold, design: .rounded))
            .multilineTextAlignment(.center)
            .padding(28)
            .frame(maxWidth: .infinity, minHeight: 320)
            .background(accent ? Color.accentColor.opacity(0.12) : Color(.secondarySystemGroupedBackground))
            .clipShape(RoundedRectangle(cornerRadius: 24))
            .overlay(
                RoundedRectangle(cornerRadius: 24)
                    .strokeBorder(accent ? Color.accentColor.opacity(0.4) : Color.gray.opacity(0.15), lineWidth: 1)
            )
            .overlay(alignment: .bottom) {
                if flagged {
                    Label("Not validated", systemImage: "sparkles")
                        .font(.caption.weight(.medium))
                        .padding(.horizontal, 10)
                        .padding(.vertical, 5)
                        .background(Color.orange.opacity(0.15))
                        .foregroundStyle(.orange)
                        .clipShape(Capsule())
                        .padding(.bottom, 14)
                }
            }
            .shadow(color: .black.opacity(0.08), radius: 8, y: 4)
    }
}
