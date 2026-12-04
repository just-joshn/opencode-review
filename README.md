# OpenCode Review

Run `/review` to review uncommitted changes, review against a base branch, review a commit, or write custom instructions. `/review Check the retry logic` starts a custom review directly. `/review` also accepts the executable’s target flags, such as `/review --base main`, so custom instructions cannot start with `--`.

The reviewer uses a fresh native session at the parent’s location. The parent receives the formatted findings and review context, so a follow-up such as “fix the first one” can refer to the review. **Interrupt code review** (`Ctrl+C`) stops the reviewer. **Show the latest code review** reopens its results panel.

A parent session runs one review at a time, and it must be idle when the review starts. While the review runs, the parent rejects new prompts. A base-branch review compares `HEAD` with its merge base with the branch, or with the branch’s upstream when the local branch is behind it.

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

The reviewer can use read, search, and read-only Git tools. `review_git` runs `status`, `diff`, `show`, `log`, `merge-base`, `rev-parse`, `rev-list`, and `ls-files` with hooks, the file system monitor, external diff programs, text conversion, signature verification, and filter drivers from the repository’s own Git config disabled. Filters from your global or system Git config, such as Git LFS, still run. It accepts only an allowlist of flags, stops after 15 seconds or 2 MiB of output, and limits `log` to 100 commits. The reviewer inherits the parent’s configured permissions and keyed instructions. It denies requests that would require approval. To expose a configured integration tool, list its exact namespaced ID in `review_tools` and allow it through the parent’s permission rules. Those rules come from the parent session and from its agent, or from the location’s default agent when the session has none. The plugin cannot make an integration tool read-only. Native web, shell, editing, and subagent tools are excluded from review. An invalid `review_model` or `review_tools` option stops the plugin from loading.

## Noninteractive review

Run the executable from the checkout you want reviewed. For a local installation, use `node /absolute/path/to/opencode-review/src/cli.mjs`.

```sh
opencode-review --uncommitted
opencode-review --base main --json
opencode-review --commit abcdef0 --title "Change the output" -o review.txt
printf '%s\n' "Review the retry logic" | opencode-review --ephemeral -
```

The executable sends its requests through `opencode api`, which uses the OpenCode background service by default. `OPENCODE_REVIEW_SERVER` selects another server, and `opencode` reads that server’s password from `OPENCODE_PASSWORD`. `--worktree[=NAME]` uses the project’s native worktree strategy. Install the plugin at the destination location before running a review there. `opencode-review --help` lists the targets and options.

The exit code follows the review’s final status: 0 when it completed, 1 when it failed, and 130 when it was interrupted. A failed request exits with 1. `-o FILE` saves the formatted review text, also with `--json`, whenever the review returns a result.

The first `Ctrl+C` aborts pending session, worktree, and wait requests. If the review has started, the executable then cancels it and prints the interrupted result. A review that finishes before the cancellation keeps its status. A `Ctrl+C` before the executable requests the review exits with 130 and prints nothing. A second `Ctrl+C` exits at once, so an ephemeral run can leave its temporary parent session behind.

## Plugin RPC

Import `Review` from `@justjoshn/opencode-review/rpc` and use `client.rpc(Review)`.

- `start` takes a parent `sessionID` and a typed `target`, with optional `model`, `user_facing_hint`, and `ephemeral`. A target is `uncommittedChanges`, `baseBranch` with `branch`, `commit` with `sha` and an optional `title`, or `custom` with `instructions`. Omit `delivery` or pass `inline`. The response contains `reviewThreadId`, which equals the parent `sessionID`, a `turn.id`, and the reviewer’s `delegateSessionID`. A rejected start returns an `invalid_request` error.
- `wait` takes the parent `sessionID` and an optional `turnID`. It returns `turn.status`, the parsed `review_output` or `null`, and the rendered `review` and `text`. Without `turnID`, it returns the active or latest review. `status` reads the active and latest review for the parent.
- `targets` takes `kind`, either `branch` or `commit`, and an optional `sessionID`. It lists local branches with the current branch, or the 100 most recent commits, for a target picker.
- `cancel` takes the parent `sessionID` and an optional `delegateSessionID`. The delegate ID prevents a stale client from interrupting a newer review.
- Subscribe to `entered`, `activity`, and `exited` for live lifecycle and tool progress. `activity` names each reviewer `tool` and its `state`. `pick` asks the TUI to open the target picker after `/review` with no arguments.

## Native behavior

OpenCode records the parent handoff as a synthetic inbox item and consumes it on the next parent turn. The reviewer uses an archived native session instead of a linked child, since linked-child completion would wake the parent and deliver the raw response. A review does not trigger another parent model request.

An interrupted review’s `text` reads “Review was interrupted. Please re-run /review and wait for it to complete.”, and its parent handoff tells the model that the user interrupted the review. Its `review` field reads “Reviewer failed to output a response.”, as do both fields of a review that completes or fails without final output. Check `turn.status` to distinguish a completed, failed, or interrupted review. An ephemeral run skips that handoff and removes the temporary reviewer, and the executable also removes its temporary parent.

Project instructions, provider transport, permission decisions, worktrees, and the host’s session and configuration commands use OpenCode’s existing mechanisms. Models may produce plain text instead of the requested result object. The parser tries the entire response, then the span between the first and last braces, then preserves the text as the explanation. Every finding needs an integer `priority`, a `confidence_score`, and a `code_location`. One invalid finding makes the whole response fall back to the explanation.

Run `npm run check` to check formatting, types, lint, the build, test coverage, and dependency advisories. `npm test` runs the unit tests alone.

`test/native_review.py` starts an isolated local OpenCode server and a deterministic streaming fixture. Set `REVIEW_ADAPTER` to the installed chat streaming adapter ID and `REVIEW_CAPTURE` to a capture directory that does not exist yet. Set `REVIEW_TEST_TUI=1` to exercise the terminal picker with tmux. `REVIEW_PLUGIN` can point to an installed package for package-level verification.

## Releases

Push a SemVer tag whose version matches `package.json`, such as `v0.1.0`. A stable version also needs a matching `CHANGELOG.md` section, which becomes the release notes. The [release workflow](.github/workflows/release.yml) runs the quality checks, creates a draft GitHub Release with the npm tarball and `SHA256SUMS.txt`, publishes the tarball with provenance through npm Trusted Publishing, and finalizes the GitHub Release. If publishing fails, the GitHub Release stays a draft.

A prerelease tag such as `v0.2.0-beta.1` publishes under the npm dist-tag `beta`, or `next` when its identifier cannot be a dist-tag. Its GitHub Release is marked as a prerelease and not as the latest, and it uses generated notes when `CHANGELOG.md` has no section for it.

Before pushing the first release tag, register the package on npm without publishing the version you intend to tag. npm requires an existing package before you can [configure a Trusted Publisher](https://docs.npmjs.com/trusted-publishers/). Set the owner to `just-joshn`, the repository to `opencode-review`, the workflow to `release.yml`, and the environment to `release`. Allow direct `npm publish` for that publisher.
