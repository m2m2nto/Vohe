import SwiftUI
import UIKit
import UserNotifications

@Observable
final class NotificationRouter {
    static let shared = NotificationRouter()
    /// Only `takeQuickSession` may clear this, and only by opening something.
    private(set) var quickSessionRequested: Bool = false
    private init() {}

    func requestQuickSession() { quickSessionRequested = true }

    /// Hands a tapped reminder its deck, and only then forgets the tap. On a cold
    /// launch the decks may not have loaded yet, so a request that finds nothing
    /// to open stays pending for the next attempt.
    func takeQuickSession(from deck: Deck?) -> Deck? {
        guard quickSessionRequested, let deck, !deck.cards.isEmpty else { return nil }
        quickSessionRequested = false
        return deck
    }
}

final class NotificationDelegate: NSObject, UNUserNotificationCenterDelegate {
    static let shared = NotificationDelegate()
    static let reminderIdentifierPrefix = "vohe.reminder."

    func userNotificationCenter(
        _ center: UNUserNotificationCenter,
        willPresent notification: UNNotification
    ) async -> UNNotificationPresentationOptions {
        [.banner, .sound]
    }

    func userNotificationCenter(
        _ center: UNUserNotificationCenter,
        didReceive response: UNNotificationResponse,
        withCompletionHandler completionHandler: @escaping () -> Void
    ) {
        defer { completionHandler() }
        let id = response.notification.request.identifier
        guard id.hasPrefix(Self.reminderIdentifierPrefix) else { return }
        guard response.actionIdentifier == UNNotificationDefaultActionIdentifier else { return }
        DispatchQueue.main.async {
            NotificationRouter.shared.requestQuickSession()
        }
    }
}

final class AppDelegate: NSObject, UIApplicationDelegate {
    func application(
        _ application: UIApplication,
        didFinishLaunchingWithOptions launchOptions: [UIApplication.LaunchOptionsKey: Any]? = nil
    ) -> Bool {
        UNUserNotificationCenter.current().delegate = NotificationDelegate.shared
        return true
    }
}
