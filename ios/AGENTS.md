# iOS client

The Mac app never hands a file from the workspace to another app or to Launch Services (`NSWorkspace.open`, `openURL` on a file, a Finder reveal): files there are written by the agent, and a `.terminal`, `.app` or script opened that way runs outside Alfred's boundaries. Show it inertly in the app (rendered Markdown, PDF, image, or plain text) or not at all. Links follow the same rule: only http and https reach the system (`WebLink`, the root `OpenURLAction`, and the PDF view, which strips every other annotation action).
