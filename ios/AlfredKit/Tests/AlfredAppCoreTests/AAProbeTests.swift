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

@MainActor
final class AAProbeTests: XCTestCase {
    func testInstallsTheCrashHandler() {
        installProbeHandler()
    }
}
