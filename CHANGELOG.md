# Changelog

## 0.1.0

### Added

- Run `/review` to review uncommitted changes, compare against a base branch, review a commit, or provide custom instructions.
- Run `opencode-review` from a terminal for headless reviews. Use JSON Lines output or an ephemeral session.
- Start, track, cancel, and retrieve reviews through the typed OpenCode RPC.
- Run the reviewer in an isolated OpenCode session. View the findings in the TUI or refer to them in a follow-up prompt.
- Give the reviewer the parent session’s tools and permission rules, including those of its agent or, when it has none, the location’s default agent. Requests that would need approval are denied, and web, subagent, todo, question, and session-interruption tools are not offered.
- Hold prompts sent during a review until it ends, interrupt a review with `Esc` or `Ctrl+C`, and refuse `/review` while the session is busy.
- Report reviewer tool calls through the `progress` RPC, stream them from the executable as human-readable blocks or JSON Lines, and exit with 0 for a completed review, 1 for a failed or interrupted one, 2 for invalid arguments, and 130 when stopped before the review starts or by a second `Ctrl+C`.
