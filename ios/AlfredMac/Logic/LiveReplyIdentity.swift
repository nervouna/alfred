/// The identity of the bubbles of a run's draft. A draft holds only the parts not stored yet (storing a message clears
/// it), so a part's place in its run is the number of messages the run has stored plus its index in the draft.
struct LiveReplyIdentity {
    private var stored: [String: Int] = [:]

    /// `storedRunIds` is the run id of each stored outbound message that has one.
    init(storedRunIds: [String]) {
        for runId in storedRunIds { stored[runId, default: 0] += 1 }
    }

    /// The row id of the draft part at `index` of the run's draft.
    func id(runId: String, index: Int) -> String {
        "\(runId).\(stored[runId, default: 0] + index)"
    }
}
