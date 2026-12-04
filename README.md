# OpenCode Review

Run `/review` to review uncommitted changes, review against a base branch, review a commit, or write custom instructions. `/review Check the retry logic` starts a custom review directly.

The reviewer uses a fresh native session at the parent’s location. The parent receives the formatted findings and review context, so a follow-up such as “fix the first one” can refer to the review. **Interrupt code review** (`Ctrl+C`) stops the reviewer. **Show the latest code review** reopens its results panel.

## Install

The plugin targets OpenCode 2.4.3. Run `npm ci` in a local checkout. The included `opencode.json` loads the plugin in that checkout. To use it from another checkout, add its absolute path to that project’s `plugins`:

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

The reviewer can use read, search, and read-only Git tools. It inherits the parent’s configured permissions and keyed instructions. It denies requests that would require approval. To expose a configured integration tool, list its exact namespaced ID in `review_tools` and allow it through the parent’s permission rules. The plugin cannot make an integration tool read-only. Native web, shell, editing, and subagent tools are excluded from review.

## Noninteractive review

Run the executable from the checkout you want reviewed. For a local installation, use `node /absolute/path/to/opencode-review/src/cli.mjs`.

```sh
opencode-review --uncommitted
opencode-review --base main --json
opencode-review --commit abcdef0 --title "Change the output" -o review.txt
printf '%s\n' "Review the retry logic" | opencode-review --ephemeral -
```

The executable uses the OpenCode background service by default. `OPENCODE_REVIEW_SERVER` selects an existing server and `OPENCODE_PASSWORD` supplies its password. `--worktree[=NAME]` uses the project’s native worktree strategy. Install the plugin at the destination location before running a review there.

## Plugin RPC

Import `Review` from `@justjoshn/opencode-review/rpc` and use `client.rpc(Review)`.

- `start` takes a parent `sessionID` and a typed `target`. Omit `delivery` or pass `inline`. The response contains the original `reviewThreadId`, a `turn.id`, and a `delegateSessionID`.
- `wait` takes the parent `sessionID` and `turnID` and returns the structured output and rendered text. `status` reads the active and latest review for the parent.
- `cancel` takes the parent `sessionID` and an optional `delegateSessionID`. The delegate ID prevents a stale client from interrupting a newer review.
- Subscribe to `entered`, `activity`, and `exited` for live lifecycle and tool progress.

## Native behavior

OpenCode records the parent handoff as a synthetic inbox item and consumes it on the next parent turn. The reviewer uses an archived native session instead of a linked child, since linked-child completion would wake the parent and deliver the raw response. A review does not trigger another parent model request.

The final review item uses fallback text when the model produces no final output. The separate parent handoff explains the interruption. Check `turn.status` to distinguish cancellation from a failed model execution. An ephemeral run skips that handoff and removes the temporary reviewer, and the executable also removes its temporary parent.

Project instructions, provider transport, permission decisions, worktrees, and the host’s session and configuration commands use OpenCode’s existing mechanisms. Models may produce plain text instead of the requested result object. The parser tries the entire response, then the span between the first and last braces, then preserves the text as the explanation. Findings in a parsed result require a numeric priority.

Run `npm run check` and `npm test` to verify the plugin and its review contracts.

`test/native_review.py` starts an isolated local OpenCode server and a deterministic streaming fixture. Set `REVIEW_ADAPTER` to the installed chat streaming adapter ID and `REVIEW_CAPTURE` to a fresh capture directory. Set `REVIEW_TEST_TUI=1` to exercise the terminal picker with tmux. `REVIEW_PLUGIN` can point to an installed package for package-level verification.

## Releases

Push an annotated SemVer tag that matches `package.json` and `CHANGELOG.md`, such as `v0.1.0`. The [release workflow](.github/workflows/release.yml) runs the quality checks, creates a draft GitHub Release with the npm tarball and `SHA256SUMS.txt`, publishes the tarball with provenance through npm Trusted Publishing, and finalizes the GitHub Release.

Before pushing the first release tag, register the package on npm without publishing the version you intend to tag. npm requires an existing package before you can [configure a Trusted Publisher](https://docs.npmjs.com/trusted-publishers/). Set the owner to `just-joshn`, the repository to `opencode-review`, the workflow to `release.yml`, and the environment to `release`. Allow direct `npm publish` for that publisher.
