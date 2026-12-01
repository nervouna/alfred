import AlfredAppCore
import AlfredKit
import XCTest

@MainActor
final class MacAttachmentTests: XCTestCase {
    private var directory: URL!
    private var model: AppModel!

    override func setUpWithError() throws {
        directory = FileManager.default.temporaryDirectory.appending(path: "attach-" + UUID().uuidString)
        try FileManager.default.createDirectory(at: directory, withIntermediateDirectories: true)
        model = AppModel(store: InMemoryCredentialStore())
    }

    override func tearDown() async throws {
        model.removeAllAttachmentsForTests()
        try? FileManager.default.removeItem(at: directory)
    }

    @discardableResult
    private func makeFile(_ name: String, in folder: URL? = nil, bytes: Int = 16) throws -> URL {
        let parent = folder ?? directory!
        try FileManager.default.createDirectory(at: parent, withIntermediateDirectories: true)
        let url = parent.appending(path: name)
        try Data(repeating: 0x61, count: bytes).write(to: url)
        return url
    }

    // MARK: The plan

    func testFilesPassInOrder() throws {
        let urls = [try makeFile("a.txt"), try makeFile("b.png")]
        let plan = AttachmentIntake.plan(for: urls, alreadyAttached: [])
        XCTAssertEqual(plan.urls, urls)
        XCTAssertEqual(plan.notices, [])
    }

    func testADroppedFolderIsRefusedAndTheFilesAroundItStay() throws {
        let folder = directory.appending(path: "photos")
        try FileManager.default.createDirectory(at: folder, withIntermediateDirectories: true)
        let file = try makeFile("a.txt")
        let plan = AttachmentIntake.plan(for: [folder, file], alreadyAttached: [])
        XCTAssertEqual(plan.urls, [file])
        XCTAssertEqual(plan.notices, ["「photos」是文件夹，没有添加"])
    }

    func testAWebAddressIsNotAFile() {
        let plan = AttachmentIntake.plan(for: [URL(string: "https://example.com/report.pdf")!], alreadyAttached: [])
        XCTAssertEqual(plan.urls, [])
        XCTAssertEqual(plan.notices, [AttachmentRefusal.unreadable(name: "report.pdf").message])
    }

    func testAFilePickedTwiceInOneGoIsAddedOnce() throws {
        let file = try makeFile("a.txt")
        let plan = AttachmentIntake.plan(for: [file, file], alreadyAttached: [])
        XCTAssertEqual(plan.urls, [file])
        XCTAssertEqual(plan.notices, ["「a.txt」已在附件中，没有重复添加"])
    }

    func testAFilePickedAgainAfterItWasAttachedIsNotAddedAgain() async throws {
        let file = try makeFile("a.txt")
        await model.attachChosen([file])
        XCTAssertEqual(model.draftAttachments.map(\.name), ["a.txt"])

        await model.attachChosen([file])
        XCTAssertEqual(model.draftAttachments.map(\.name), ["a.txt"])
        XCTAssertEqual(model.actionFailure, "「a.txt」已在附件中，没有重复添加")
    }

    func testAnotherFileWithTheSameNameButOtherContentIsAdded() async throws {
        let first = try makeFile("a.txt", in: directory.appending(path: "one"), bytes: 10)
        let second = try makeFile("a.txt", in: directory.appending(path: "two"), bytes: 20)
        await model.attachChosen([first, second])
        XCTAssertEqual(model.draftAttachments.map(\.size), [10, 20])
        XCTAssertNil(model.actionFailure)
    }

    // MARK: The shared limits, reached through the Mac's path

    func testTheEleventhFileIsRefusedWithTheSharedWords() async throws {
        let urls = try (1...11).map { try makeFile("file-\($0).txt", bytes: $0) }
        await model.attachChosen(urls)
        XCTAssertEqual(model.draftAttachments.count, AttachmentLimits.maxCount)
        XCTAssertEqual(model.actionFailure, AttachmentRefusal.tooMany(name: "file-11.txt").message)
    }

    func testAFileOverTheSizeLimitIsRefusedWithTheSharedWords() async throws {
        let big = directory.appending(path: "big.bin")
        XCTAssertTrue(FileManager.default.createFile(atPath: big.path, contents: nil))
        let handle = try FileHandle(forWritingTo: big)
        try handle.truncate(atOffset: UInt64(AttachmentLimits.maxBytes) + 1)
        try handle.close()
        let small = try makeFile("small.txt")

        await model.attachChosen([big, small])
        XCTAssertEqual(model.draftAttachments.map(\.name), ["small.txt"])
        XCTAssertEqual(model.actionFailure, AttachmentRefusal.tooLarge(name: "big.bin").message)
    }

    func testWhatTheMacLeavesOutAndWhatTheSharedPathRefusesAreSaidTogether() async throws {
        let folder = directory.appending(path: "dir")
        try FileManager.default.createDirectory(at: folder, withIntermediateDirectories: true)
        let urls = [folder] + (try (1...11).map { try makeFile("f-\($0).txt", bytes: $0) })
        await model.attachChosen(urls)
        XCTAssertEqual(model.draftAttachments.count, 10)
        XCTAssertEqual(
            model.actionFailure,
            "「dir」是文件夹，没有添加\n" + AttachmentRefusal.tooMany(name: "f-11.txt").message
        )
    }

    func testFilesAloneCanBeSent() {
        XCTAssertFalse(ComposerKey.canSend("  "))
        XCTAssertTrue(ComposerKey.canSend("  ", hasAttachments: true))
        XCTAssertTrue(ComposerKey.canSend("hi"))
    }

    func testNothingToSayLeavesNoFailure() async throws {
        await model.attachChosen([try makeFile("a.txt")])
        XCTAssertNil(model.actionFailure)
    }
}

extension AppModel {
    /// Deletes the staged copies a test made.
    func removeAllAttachmentsForTests() {
        for attachment in draftAttachments {
            removeAttachment(id: attachment.id)
        }
    }
}
