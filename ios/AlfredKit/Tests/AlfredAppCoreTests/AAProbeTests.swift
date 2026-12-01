import AlfredKit
import Darwin
import XCTest

@testable import AlfredAppCore

nonisolated(unsafe) var probeHandlerInstalled = false

func installProbeHandler() {
    guard !probeHandlerInstalled else { return }
    probeHandlerInstalled = true
    for sig in [SIGSEGV, SIGBUS, SIGILL, SIGTRAP, SIGABRT] {
        var sa = sigaction()
        sa.sa_flags = SA_SIGINFO
        sa.__sigaction_u.__sa_sigaction = { s, info, ctx in
            let ms = ctx!.assumingMemoryBound(to: ucontext_t.self).pointee.uc_mcontext.pointee
            fputs("DIAG fault addr=\(String(describing: info?.pointee.si_addr)) pc=\(String(ms.__ss.__pc, radix: 16)) x22=\(String(ms.__ss.__x.22, radix: 16)) x20=\(String(ms.__ss.__x.20, radix: 16))\n", stderr)
            var di = Dl_info()
            for a in [UInt(ms.__ss.__pc), UInt(ms.__ss.__lr)] {
                if dladdr(UnsafeRawPointer(bitPattern: a), &di) != 0, let n = di.dli_sname {
                    fputs("DIAG sym \(String(cString: n)) +\(a - UInt(bitPattern: di.dli_saddr))\n", stderr)
                }
            }
            signal(s, SIG_DFL)
            raise(s)
        }
        sigaction(sig, &sa, nil)
    }
}

private func probeClient() throws -> (AlfredClient, StubServer) {
    let server = StubServer { _ in StubReply(status: 404) }
    return (AlfredClient(credentials: try server.credentials(), session: server.session), server)
}

@MainActor
final class AAProbeTests: XCTestCase {
    override class func setUp() {
        super.setUp()
        installProbeHandler()
    }

    func testP1CallsTheStaticDirectly() async throws {
        let (client, server) = try probeClient()
        fputs("DIAG P1 before\n", stderr)
        let stream = await AppModel.openEventStream(client, after: 0)
        fputs("DIAG P1 after\n", stderr)
        withExtendedLifetime((stream, server)) {}
    }

    func testP3CallsItThroughAClosure() async throws {
        let (client, server) = try probeClient()
        let open: AppModel.StreamOpener = { client, after in await AppModel.openEventStream(client, after: after) }
        fputs("DIAG P3 before\n", stderr)
        let stream = await open(client, 0)
        fputs("DIAG P3 after\n", stderr)
        withExtendedLifetime((stream, server)) {}
    }
}

@MainActor
final class ZZProbeTests: XCTestCase {
    override class func setUp() {
        super.setUp()
        installProbeHandler()
    }

    func testP2CallsItThroughAFunctionValue() async throws {
        let (client, server) = try probeClient()
        let open: AppModel.StreamOpener = AppModel.openEventStream
        fputs("DIAG P2 before\n", stderr)
        let stream = await open(client, 0)
        fputs("DIAG P2 after\n", stderr)
        withExtendedLifetime((stream, server)) {}
    }
}
