# OpenCode Review

Run `/review` to review uncommitted changes, review against a base branch, review a commit, or write custom instructions. `/review Check the retry logic` starts a custom review directly, and any text after `/review` is custom instructions.

The reviewer uses a fresh native session at the parent’s location. The parent receives the formatted findings and review context, so a follow-up such as “fix the first one” can refer to the review. `Esc` or `Ctrl+C` (**Interrupt code review**) stops the reviewer. **Show the latest code review** reopens its results panel.

`/review` reports “'/review' is disabled while a task is in progress.” when the parent session is busy or already has a review running or starting. The TUI also refuses while the session has queued prompts. A prompt sent while a review runs waits until the review ends and then reaches the parent after the review result. The TUI shows “Steer messages aren't supported during /review. Press Ctrl+C now to cancel the review.” while it waits. A base-branch review compares `HEAD` with its merge base with the branch, or with the branch’s upstream when the upstream has commits the local branch lacks. When `HEAD` or the branch does not resolve, the reviewer is told to find the merge base itself.

## Install

The plugin targets OpenCode 2.4.3. Use Node.js 26.14.0 and npm 11.21.3, as pinned in `.node-version` and `package.json`, and run `npm ci` in a local checkout. The included `opencode.json` loads the plugin in that checkout. To use it from another checkout, add its absolute path to that project’s `plugins`:

```json
{
  "$schema": "https://opencode.ai/config.json",
  "plugins": ["/absolute/path/to/opencode-review"]
}
```

The review uses the current session model by default. To set a dedicated model, use native plugin options:

```json
{
  "plugins": [
    {
      "package": "/absolute/path/to/opencode-review",
      "options": { "review_model": "provider/model#variant" }
    }
  ]
}
```

The dedicated model must be available, and so must its variant when you name one. Without a variant, the review keeps the session’s variant, or uses the model’s middle variant when it does not offer that one.

The reviewer gets the parent’s tools, including shell, file editing, MCP, and other plugins’ tools, and the parent’s keyed instructions. Web search and fetch, subagents, todos, questions, and session interruption are not offered. Tool calls follow the parent’s permission rules, which come from the parent session and from its agent, or from the location’s default agent when the session has none. A request that would need approval is denied without asking. A shell, read, search, skill, or outside-directory request is denied with “approval policy is Never; reject command”, a file edit with “patch rejected: writing outside of the project; rejected by user approval settings”, and any other tool with “MCP tool call requires approval, but approval policy is never”. An excluded tool is denied with “<tool> is not available during /review”. OpenCode has no sandbox, so under the default `allow` rules the reviewer can run commands and edit files as the parent can. An invalid `review_model` option stops the plugin from loading. With `review_model` set, a `model` passed to `start` only supplies the variant.

## Noninteractive review

Run the executable from the checkout you want reviewed. For a local installation, use `node /absolute/path/to/opencode-review/src/cli.mjs`.

```sh
opencode-review --uncommitted
opencode-review --base main --json
opencode-review --commit abcdef0 --title "Change the output" -o review.txt
printf '%s\n' "Review the retry logic" | opencode-review --ephemeral -
```

The executable sends its requests through `opencode api`, which uses the OpenCode background service by default. `OPENCODE_REVIEW_SERVER` selects another server, and `opencode` reads that server’s password from `OPENCODE_PASSWORD`. `opencode-review --help` lists the targets and options. `-m provider/model#variant` selects the session model, and `--title` requires `--commit`. The executable retries `start` for up to five seconds while the plugin is still loading. Without `--skip-git-repo-check`, it refuses to run unless the working directory or a parent contains `.git`. `--worktree` is not supported for code review. Instructions read from stdin may be UTF-8, with or without a byte order mark, or UTF-16 with a byte order mark.

Without `--json`, the executable prints a header with the working directory, model, provider, reasoning effort, session, and target to stderr, followed by a block for each reviewer tool call and the final message. A completed review also prints its result to stdout, unless both stdout and stderr are terminals. `--color` styles stderr. With `--json`, stdout carries only JSON Lines: `thread.started`, `turn.started`, `item.started` and `item.completed` for each tool call and the final `agent_message`, then `turn.completed` with zero usage. A failed review emits `error`, the `agent_message`, and `turn.failed`, and an interrupted review emits only the `agent_message`.

`-o FILE` is created before the review starts and receives the result of a completed review. It stays empty when the review fails or is interrupted. Without `--json`, a failed review prints `ERROR: <message>` to stderr before and after the final message, and an interrupted review prints `turn interrupted`.

The exit code is 0 when the review completed, 1 when it failed or was interrupted or a request failed, and 2 for invalid arguments. The first `Ctrl+C` cancels the review, which then exits with 1 as interrupted. That includes a review whose `start` request is still in flight, which is cancelled once OpenCode admits it. A `Ctrl+C` before the executable sends `start` exits with 130 and prints nothing further. A second `Ctrl+C` exits with 130 at once, so an ephemeral run can leave its temporary parent session behind.

## Plugin RPC

Import `Review` from `@justjoshn/opencode-review/rpc` and use `client.rpc(Review)`.

- `start` takes a parent `sessionID` and a typed `target`, with optional `model`, `user_facing_hint`, and `ephemeral`. A target is `uncommittedChanges`, `baseBranch` with `branch`, `commit` with `sha` and an optional `title`, or `custom` with `instructions`. Omit `delivery` or pass `inline`. A running review for the parent is cancelled first, and a busy parent turn is interrupted. The response contains `reviewThreadId`, which equals the parent `sessionID`, a `turn` whose `items` hold the target hint as a user message, and the reviewer’s `delegateSessionID`. Invalid input and an unknown session return `invalid_request`, and other start failures return `internal`.
- `wait` takes the parent `sessionID` and an optional `turnID` or `reviewThreadId`. It returns `turn.status`, the parsed `review_output` or `null`, the rendered `review` and `text`, and the failure `error` of a failed review. Without either, it returns the active or latest review, and it reports “Review not found” when nothing matches. `status` reads the active and latest review for the parent.
- `progress` takes the parent `sessionID`, the `turnID`, and an optional `after` cursor. It waits up to 20 seconds for reviewer tool calls after the cursor and returns them with the next `cursor`, and `done` once the review has ended. It keeps the latest 1,000 calls of a review for 10 minutes after it ends.
- `targets` takes `kind`, either `branch` or `commit`, and an optional `sessionID`. It lists local branches with the current branch, or the 100 most recent commits, for a target picker. A Git failure or the five-second listing timeout returns empty lists. Resolving a base branch allows 15 seconds, and a Git failure there fails `start` with `internal`.
- `cancel` takes the parent `sessionID` and an optional `delegateSessionID`. It reports “no active turn to interrupt” when no review is running or the review is still starting. A delegate ID that does not match the running review is rejected with “expected active turn id <running> but found <given>”, so a stale client cannot interrupt a newer review.
- Subscribe to `entered`, `activity`, and `exited` for live lifecycle and tool progress. `activity` names each reviewer `tool`, its call, input, and `state`. `pick` asks the TUI to open the target picker after `/review` with no arguments, and `queued` reports a prompt held until the review ends.

## Native behavior

OpenCode records the parent handoff as a synthetic inbox item and consumes it on the next parent turn. The reviewer uses an archived native session instead of a linked child, since linked-child completion would wake the parent and deliver the raw response. A review does not trigger another parent model request.

The transcript records the handoff under “>> Code review started: <target> <<” and “<< Code review finished >>”, followed by the result. An interrupted review, and a review that fails or completes without any assistant text, reports “Review was interrupted. Please re-run /review and wait for it to complete.” in `text`, and “Reviewer failed to output a response.” in `review`. Its parent handoff tells the model that the user interrupted the review. A completed review whose result has no explanation and no findings reports “Reviewer failed to output a response.” in both fields. Check `turn.status` to distinguish a completed, failed, or interrupted review. An ephemeral run skips that handoff and removes the temporary reviewer, and the executable also removes its temporary parent.

The review rubric replaces the default system prompt of the reviewer. Project instructions, provider transport, permission decisions, worktrees, and the host’s session and configuration commands use OpenCode’s existing mechanisms. Models may produce plain text instead of the requested result object. The parser tries the entire response, then the span between the first and last braces, then preserves the text as the explanation. The result needs `findings`, `overall_correctness`, `overall_explanation`, and `overall_confidence_score`, and every finding needs a `title`, a `body`, a `confidence_score`, an integer `priority`, and a `code_location`. One invalid finding, including a null `priority`, makes the whole response fall back to the explanation.

Run `npm run check` to check formatting, types, lint, the build, test coverage, and dependency advisories. `npm test` runs the unit tests alone.

`test/native_review.py` starts an isolated local OpenCode server and a deterministic streaming fixture. Set `REVIEW_ADAPTER` to the installed chat streaming adapter ID and `REVIEW_CAPTURE` to a capture directory that does not exist yet. Set `REVIEW_TEST_TUI=1` to exercise the terminal picker with tmux. `REVIEW_PLUGIN` can point to an installed package for package-level verification.

## Releases

Push a SemVer tag whose version matches `package.json`, such as `v0.1.0`. A stable version also needs a matching `CHANGELOG.md` section, which becomes the release notes. The [release workflow](.github/workflows/release.yml) runs the quality checks, creates a draft GitHub Release with the npm tarball and `SHA256SUMS.txt`, publishes the tarball with provenance through npm Trusted Publishing, and finalizes the GitHub Release. If publishing fails, the GitHub Release stays a draft.

A prerelease tag such as `v0.2.0-beta.1` publishes under the npm dist-tag `beta`, or `next` when its identifier cannot be a dist-tag. Its GitHub Release is marked as a prerelease and not as the latest, and it uses generated notes when `CHANGELOG.md` has no section for it.

Before pushing the first release tag, register the package on npm without publishing the version you intend to tag. npm requires an existing package before you can [configure a Trusted Publisher](https://docs.npmjs.com/trusted-publishers/). Set the owner to `just-joshn`, the repository to `opencode-review`, the workflow to `release.yml`, and the environment to `release`. Allow direct `npm publish` for that publisher.
