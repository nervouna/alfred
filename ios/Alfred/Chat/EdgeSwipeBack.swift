import SwiftUI
import UIKit

extension View {
    /// Keeps UIKit's interactive pop gesture (the swipe from the left edge) on while this screen shows, though it hides the
    /// system navigation bar, which is what switches the gesture off.
    func edgeSwipeBack() -> some View {
        background(EdgeSwipeBack().frame(width: 0, height: 0))
    }
}

private struct EdgeSwipeBack: UIViewControllerRepresentable {
    func makeUIViewController(context: Context) -> Controller { Controller() }
    func updateUIViewController(_ controller: Controller, context: Context) {}

    /// While it is on screen, the gesture's delegate lets it begin when the stack has a screen to go back to, so never at
    /// the root, where an enabled gesture freezes the stack. When it goes off screen (a page is pushed over the chat, or
    /// the chat is popped) the stack's own delegate comes back: the pages the chat opens show the system bar.
    final class Controller: UIViewController, UIGestureRecognizerDelegate {
        private weak var previous: UIGestureRecognizerDelegate?
        private weak var recognizer: UIGestureRecognizer?

        override func viewDidAppear(_ animated: Bool) {
            super.viewDidAppear(animated)
            guard let gesture = navigationController?.interactivePopGestureRecognizer, gesture.delegate !== self else { return }
            previous = gesture.delegate
            recognizer = gesture
            gesture.delegate = self
        }

        override func viewDidDisappear(_ animated: Bool) {
            super.viewDidDisappear(animated)
            if let recognizer, recognizer.delegate === self { recognizer.delegate = previous }
        }

        func gestureRecognizerShouldBegin(_ gestureRecognizer: UIGestureRecognizer) -> Bool {
            (navigationController?.viewControllers.count ?? 0) > 1
        }
    }
}
