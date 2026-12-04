# Changelog

## 0.1.0

### Added

- Run `/review` to review uncommitted changes, compare against a base branch, review a commit, or provide custom instructions.
- Run `opencode-review` from a terminal for headless reviews. Use JSON Lines output, a managed Git worktree, or an ephemeral session.
- Start, track, cancel, and retrieve reviews through the typed OpenCode RPC.
- Run the reviewer in an isolated OpenCode session. View the findings in the TUI or refer to them in a follow-up prompt.
- Inherit the parent session’s permissions, including those of its agent or, when it has none, the location’s default agent, and expose configured integration tools listed in `review_tools`.
- Inspect the repository with the read-only `review_git` tool, which does not run hooks, signature programs, or filter drivers from the repository’s Git config.
- Exit the executable with 0, 1, or 130 for completed, failed, or interrupted reviews, save failed and interrupted results with `-o`, and exit at once on a second `Ctrl+C`.
