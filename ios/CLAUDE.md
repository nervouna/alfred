# iOS client

`README.md` here is the reference (build, run, CI); running the tests and taking screenshots is the `app-test` skill (`.claude/skills/app-test/SKILL.md`), installing on the phone the `phone-install` skill (`.claude/skills/phone-install/SKILL.md`). Lessons for writing UI tests are in `AlfredUITests/CLAUDE.md`, for SwiftUI layout in `Alfred/CLAUDE.md`.

The Mac app (`AlfredMac/`, `SharedUI/`) is described in `README.md`: build, run, pair. A view that needs a platform difference is split into per-platform files (`Surface`), never wrapped in `#if os`.

The Mac app never hands a file from the workspace to another app or to Launch Services (`NSWorkspace.open`, `openURL` on a file, a Finder reveal): files there are written by the agent, and a `.terminal`, `.app` or script opened that way runs outside Alfred's boundaries. Show it inertly in the app (rendered Markdown, PDF, image, or plain text) or not at all. Links follow the same rule: only http and https reach the system (`WebLink`, the root `OpenURLAction`, and the PDF view, which strips every other annotation action).
