# iOS client

`README.md` here is the reference (build, run, CI); running the tests and taking screenshots is the `app-test` skill (`.claude/skills/app-test/SKILL.md`), installing on the phone the `phone-install` skill (`.claude/skills/phone-install/SKILL.md`). Lessons for writing UI tests are in `AlfredUITests/CLAUDE.md`, for SwiftUI layout in `Alfred/CLAUDE.md`.

The Mac app (`AlfredMac/`, `SharedUI/`) is described in `README.md`: build, run, pair. A view that needs a platform difference is split into per-platform files (`Surface`), never wrapped in `#if os`.
