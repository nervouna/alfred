# Contributing

Alfred is a personal project built for one owner, but bug reports and fixes are welcome.

## Issues

- **Bugs:** use the bug report form. The most useful reports give a failing input, what happened and what you expected; a suggested fix is a bonus.
- **Security problems:** report them privately, see [SECURITY.md](SECURITY.md).
- **Feature ideas:** open an issue to discuss it first. Alfred stays small on purpose, so not every idea will fit.

## How the project is developed

Codex maintains Alfred under #239 using `deliver` in Persistent mode. [AGENTS.md](AGENTS.md) describes the review and acceptance requirements for all contributions.

- Read the design note in `docs/` for the area you touch, and keep it true.
- `npm run check` and `npm test` pass; iOS changes follow `ios/README.md` and `ios/AGENTS.md`.
- No new dependencies without discussing it in an issue first.
- Commit messages and PR titles are plain imperative sentences ("Add …", "Fix …"), no type prefixes.
- Each final commit needs explicit independent approval, both GitHub Codex reviews (code and security), all applicable checks including `title` and `ui`, and resolution of all findings.

## Pull requests

Link the issue if one exists. A small fix can be tracked in the PR itself. Include the goal, acceptance criteria, decisions, commands and results, and any remaining gaps. Leave the independent review section for the maintainer.
