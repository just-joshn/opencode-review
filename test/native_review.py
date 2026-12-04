import base64
import concurrent.futures
import contextlib
import http.server
import json
import os
from pathlib import Path
import re
import secrets
import shutil
import signal
import socket
import subprocess
import tempfile
import threading
import time
import urllib.error
import urllib.request

ROOT = Path(os.environ.get("REVIEW_PLUGIN", Path(__file__).resolve().parents[1]))
OUTPUT = Path(os.environ["REVIEW_CAPTURE"])
OUTPUT.mkdir(parents=True)
FIXTURE = Path(tempfile.mkdtemp(prefix="review-native-", dir=os.environ.get("REVIEW_TMP")))
HOME = FIXTURE / "home"
REPO = FIXTURE / "project"
HOME.mkdir()
REPO.mkdir()
ENV = {
    "PATH": os.environ["PATH"], "HOME": str(HOME), "TMPDIR": str(FIXTURE),
    "XDG_CONFIG_HOME": str(HOME / "config"), "XDG_DATA_HOME": str(HOME / "data"),
    "XDG_STATE_HOME": str(HOME / "state"), "XDG_CACHE_HOME": str(HOME / "cache"),
    "OPENCODE_DISABLE_MODELS_FETCH": "1", "OPENCODE_DISABLE_AUTOUPDATE": "1",
    "REVIEW_FIXTURE_KEY": "fixture-credential", "GIT_CONFIG_NOSYSTEM": "1",
    "GIT_CONFIG_GLOBAL": os.devnull, "TERM": "xterm-256color", "LANG": "en_US.UTF-8",
    "OPENCODE_PASSWORD": secrets.token_urlsafe(32),
}
REQUESTS = []
RPC = []
WAITING = threading.Event()
RELEASE = threading.Event()
FINDING = {
    "findings": [{
        "title": "[P1] Keep the input", "body": "Fixture review detail.",
        "confidence_score": 0.75, "priority": 1,
        "code_location": {"absolute_file_path": str(REPO / "data.txt"), "line_range": {"start": 1, "end": 1}},
    }],
    "overall_correctness": "patch is incorrect", "overall_explanation": "Fixture review finding.",
    "overall_confidence_score": 0.75,
}


class Provider(http.server.BaseHTTPRequestHandler):
    def do_POST(self):
        request = json.loads(self.rfile.read(int(self.headers["Content-Length"])))
        REQUESTS.append(request)
        messages = request["messages"]
        text = json.dumps(messages, ensure_ascii=False)
        tool_request = "Fixture tool review" in text or "Fixture ask review" in text
        denial_request = "Fixture denied read" in text
        extra_request = "Fixture extra tool" in text
        tool_done = any(item["role"] == "tool" for item in messages)
        if ("Fixture interrupt review" in text or "Fixture missing reviewer" in text) and request["model"] == "reviewer":
            WAITING.set()
            RELEASE.wait(25)
            return
        if "Fixture model failure" in text and request["model"] == "reviewer":
            self.send_error(400, "Fixture failure")
            return
        if "Fixture empty review" in text and request["model"] == "reviewer":
            delta, finish = {}, "stop"
        elif (tool_request or denial_request or extra_request) and not tool_done:
            tool = "read" if denial_request else "fixture_lookup" if extra_request else "shell"
            arguments = {"path": str(REPO / ".env")} if denial_request else {} if extra_request else {"command": "git status --short"}
            delta = {"tool_calls": [{
                "index": 0, "id": "call_fixture", "type": "function",
                "function": {"name": tool, "arguments": json.dumps(arguments)},
            }]}
            finish = "tool_calls"
        else:
            if request["model"] == "parent":
                answer = "Fixture parent response."
            elif "Fixture priority review" in text:
                answer = json.dumps({**FINDING, "findings": [{k: v for k, v in FINDING["findings"][0].items() if k != "priority"}]})
            else:
                answer = "```json\n" + json.dumps(FINDING) + "\n```"
            delta, finish = {"content": answer}, "stop"
        base = {"id": "chunk_fixture", "object": "chat.completion.chunk", "created": 1, "model": request["model"]}
        chunks = [
            {**base, "choices": [{"index": 0, "delta": {"role": "assistant", **delta}, "finish_reason": None}]},
            {**base, "choices": [{"index": 0, "delta": {}, "finish_reason": finish}]},
        ]
        payload = ("".join("data: " + json.dumps(chunk) + "\n\n" for chunk in chunks) + "data: [DONE]\n\n").encode()
        self.send_response(200)
        self.send_header("Content-Type", "text/event-stream")
        self.send_header("Content-Length", str(len(payload)))
        self.end_headers()
        with contextlib.suppress(BrokenPipeError):
            self.wfile.write(payload)

    def log_message(self, *args):
        pass


def git(*args):
    return subprocess.check_output(["git", *args], cwd=REPO, env=ENV, text=True).strip()


def call(path, payload=None, method=None, code=None):
    request = urllib.request.Request(
        BASE + path, method=method,
        data=None if payload is None else json.dumps(payload).encode(),
        headers={"Content-Type": "application/json", "Authorization": "Basic " +
                 base64.b64encode(("opencode:" + ENV["OPENCODE_PASSWORD"]).encode()).decode()},
    )
    try:
        with urllib.request.urlopen(request, timeout=35) as response:
            status, text = response.status, response.read()
    except urllib.error.HTTPError as error:
        status, text = error.code, error.read()
    data = json.loads(text) if text else None
    RPC.append({"path": path, "payload": payload, "status": status, "data": data})
    assert status == code if code is not None else 200 <= status < 300, (path, status, data)
    return data


def rpc(method, **payload):
    return call(f"/api/rpc/review/{method}?location%5Bdirectory%5D={REPO}", {"input": payload})["output"]


def refuse(method, message, **payload):
    try:
        rpc(method, **payload)
    except AssertionError as error:
        assert message in str(error), (method, error)
    else:
        raise AssertionError(f"{method} was accepted")


def wait_review(parent, run):
    assert run["reviewThreadId"] == parent and run["sessionID"] == parent
    assert run["delegateSessionID"] != parent and run["turn"]["status"] == "inProgress"
    return rpc("wait", sessionID=parent, turnID=run["turn"]["id"])


def session():
    return call("/api/session", {"location": {"directory": str(REPO)}, "model": {"providerID": "fixture", "id": "parent"}})["data"]["id"]


def verify_rpc():
    parent = session()
    call(f"/api/session/{parent}/prompt", {"text": "Parent-only evidence."})
    call(f"/api/experimental/session/{parent}/wait", {})
    call(f"/api/experimental/session/{parent}/instructions/entries/review-test",
         {"value": "Fixture parent keyed instruction."}, method="PUT")
    for target, delivery in [
        ({"type": "uncommittedChanges"}, "detached"),
        ({"type": "baseBranch", "branch": " "}, "inline"),
    ]:
        try:
            rpc("start", sessionID=parent, target=target, delivery=delivery)
        except AssertionError as error:
            assert "input" in str(error) or "invalid_request" in str(error), error
            if delivery == "detached":
                assert "unknown variant `detached`, expected `inline`" in str(error), error
        else:
            raise AssertionError("Invalid request was accepted")
    refuse("cancel", "no active turn to interrupt", sessionID=parent)
    refuse("status", "session not found: ses_unknown", sessionID="ses_unknown")
    run = rpc("start", sessionID=parent, target={"type": "custom", "instructions": " Fixture tool review "}, delivery=None)
    assert run["turn"]["items"] == [{
        "type": "userMessage", "id": run["turn"]["id"],
        "content": [{"type": "text", "text": "Fixture tool review"}],
    }], run
    result = wait_review(parent, run)
    assert result["turn"]["status"] == "completed", result
    assert result["review_output"] == FINDING, result
    progress = rpc("progress", sessionID=parent, turnID=run["turn"]["id"])
    assert progress["done"] is True and progress["cursor"] == progress["events"][-1]["seq"], progress
    shell = [item for item in progress["events"] if item["tool"] == "shell"]
    assert [item["state"] for item in shell] == ["started", "completed"], progress
    assert shell[0]["input"]["command"] == "git status --short" and "MM data.txt" in shell[1]["output"], shell
    assert rpc("progress", sessionID=parent, turnID=run["turn"]["id"], after=progress["cursor"])["events"] == []
    assert "Fixture review finding." in result["text"]
    review_requests = [item for item in REQUESTS if item["model"] == "reviewer"]
    assert len(review_requests) == 2, review_requests
    assert all("Parent-only evidence." not in json.dumps(item["messages"]) for item in review_requests)
    assert any("Fixture project instructions." in json.dumps(item["messages"]) for item in review_requests)
    assert any("Fixture parent keyed instruction." in json.dumps(item["messages"]) for item in review_requests)
    assert any("# Review guidelines:" in json.dumps(item["messages"]) for item in review_requests)
    tool_names = {tool["function"]["name"] for tool in review_requests[0]["tools"]}
    assert {"shell", "edit", "write", "read", "glob", "grep", "fixture_lookup"} <= tool_names, tool_names
    assert not {"review_git", "webfetch", "websearch", "subagent", "question", "todowrite"} & tool_names, tool_names
    rubric = (ROOT / "prompts/review-rubric.txt").read_text().strip()
    system = [item for item in review_requests[0]["messages"] if item["role"] == "system"]
    assert system and system[0]["content"].lstrip().startswith(rubric[:80]), system[:1]
    assert "MM data.txt" in json.dumps(review_requests[-1]["messages"]), review_requests[-1]
    assert "?? untracked.txt" in json.dumps(review_requests[-1]["messages"])
    assert rpc("status", sessionID=parent)["latest"] == result
    assert rpc("wait", sessionID=parent, reviewThreadId=run["delegateSessionID"]) == result
    call(f"/api/session/{parent}/prompt", {"text": "Use the first review finding."})
    call(f"/api/experimental/session/{parent}/wait", {})
    assert any("<user_action>" in json.dumps(item["messages"]) and "Keep the input" in json.dumps(item["messages"])
               for item in REQUESTS if item["model"] == "parent")
    fork = call(f"/api/session/{parent}/fork", {})["data"]["id"]
    fork_review = rpc("status", sessionID=fork)["latest"]
    assert fork != parent and fork_review["sessionID"] == fork and fork_review["review_output"] == FINDING
    branches = rpc("targets", kind="branch")
    assert branches["currentBranch"] == "main" and branches["branches"] == ["main"], branches
    assert len(rpc("targets", sessionID=parent, kind="commit")["commits"]) == 1
    priority = rpc("start", sessionID=parent, target={"type": "custom", "instructions": "Fixture priority review"})
    priority_result = wait_review(parent, priority)
    assert priority_result["review_output"]["findings"] == []
    assert '"title": "[P1] Keep the input"' in priority_result["text"]
    active = rpc("start", sessionID=parent, target={"type": "custom", "instructions": "Fixture interrupt review"})
    assert WAITING.wait(12), "Model did not enter the blocking fixture"
    with concurrent.futures.ThreadPoolExecutor() as pool:
        cancellation = pool.submit(rpc, "cancel", sessionID=parent, delegateSessionID=active["delegateSessionID"])
        assert cancellation.result(timeout=12)["interrupted"]
        RELEASE.set()
    interrupted = wait_review(parent, active)
    assert interrupted["turn"]["status"] == "interrupted", interrupted
    assert interrupted["review"] == "Reviewer failed to output a response."
    assert "Review was interrupted" in interrupted["text"]
    denied = rpc("start", sessionID=parent, target={"type": "custom", "instructions": "Fixture denied read"})
    assert wait_review(parent, denied)["turn"]["status"] == "completed"
    denied_output = json.dumps([message for message in REQUESTS[-1]["messages"] if message["role"] == "tool"])
    assert "approval policy is Never; reject command" in denied_output and "REVIEW_PRIVATE_FIXTURE" not in denied_output, denied_output
    asking = call("/api/session", {"location": {"directory": str(REPO)},
                                   "model": {"providerID": "fixture", "id": "parent"},
                                   "permissions": [{"action": "shell", "resource": "*", "effect": "ask"}]})["data"]["id"]
    ask = rpc("start", sessionID=asking, target={"type": "custom", "instructions": "Fixture ask review"})
    assert wait_review(asking, ask)["turn"]["status"] == "completed"
    ask_requests = [item for item in REQUESTS if "Fixture ask review" in json.dumps(item["messages"]) and item["model"] == "reviewer"]
    ask_output = json.dumps([message for message in ask_requests[-1]["messages"] if message["role"] == "tool"])
    assert "approval policy is Never; reject command" in ask_output and "MM data.txt" not in ask_output, ask_output
    pending = call("/api/permission/request")
    assert not json.dumps(pending).count(asking), pending
    for effect, exposed in [("inherit", True), ("deny", False)]:
        rules = [] if effect == "inherit" else [{"action": "fixture_lookup", "resource": "*", "effect": effect}]
        granted = call("/api/session", {"location": {"directory": str(REPO)},
                                        "model": {"providerID": "fixture", "id": "parent"},
                                        "permissions": rules})["data"]["id"]
        extra = rpc("start", sessionID=granted, target={"type": "custom", "instructions": f"Fixture extra tool {effect}"})
        assert wait_review(granted, extra)["turn"]["status"] == "completed"
        extra_requests = [item for item in REQUESTS if f"Fixture extra tool {effect}" in json.dumps(item["messages"])]
        extra_output = json.dumps([message for message in extra_requests[-1]["messages"] if message["role"] == "tool"])
        assert ("FIXTURE_EXTRA_VALUE" in extra_output) == exposed, (effect, extra_output)
    empty = rpc("start", sessionID=parent, target={"type": "custom", "instructions": "Fixture empty review"})
    empty_result = wait_review(parent, empty)
    assert empty_result["turn"]["status"] == "completed", empty_result
    assert empty_result["review"] == "Reviewer failed to output a response.", empty_result
    assert "Review was interrupted" in empty_result["text"] and empty_result["review_output"] is None, empty_result
    failed = rpc("start", sessionID=parent, target={"type": "custom", "instructions": "Fixture model failure"})
    failed_result = wait_review(parent, failed)
    assert failed_result["turn"]["status"] == "failed"
    assert failed_result["review"] == "Reviewer failed to output a response.", failed_result
    assert "Review was interrupted" in failed_result["text"] and failed_result["error"], failed_result
    WAITING.clear()
    RELEASE.clear()
    first = rpc("start", sessionID=parent, target={"type": "custom", "instructions": "Fixture interrupt review"})
    assert WAITING.wait(12), "Model did not enter the blocking fixture"
    second = rpc("start", sessionID=parent, target={"type": "custom", "instructions": "Fixture replace review"})
    RELEASE.set()
    assert wait_review(parent, first)["turn"]["status"] == "interrupted"
    assert wait_review(parent, second)["turn"]["status"] == "completed"
    WAITING.clear()
    RELEASE.clear()
    missing = rpc("start", sessionID=parent, target={"type": "custom", "instructions": "Fixture missing reviewer"})
    try:
        assert WAITING.wait(12)
        call(f"/api/session/{missing['delegateSessionID']}", method="DELETE")
        assert wait_review(parent, missing)["turn"]["status"] == "interrupted"
        assert rpc("status", sessionID=parent)["active"] is None
    finally:
        RELEASE.set()
    return parent


def cli(*args, stdin=None, timeout=60):
    env = {**ENV, "OPENCODE_REVIEW_SERVER": BASE}
    return subprocess.run(
        ["node", str(ROOT / "src/cli.mjs"), *args],
        cwd=REPO, env=env, encoding="utf8", input=stdin,
        stdout=subprocess.PIPE, stderr=subprocess.PIPE, timeout=timeout,
    )


def verify_cli():
    last = OUTPUT / "last.txt"
    proc = cli("Fixture tool review", "--json", "--ephemeral", "-o", str(last))
    (OUTPUT / "cli.stdout").write_text(proc.stdout)
    (OUTPUT / "cli.stderr").write_text(proc.stderr)
    assert proc.returncode == 0 and proc.stderr == "", proc.stderr
    events = [json.loads(line) for line in proc.stdout.splitlines()]
    assert [event["type"] for event in events] == [
        "thread.started", "turn.started", "item.started", "item.completed", "item.completed", "turn.completed",
    ], events
    started, completed, message = events[2]["item"], events[3]["item"], events[4]["item"]
    assert started["type"] == "command_execution" and started["status"] == "in_progress" and started["id"] == "item_0", started
    assert completed["command"] == "git status --short" and completed["exit_code"] == 0 and completed["status"] == "completed", completed
    assert "MM data.txt" in completed["aggregated_output"], completed
    assert message["type"] == "agent_message" and message["id"] == "item_1" and "Fixture review finding." in message["text"], message
    assert events[5]["usage"] == {
        "input_tokens": 0, "cached_input_tokens": 0, "cache_write_input_tokens": 0,
        "output_tokens": 0, "reasoning_output_tokens": 0,
    }
    assert last.read_text() == message["text"]
    call(f"/api/session/{events[0]['thread_id']}", code=404)

    human = cli("Fixture tool review", "--ephemeral")
    assert human.returncode == 0, human.stderr
    assert "Fixture review finding." in human.stdout and "tokens used" not in human.stderr
    assert human.stderr.startswith("OpenCode Review v0.1.0\n--------\nworkdir: "), human.stderr
    for fragment in ["model: parent\nprovider: fixture\n", "session id: ses_", "user\nFixture tool review\n",
                     "exec\ngit status --short in ", " succeeded in ", "opencode\nFixture review finding."]:
        assert fragment in human.stderr, (fragment, human.stderr)

    failed = cli("Fixture model failure", "--ephemeral", "-o", str(last))
    assert failed.returncode == 1 and failed.stdout == "" and last.read_text() == "", failed
    assert failed.stderr.count("ERROR: ") == 2 and "Review was interrupted." in failed.stderr, failed.stderr
    empty = cli("Fixture empty review", "--ephemeral", "-o", str(last))
    assert empty.returncode == 0 and "Review was interrupted." in empty.stdout and last.read_text() == empty.stdout.rstrip("\n"), empty

    worktree = cli("--worktree=fixture-review", "--base", "main")
    assert worktree.returncode == 1 and worktree.stderr == "Error: `--worktree` is not supported for code review\n", worktree
    usage = cli("a", "b")
    assert usage.returncode == 2 and usage.stderr.startswith("error: unexpected argument 'b' found"), usage
    outside = subprocess.run(
        ["node", str(ROOT / "src/cli.mjs"), "--uncommitted"], cwd=FIXTURE, env={**ENV, "OPENCODE_REVIEW_SERVER": BASE},
        encoding="utf8", stdout=subprocess.PIPE, stderr=subprocess.PIPE, timeout=60)
    assert outside.returncode == 1 and outside.stderr == "Not inside a trusted directory and --skip-git-repo-check was not specified.\n", outside

    WAITING.clear()
    RELEASE.clear()
    env = {**ENV, "OPENCODE_REVIEW_SERVER": BASE}
    process = subprocess.Popen(["node", str(ROOT / "src/cli.mjs"), "Fixture interrupt review", "--ephemeral", "-o", str(last)],
                               cwd=REPO, env=env, encoding="utf8", stdout=subprocess.PIPE, stderr=subprocess.PIPE)
    try:
        assert WAITING.wait(30), "The CLI did not reach the blocking fixture"
        process.send_signal(signal.SIGINT)
        out, err = process.communicate(timeout=60)
    finally:
        RELEASE.set()
        if process.poll() is None:
            process.kill()
    assert process.returncode == 1 and out == "" and last.read_text() == "", (process.returncode, out, err)
    assert err.rstrip().endswith("opencode\nReview was interrupted. Please re-run /review and wait for it to complete.\nturn interrupted"), err


def interrupt_active_review(parent, tmux, see, pane):
    WAITING.clear()
    RELEASE.clear()
    send = lambda *keys: tmux("send-keys", "-t", "review:0.0", *keys)
    send("-l", "/review Fixture interrupt review")
    send("Enter")
    see(rb"esc to interrupt")
    assert WAITING.wait(12), "Model did not enter the blocking fixture"
    assert rpc("status", sessionID=parent)["active"] is not None
    send("-l", "/rev")
    see(rb"review my current changes and find issues")
    send("Escape")
    time.sleep(0.8)
    assert b"review my current changes and find issues" not in pane(), pane().decode()
    assert rpc("status", sessionID=parent)["active"] is not None, "Esc closed the autocomplete and the review"
    send("C-u")
    send("-l", "Hello during review")
    send("Enter")
    see(rb"Steer messages aren't supported during /review")
    held = len([item for item in REQUESTS if item["model"] == "parent" and "Hello during review" in json.dumps(item["messages"])])
    assert held == 0, "The prompt was delivered during the review"
    send("Escape")
    deadline = time.monotonic() + 20
    while True:
        latest = rpc("status", sessionID=parent)["latest"]
        if latest and latest["user_facing_hint"] == "Fixture interrupt review" and latest["turn"]["status"] == "interrupted":
            break
        assert time.monotonic() < deadline, latest
        time.sleep(0.1)
    RELEASE.set()
    deadline = time.monotonic() + 20
    while True:
        delivered = [item for item in REQUESTS if item["model"] == "parent" and "Hello during review" in json.dumps(item["messages"])]
        if delivered:
            break
        assert time.monotonic() < deadline, "The held prompt was never delivered"
        time.sleep(0.1)
    messages = delivered[-1]["messages"]
    order = [json.dumps(message) for message in messages]
    review = next(i for i, text in enumerate(order) if "<user_action>" in text and "interrupted" in text)
    prompt = next(i for i, text in enumerate(order) if "Hello during review" in text)
    assert review < prompt, (review, prompt)


def verify_tui(parent):
    server_name = f"review-probe-{os.getpid()}"
    binary = shutil.which("tmux")
    def tmux(*args):
        return subprocess.check_output([binary, "-L", server_name, *args], cwd=REPO, env=ENV)
    def pane():
        return tmux("capture-pane", "-p", "-t", "review:0.0")
    def see(pattern):
        deadline = time.monotonic() + 25
        while time.monotonic() < deadline:
            view = pane()
            if re.search(pattern, view, flags=re.I):
                (OUTPUT / "tui.log").open("ab").write(view + b"\n\n")
                return
            time.sleep(0.07)
        raise AssertionError(f"Missing {pattern!r}: {view.decode()}")
    try:
        tmux("new-session", "-d", "-s", "review", "-x", "132", "-y", "47",
             f"exec opencode --server {BASE} --session {parent}")
        see(rb"OpenCode|review")
        tmux("send-keys", "-t", "review:0.0", "-l", "/review")
        see(rb"review my current changes and find issues")
        autocomplete = pane()
        assert autocomplete.count(b"review my current changes and find issues") == 1, autocomplete.decode()
        assert b"defaults to uncommitted" not in autocomplete, autocomplete.decode()
        tmux("send-keys", "-t", "review:0.0", "Enter")
        deadline = time.monotonic() + 5
        while time.monotonic() < deadline:
            view = pane()
            if b"Select a review preset" in view:
                break
            if re.search(rb"(?m)^\s*\xe2\x94\x83\s+/review\s*$", view) and b"find issues" not in view:
                tmux("send-keys", "-t", "review:0.0", "Enter")
                break
            time.sleep(0.05)
        see(rb"Select a review preset")
        tmux("send-keys", "-t", "review:0.0", "Enter")
        see(rb"Select a base branch")
        tmux("send-keys", "-t", "review:0.0", "Escape")
        see(rb"Select a review preset")
        tmux("send-keys", "-t", "review:0.0", "Down", "Enter")
        status = rpc("status", sessionID=parent)
        deadline = time.monotonic() + 20
        while not status["latest"] or status["latest"]["target"]["type"] != "uncommittedChanges":
            assert time.monotonic() < deadline, status
            time.sleep(0.08)
            status = rpc("status", sessionID=parent)
        see(rb"Code review finished")
        tmux("send-keys", "-t", "review:0.0", "-l", "/review Fixture inline review")
        see(rb"Fixture inline review")
        tmux("send-keys", "-t", "review:0.0", "Enter")
        deadline = time.monotonic() + 20
        while time.monotonic() < deadline:
            latest = rpc("status", sessionID=parent)["latest"]
            if latest and latest["user_facing_hint"] == "Fixture inline review":
                break
            time.sleep(0.1)
        else:
            raise AssertionError("Inline review did not finish")
        interrupt_active_review(parent, tmux, see, pane)
    finally:
        with contextlib.suppress(subprocess.CalledProcessError):
            (OUTPUT / "tui.log").open("ab").write(pane())
            tmux("kill-server")


with http.server.ThreadingHTTPServer(("127.0.0.1", 0), Provider) as mock:
    threading.Thread(target=mock.serve_forever, daemon=True).start()
    git("init", "-q", "-b", "main")
    (REPO / "data.txt").write_text("baseline\n")
    git("add", "data.txt")
    git("-c", "user.name=Fixture", "-c", "user.email=fixture@example.invalid", "commit", "-qm", "Baseline")
    (REPO / "data.txt").write_text("staged\n")
    git("add", "data.txt")
    (REPO / "data.txt").write_text("unstaged\n")
    (REPO / "untracked.txt").write_text("untracked\n")
    (REPO / "AGENTS.md").write_text("Fixture project instructions.\n")
    (REPO / ".env").write_text("REVIEW_PRIVATE_FIXTURE=unused\n")
    extra_plugin = FIXTURE / "extra-tool"
    extra_plugin.mkdir()
    (extra_plugin / "package.json").write_text(json.dumps(
        {"name": "fixture-extra-tool", "type": "module", "exports": {".": "./index.js"}}))
    (extra_plugin / "index.js").write_text("""export default {
  id: "fixture-extra-tool",
  async setup(ctx) {
    await ctx.tool.transform((editor) => {
      editor.add({
        name: "fixture_lookup",
        description: "Return a fixed fixture value.",
        input: { type: "object", properties: {}, additionalProperties: false },
        options: { codemode: false },
        execute: async () => ({ content: "FIXTURE_EXTRA_VALUE" }),
      });
    });
  },
};
""")
    config = {
        "plugins": [
            {"package": str(ROOT), "options": {"review_model": "fixture/reviewer"}},
            {"package": str(extra_plugin)},
        ],
        "default_agent": "fixture-parent",
        "agents": {"fixture-parent": {"permissions": [{"action": "fixture_lookup", "resource": "*", "effect": "allow"}]}},
        "model": "fixture/parent",
        "providers": {
            "fixture": {
                "name": "Fixture",
                "env": ["REVIEW_FIXTURE_KEY"],
                "package": os.environ["REVIEW_ADAPTER"],
                "settings": {"baseURL": f"http://127.0.0.1:{mock.server_port}/v1"},
                "models": {
                    m: {"name": m, "capabilities": {"tools": True}, "limit": {"context": 64000, "output": 8000}}
                    for m in ["parent", "reviewer"]
                },
            },
        },
    }
    config_dir = HOME / "config/opencode"
    config_dir.mkdir(parents=True)
    (config_dir / "opencode.json").write_text(json.dumps(config))
    with socket.socket() as port:
        port.bind(("127.0.0.1", 0))
        port_number = port.getsockname()[1]
    BASE = f"http://127.0.0.1:{port_number}"
    with (OUTPUT / "server.log").open("w") as log:
        server = subprocess.Popen(["opencode", "serve", "--hostname", "127.0.0.1", "--port", str(port_number)],
                                  cwd=REPO, env=ENV, stdout=log, stderr=log)
        try:
            deadline = time.monotonic() + 20
            while time.monotonic() < deadline:
                try:
                    call("/api/info")
                    break
                except (urllib.error.URLError, AssertionError):
                    if server.poll() is not None:
                        raise
                    time.sleep(0.1)
            else:
                raise AssertionError("OpenCode Server failed to start")
            parent = verify_rpc()
            print("RPC passed", flush=True)
            verify_cli()
            print("CLI passed", flush=True)
            if os.environ.get("REVIEW_TEST_TUI") == "1":
                verify_tui(parent)
                print("TUI passed", flush=True)
        finally:
            RELEASE.set()
            server.terminate()
            try:
                server.wait(timeout=8)
            except subprocess.TimeoutExpired:
                server.kill()
                server.wait()
            (OUTPUT / "rpc.json").write_text(json.dumps(RPC, indent=2))
            (OUTPUT / "model.json").write_text(json.dumps(REQUESTS, indent=2))
            shutil.rmtree(FIXTURE)
