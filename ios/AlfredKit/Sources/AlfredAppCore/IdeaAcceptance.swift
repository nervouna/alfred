import AlfredKit
import Foundation

/// What `idea.accept` takes: the task as the owner confirmed it in the form. A `nil` schedule makes a one-time task that
/// runs at once.
public struct IdeaAcceptance: Equatable {
    public let title: String
    public let brief: String
    public let schedule: Schedule?
    public let model: TaskModel
    public let budgetUsd: Double

    public init(title: String, brief: String, schedule: Schedule?, model: TaskModel, budgetUsd: Double) {
        self.title = title
        self.brief = brief
        self.schedule = schedule
        self.model = model
        self.budgetUsd = budgetUsd
    }
}
