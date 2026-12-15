"""Exercise an actual OpenCode server using a scripted local model provider."""

import argparse
import base64
from contextlib import closing
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
import json
import os
from pathlib import Path
import re
import socket
import sqlite3
import subprocess
import sys
from tempfile import TemporaryDirectory
from threading import Event, Thread
import time
from urllib.error import HTTPError
from urllib.parse import quote
from urllib.request import Request, urlopen

# The fixture runs in a directory with non-ASCII characters. A console that
# cannot encode them (a cp1252 Windows runner) used to raise UnicodeEncodeError
# from the diagnostics printer, hiding the very failure it was reporting.
for _stream in (sys.stdout, sys.stderr):
    _reconfigure = getattr(_stream, "reconfigure", None)
    if _reconfigure is not None:
        try:
            _reconfigure(encoding="utf-8", errors="replace")
        except (ValueError, OSError):
            pass

ROOT = Path(__file__).resolve().parents[1]
TOPIC = "Compare two options for a local cache."
WAKE = re.compile(r"MyBuddies speaking token for .*?, room ([0-9a-f-]+), turn (\d+) \((\w+)\)")
BUSY = re.compile(r"Start MyBuddies busy check for (ses_\w+)")
PARKED = re.compile(r"Start MyBuddies parked check for (ses_\w+)")
PLAIN = "MyBuddies fixture ordinary prompt."
UPDATE = "Add reliability under repeated restarts to the comparison."


def tool(name, arguments, key):
    return {"tool_calls": [{
        "index": 0,
        "id": f"call_{key}",
        "type": "function",
        "function": {"name": name, "arguments": json.dumps(arguments)},
    }]}


def contribute(phase, turn, arguments, suffix=""):
    if turn <= 2:
        return tool("mybuddies_say", dict(arguments, text=f"Point from turn {turn}"), f"say_{turn}{suffix}")
    return tool("mybuddies_pass", dict(arguments, outcome="ignore_me"), f"pass_{turn}{suffix}")


def reply(request):
    messages = request.get("messages", [])
    latest = messages[-1]
    content = str(latest.get("content", ""))
    previous = latest.get("tool_call_id", "")
    definitions = {item["function"]["name"]: item for item in request.get("tools", []) if "function" in item}
    registered = set(definitions)
    if latest.get("role") == "user" and PLAIN in content and registered:
        Model.ordinary_tools = {key: definitions[key] for key in definitions if key.startswith("mybuddies_")}
    if Model.hold_speaker:
        if previous == "call_say_2":
            Model.peer_spoke.set()
        if previous == "call_say_1":
            Model.peer_spoke.wait(timeout=10)
            time.sleep(0.2)
    if latest.get("role") == "user" and "Stay busy for the MyBuddies test." in content:
        # Busy longer than the 3-minute takeover window: the holder must be
        # skipped, not joined mid-work.
        time.sleep(200)
    if latest.get("role") == "user" and "Block the worker for the parked test." in content:
        # Block longer than the 3-minute takeover window: the room must park
        # on a busy skip, not have the worker join mid-block.
        Model.release_worker.wait(timeout=200)
    if latest.get("role") == "user" and "mybuddies_start" in registered:
        busy = BUSY.search(content)
        parked = PARKED.search(content)
        if parked:
            peers = [{"name": "reviewer", "session": parked[1]}]
            if Model.revision_votes:
                peers.append({"name": "skeptic"})
            return tool("mybuddies_start", {"topic": TOPIC, "peers": peers}, "start_parked")
        if busy or "Start MyBuddies end-to-end smoke" in content:
            peers = [{"name": "reviewer"}]
            if busy:
                peers.insert(0, {"name": "busy-peer", "session": busy[1]})
            return tool("mybuddies_start", {"topic": TOPIC, "peers": peers}, "start")
    if previous == "call_start_parked":
        assert json.loads(content)["ok"]
        return {"content": "Done."}
    if previous in {"call_start", "call_direct_read"}:
        result = json.loads(content)
        if result["ok"]:
            args = {"room": result["room"], "turn": result["turn"]}
            if previous == "call_start":
                return tool("mybuddies_read", args, "direct_read")
            return tool("mybuddies_say", dict(args, text="Point from turn 1"), "direct_say")
    notices = [str(message.get("content", "")) for message in messages if WAKE.match(str(message.get("content", "")))]
    if notices and "mybuddies_read" in registered:
        notice = notices[-1]
        room, raw_turn, phase = WAKE.match(notice).groups()
        turn = int(raw_turn)
        receipt_match = re.search(r"Receipt: (\S+)", notice)
        offer = {"receipt": receipt_match.group(1)} if receipt_match else None
        if turn == 1 and not previous:
            Model.member_tools = {key: definitions[key] for key in definitions if key.startswith("mybuddies_")}
            Model.first_wake.set()
            Model.allow_reply.wait(timeout=25)
        args = {"room": room, "turn": turn}
        if not previous:
            Model.commit_requests[turn] = 1
            Model.inline[turn] = offer is not None
            if offer:
                return contribute(phase, turn, dict(args, receipt=offer["receipt"]))
            return tool("mybuddies_read", args, f"read_{turn}")
        if previous.startswith("call_read_"):
            Model.commit_requests[turn] += 1
            result = json.loads(content)
            if not result["ok"]:
                return {"content": "Token expired."}
            if previous == f"call_read_refresh_{turn}":
                assert [entry["text"] for entry in result["entries"]] == [UPDATE], result
                Model.refreshed.set()
                return contribute(phase, turn, dict(args, receipt=offer["receipt"]), "_fresh")
            if result["more"]:
                cursor = result["nextAfter"]
                return tool("mybuddies_read", dict(args, after=cursor), f"read_{turn}_{cursor}")
            return contribute(phase, turn, args)
        if offer and previous == f"call_say_{turn}":
            result = json.loads(content)
            if not result["ok"] and "newer entries" in result["error"]:
                Model.commit_requests[turn] += 1
                return tool("mybuddies_read", dict(args, receipt=offer["receipt"]), f"read_refresh_{turn}")
            if Model.controls and turn == 1:
                assert not result["ok"] and "token is no longer valid" in result["error"], result
                Model.stale_rejected.set()
    return {"content": "Done."}


class Model(BaseHTTPRequestHandler):
    first_wake = Event()
    allow_reply = Event()
    ordinary_tools = None
    member_tools = None
    hold_speaker = False
    peer_spoke = Event()
    commit_requests = {}
    inline = {}
    refreshed = Event()
    controls = False
    revision_votes = False
    first_commit = None
    stale_rejected = Event()
    replayed = Event()
    release_owner = Event()
    release_worker = Event()

    def log_message(self, *args):
        pass

    def do_POST(self):
        request = json.loads(self.rfile.read(int(self.headers["Content-Length"])))
        message = {"role": "assistant", **reply(request)}
        finish = "tool_calls" if "tool_calls" in message else "stop"
        usage = {"prompt_tokens": 10, "completion_tokens": 5, "total_tokens": 15}
        base = {"id": "chatcmpl-fixture", "created": int(time.time()), "model": "test"}
        if request.get("stream"):
            base["object"] = "chat.completion.chunk"
            packets = [
                {**base, "choices": [{"index": 0, "delta": message, "finish_reason": None}]},
                {**base, "choices": [{"index": 0, "delta": {}, "finish_reason": finish}], "usage": usage},
            ]
            data = ("".join(f"data: {json.dumps(packet)}\n\n" for packet in packets) + "data: [DONE]\n\n").encode()
        else:
            if "tool_calls" in message:
                for call in message["tool_calls"]:
                    call.pop("index")
            data = json.dumps({
                **base, "object": "chat.completion", "usage": usage,
                "choices": [{"index": 0, "message": message, "finish_reason": finish}],
            }).encode()
        self.send_response(200)
        self.send_header("Content-Type", "text/event-stream" if request.get("stream") else "application/json")
        self.send_header("Content-Length", str(len(data)))
        self.end_headers()
        try:
            self.wfile.write(data)
        except (BrokenPipeError, ConnectionResetError):
            pass


def retry(check, seconds):
    deadline = time.monotonic() + seconds
    while time.monotonic() < deadline:
        result = check()
        if result:
            return result
        time.sleep(0.2)
    raise AssertionError(f"Timed out waiting for {check.__name__}")


def stop_server(server):
    """Terminate and reap a server; kill and wait again when it refuses to exit."""
    if server.poll() is not None:
        return
    server.terminate()
    try:
        server.wait(timeout=30)
    except subprocess.TimeoutExpired:
        server.kill()
        server.wait()


def stop_all(servers):
    """Reap every spawned server. A cleanup failure must never mask a test failure."""
    for server in servers:
        try:
            stop_server(server)
        except Exception as error:
            print(f"--- cleanup of pid {getattr(server, 'pid', '?')} failed: {error} ---")


def boot_until_ready(spawn, ready, timeout, report, spawned, sleep=time.sleep):
    """Spawn a server and wait for the plugin; reboot once on a failed check.

    A fresh runner occasionally boots a server that never answers HTTP (the log
    shows the listening banner but connections time out), and a loaded runner
    can be slow to load the plugin; the second boot reliably serves. Every
    spawned process is appended to `spawned` the moment it exists, so the
    caller's teardown reaps all of them — including a replacement whose own
    readiness check failed. The readiness exception propagates unchanged.
    """
    def attempt():
        process = spawn()
        spawned.append(process)
        retry(ready, timeout)
        return process

    try:
        return attempt()
    except AssertionError:
        # Free the port before the replacement boots.
        stop_server(spawned[-1])
        sleep(2)
        try:
            return attempt()
        except BaseException:
            report()
            raise


def exercise(binary, version, scenario, directory, model_port):
    busy_case = scenario == "busy"
    recovery_case = scenario == "recover"
    vote_case = scenario == "votes"
    parked_case = scenario in {"parked", "votes"}
    start_recovery_case = scenario == "start-recover"
    project = directory / "讨论 项目"
    home = directory / "测试 用户"
    local = home / "AppData" / "Local"
    state_base = local if os.name == "nt" else home / "state"
    state = state_base / "opencode" / "mybuddies"
    project.mkdir()
    home.mkdir()
    subprocess.run(["git", "init", "-q"], cwd=project, check=True)
    subprocess.run(["node", str(ROOT / "install.js"), str(project)], check=True)
    if start_recovery_case:
        entry = project / ".opencode/plugins/mybuddies.js"
        module = re.search(r'from "([^"]+)"', entry.read_text(encoding="utf-8"))[1]
        adapter = (entry.parent / module).resolve()
        source = adapter.read_text(encoding="utf-8")
        fault = """
      if (process.env.MYBUDDIES_TEST_CREATION_FAULT === "1" && member.name === "%s") {
        await new Promise((resolve) => setTimeout(resolve, 60_000));
      }
"""
        start = "    async ensureCreated(member, target, room) {\n"
        end = '      `The reserved OpenCode session for ${member.name} does not belong to this room.`);\n'
        assert source.count(start) == 1 and source.count(end) == 1
        source = source.replace(start, start + (fault % "delayed")).replace(end, end + (fault % "reviewer"))
        adapter.write_text(source, encoding="utf-8")
    config = {
        "model": "fixture/test",
        "small_model": "fixture/test",
        "provider": {"fixture": {
            "name": "Test Provider",
            "npm": "@ai-sdk/openai-compatible",
            "options": {"baseURL": f"http://127.0.0.1:{model_port}/v1", "apiKey": "local-fixture"},
            "models": {"test": {"name": "Test", "tool_call": True, "limit": {"context": 32768, "output": 2048}}},
        }},
    }
    if version == 1:
        config["plugin"] = ["./.opencode/plugins/mybuddies.js"]
    (project / "opencode.json").write_text(json.dumps(config), encoding="utf-8")
    password = "local-fixture-password"
    env = {
        **os.environ, "HOME": str(home), "USERPROFILE": str(home),
        "XDG_CONFIG_HOME": str(home / "config"), "XDG_DATA_HOME": str(home / "data"),
        "XDG_CACHE_HOME": str(home / "cache"), "XDG_STATE_HOME": str(home / "state"),
        "LOCALAPPDATA": str(local), "APPDATA": str(home / "AppData" / "Roaming"),
        "OPENCODE_SERVER_PASSWORD": password,
    }
    env.pop("MYBUDDIES_STATE_DIR", None)
    with closing(socket.socket()) as sock:
        sock.bind(("127.0.0.1", 0))
        port = sock.getsockname()[1]
    headers = {
        "x-opencode-directory": quote(str(project), safe="/\\:"), "Content-Type": "application/json",
        "Authorization": "Basic " + base64.b64encode(f"opencode:{password}".encode()).decode(),
    }

    def api(path, data=None):
        body = None if data is None else json.dumps(data).encode()
        request = Request(f"http://127.0.0.1:{port}{path}", headers=headers, data=body)
        with urlopen(request, timeout=8) as response:
            payload = response.read()
            return json.loads(payload) if payload else None

    def plugin_ready():
        try:
            if version == 2:
                return any(item["name"] == "mybuddies-start" for item in api("/api/command")["data"])
            return "mybuddies_start" in api("/experimental/tool/ids")
        except (OSError, HTTPError):
            return False

    def plugin_diagnostics():
        # What the plugin endpoint actually answers while the server boots:
        # distinguishes an empty registry from a directory/path rejection. It
        # must query the same endpoint plugin_ready uses for this version.
        path = "/api/command" if version == 2 else "/experimental/tool/ids"
        try:
            with urlopen(Request(f"http://127.0.0.1:{port}{path}", headers=headers), timeout=8) as response:
                return f"status {response.status} body {response.read()[:400]!r}"
        except HTTPError as error:
            return f"HTTP {error.code} body {error.read()[:400]!r}"
        except OSError as error:
            return f"OS {error}"

    def events_ready():
        for database in state.rglob("bus.sqlite"):
            with closing(sqlite3.connect(database)) as db:
                room = db.execute("SELECT id, phase FROM room").fetchone()
                if not room:
                    continue
                events = db.execute("SELECT kind, author FROM event WHERE room_id=? ORDER BY seq", (room[0],)).fetchall()
                complete = room[1] == "sleeping" if not busy_case else ("ignore_me", "reviewer") in events
                if complete:
                    return events
        return False

    def room_database():
        for database in state.rglob("bus.sqlite"):
            with closing(sqlite3.connect(database)) as db:
                room = db.execute("SELECT id FROM room").fetchone()
                if room:
                    return database, room[0]
        return False

    def room_state():
        selected = room_database()
        if not selected:
            return None
        database, room = selected
        with closing(sqlite3.connect(database)) as db:
            db.row_factory = sqlite3.Row
            return dict(db.execute("SELECT * FROM room WHERE id=?", (room,)).fetchone())

    def member_ids():
        database, room = retry(room_database, 8)
        with closing(sqlite3.connect(database)) as db:
            return dict(db.execute("SELECT name, session_id FROM member WHERE room_id=?", (room,)).fetchall())

    def inspect(*args):
        output = subprocess.check_output(
            ["node", str(ROOT / "inspect.js"), "--project", str(project), *args], env=env, encoding="utf-8",
        )
        return json.loads(output)

    def verify_operator_access():
        database, room = room_database()
        report = inspect("doctor")
        assert report["ok"] and Path(report["database"]).samefile(database), report
        if scenario == "normal":
            snapshot = directory / "总线 备份.sqlite"
            backup = inspect("backup", str(snapshot))
            assert backup["ok"] and Path(backup["file"]).samefile(snapshot), backup
            with closing(sqlite3.connect(snapshot)) as db:
                assert db.execute("SELECT phase FROM room WHERE id=?", (room,)).fetchone() == ("sleeping",)

    def wait_phase(phase, minimum_turn=0, attempts=18):
        def matches():
            room = room_state()
            return room if room and room["phase"] == phase and room["turn"] >= minimum_turn else None
        return retry(matches, attempts)

    def session_running(session):
        status = api(f"/api/session/{session}")["data"]["time"]
        if "busy" in status:
            return status["busy"] > status.get("idle", 0)
        try:
            return session in api("/api/session/active")["data"]
        except HTTPError as error:
            if error.code != 404:
                raise
            return False

    def first_terminal_event(session):
        request = Request(f"http://127.0.0.1:{port}/api/experimental/session/{session}/log?follow=false", headers=headers)
        with urlopen(request, timeout=8) as response:
            for line in response:
                if line.startswith(b"data: "):
                    event = json.loads(line[6:])
                    if event.get("type") == "session.execution.succeeded":
                        return event["created"]

    def handoff_times(owner):
        database, room = room_database()
        with closing(sqlite3.connect(database)) as db:
            speech = dict(db.execute("SELECT turn, time FROM event WHERE room_id=? AND kind='speech'", (room,)).fetchall())
            peer = db.execute("SELECT session_id FROM member WHERE room_id=? AND position=1", (room,)).fetchone()[0]

        def context(session):
            return api(f"/api/session/{session}/context")["data"]

        def wake_time(history, turn):
            return next(
                message["time"]["created"] for message in history
                if (message.get("metadata") or {}).get("mybuddies") == {"room": room, "turn": turn}
            )

        owner_history = context(owner)
        peer_wake = wake_time(context(peer), 2)
        owner_wake = wake_time(owner_history, 3)
        print(f"Handoff (speech commit to next inbox message): {peer_wake - speech[1]} ms, {owner_wake - speech[2]} ms")
        if scenario == "tail":
            first_idle = next((message["time"]["created"] for message in owner_history if message["type"] == "idle"), None)
            if first_idle is None:
                first_idle = first_terminal_event(owner)
            assert first_idle is not None, "OpenCode did not record the first completion"
            assert speech[2] < first_idle <= owner_wake, (speech, first_idle, owner_wake)
            assert owner_wake - speech[2] < 1200, (speech, first_idle, owner_wake)
            print(f"Recent speaker resumed {owner_wake - first_idle} ms after the OpenCode idle event")

    def crash_before_send(process):
        database, room = retry(room_database, 4)
        claim = """
          const [source, path, room] = process.argv.slice(1);
          const { openBus } = await import(source);
          let now;
          const bus = await openBus(path, { clock: () => now });
          try {
            now = bus.room(room).wake_at;
            const result = bus.dispatch(room, 1, "idle", { retryable: true, includeDelta: true });
            if (result?.attempt !== 1 || !result.offer) throw new Error("inline wake was not durably claimed");
            console.log(JSON.stringify(result.offer));
          } finally { bus.close(); }
        """
        offer = subprocess.check_output(
            ["node", "--input-type=module", "-e", claim, "--", (ROOT / "src/store.js").as_uri(), str(database), room],
            encoding="utf-8",
        ).strip()
        process.kill()
        process.wait(timeout=5)
        return database, room, json.loads(offer)

    def replay_after_admission(database, room, owner, offer):
        def acknowledged(attempt):
            with closing(sqlite3.connect(database)) as db:
                return db.execute(
                    "SELECT 1 FROM room WHERE id=? AND turn=1 AND wake_attempts=? AND wake_claimed=1",
                    (room, attempt),
                ).fetchone()

        def recovery_acknowledged():
            return Model.first_wake.is_set() and acknowledged(2)

        retry(recovery_acknowledged, 22)
        with closing(sqlite3.connect(database)) as db, db:
            db.execute("UPDATE room SET wake_claimed=0,wake_lease_until=0 WHERE id=?", (room,))

        def replay_held():
            # The reset makes the sweep reconsider; the session is busy acting
            # on the first wake, so the replay must wait instead of admitting a
            # third time (which would queue a duplicate and swallow the token).
            with closing(sqlite3.connect(database)) as db:
                row = db.execute(
                    "SELECT wake_attempts, wake_claimed FROM room WHERE id=?", (room,)
                ).fetchone()
                return row is not None and row[0] == 2 and row[1] == 0

        retry(replay_held, 12)
        time.sleep(2)
        assert replay_held(), "a busy replay must not admit again"
        context = api(f"/api/session/{owner}/context")["data"]
        wakes = [
            message for message in context
            if (message.get("metadata") or {}).get("mybuddies") == {"room": room, "turn": 1}
        ]
        assert len(wakes) == 1 and wakes[0]["type"] == "synthetic", wakes
        assert re.search(rf"Receipt: {re.escape(offer['receipt'])}", wakes[0]["text"]), wakes
        Model.allow_reply.set()

    log_path = directory / "opencode.log"
    spawned = []
    with log_path.open("w", encoding="utf-8") as log:
        def boot(hold_creation=False):
            settings = {**env, "MYBUDDIES_TEST_CREATION_FAULT": "1" if hold_creation else "0"}
            process = subprocess.Popen(
                [str(binary), "serve", "--hostname", "127.0.0.1", "--port", str(port)],
                cwd=project, env=settings, stdout=log, stderr=log,
            )
            # Owned from the moment it exists, so no path can leak a server.
            spawned.append(process)
            return process

        def report_boot_failure():
            if log_path.exists():
                print("--- opencode.log tail (plugin_ready timed out) ---")
                print(log_path.read_text(encoding="utf-8", errors="replace")[-6000:])
            print(f"--- plugin endpoint: {plugin_diagnostics()} ---")
            print(f"--- project: {project} ---")
            print(f"--- TEMP={os.environ.get('TEMP')!r} TMP={os.environ.get('TMP')!r} ---")

        try:
            process = boot_until_ready(
                lambda: boot(start_recovery_case), plugin_ready,
                140 if version == 1 else 60, report_boot_failure, spawned)
            if version == 1:
                owner = api("/session", {"title": "Opener"})["id"]
                api(f"/session/{owner}/prompt_async", {
                    "model": {"providerID": "fixture", "modelID": "test"},
                    "parts": [{"type": "text", "text": "Start MyBuddies end-to-end smoke"}],
                })
            else:
                location = {"directory": str(project)}
                owner = api("/api/session", {"location": location, "title": "Opener"})["data"]["id"]
                ordinary = api("/api/session", {"location": location, "title": "Ordinary session"})["data"]["id"]
                api(f"/api/session/{ordinary}/prompt", {"text": PLAIN})

                def ordinary_model_request():
                    return Model.ordinary_tools

                assert set(retry(ordinary_model_request, 15)) == {"mybuddies_start", "mybuddies_sessions"}
                if start_recovery_case:
                    command = {"name": "mybuddies-start", "text": f"reviewer,delayed | {TOPIC}"}
                    endpoint = f"/api/session/{owner}/command"
                    command_errors = []

                    def request_start():
                        try:
                            api(endpoint, command)
                        except OSError as error:
                            command_errors.append(error)

                    request = Thread(target=request_start, daemon=True)
                    request.start()
                    first = wait_phase("starting")
                    assert first["turn"] == 0 and first["deadline"] == 0, first
                    reserved = member_ids()

                    def first_peer_exists():
                        try:
                            record = api(f"/api/session/{reserved['reviewer']}")["data"]
                            return record.get("metadata", {}).get("mybuddiesRoom") == first["id"]
                        except HTTPError as error:
                            if error.code != 404:
                                raise
                            return False

                    retry(first_peer_exists, 8)
                    try:
                        api(f"/api/session/{reserved['delayed']}")
                    except HTTPError as error:
                        assert error.code == 404, error
                    else:
                        raise AssertionError("The delayed peer was created before the crash")
                    assert room_state()["phase"] == "starting"
                    process.kill()
                    process.wait(timeout=5)
                    request.join(timeout=5)
                    assert command_errors and not request.is_alive()
                    process = boot()
                    retry(plugin_ready, 15)
                    assert room_state()["id"] == first["id"]
                    activated = wait_phase("discussion", 1)
                    assert activated["id"] == first["id"] and member_ids() == reserved, activated
                    api(endpoint, command)
                    assert room_state()["id"] == first["id"] and member_ids() == reserved
                    listing = api("/api/session?limit=30")["data"]
                    managed = [entry["id"] for entry in listing if (entry.get("metadata") or {}).get("mybuddiesRoom") == first["id"]]
                    assert sorted(managed) == sorted([reserved["delayed"], reserved["reviewer"]]), managed
                    verify_operator_access()
                    print("PASS OpenCode V2 actual kill after first peer creation recovers the same reserved room and both session IDs")
                    return
                if busy_case or parked_case:
                    worker = api("/api/session", {"location": location, "title": "Working peer"})["data"]["id"]
                    work = "Block the worker for the parked test." if parked_case else "Stay busy for the MyBuddies test."
                    api(f"/api/session/{worker}/prompt", {"text": work})

                    retry(lambda: session_running(worker), 15)
                    check = "parked" if parked_case else "busy"
                    api(f"/api/session/{owner}/prompt", {"text": f"Start MyBuddies {check} check for {worker}"})
                    if parked_case:
                        first = wait_phase("waiting", 0, 400)
                        assert first["turns_left"] > 1000, first
                        time.sleep(0.5)
                        assert room_state()["turn"] == first["turn"]
                        Model.release_worker.set()
                else:
                    topic = TOPIC if scenario != "long" else "中" * 2000
                    api(f"/api/session/{owner}/command", {"name": "mybuddies-start", "text": f"reviewer | {topic}"})
                    if recovery_case:
                        database, room, offer = crash_before_send(process)
                        process = boot()
                        retry(plugin_ready, 15)
                        replay_after_admission(database, room, owner, offer)
                    if scenario == "refresh":
                        retry(Model.first_wake.is_set, 15)
                        # Append a topic directly: the opening session holds the token here,
                        # so a spoken update would hand it off instead of advancing the revision.
                        database, room = retry(room_database, 4)
                        with closing(sqlite3.connect(database)) as db, db:
                            turn = db.execute("SELECT turn FROM room WHERE id=?", (room,)).fetchone()[0]
                            seq = db.execute("SELECT COALESCE(MAX(seq),0)+1 FROM event WHERE room_id=?", (room,)).fetchone()[0]
                            db.execute(
                                "INSERT INTO event (room_id, seq, turn, kind, author, text, time) VALUES (?,?,?,?,?,?,?)",
                                (room, seq, turn, "topic", "main", UPDATE, int(time.time() * 1000)))
                            db.execute("UPDATE room SET high_water=? WHERE id=?", (seq, room))
                        Model.allow_reply.set()
                    if scenario == "controls":
                        retry(Model.first_wake.is_set, 15)
                        api(f"/api/session/{owner}/command", {"name": "mybuddies-control", "text": "pause"})
                        paused = wait_phase("paused")
                        assert paused["turn"] > 1 and paused["turns_left"] > 1000, paused
                        Model.allow_reply.set()
                        retry(Model.stale_rejected.is_set, 10)
                        retry(lambda: not session_running(owner), 10)
                        assert room_state()["phase"] == "paused"
                        api(f"/api/session/{owner}/command", {"name": "mybuddies-control", "text": "resume"})
            events = retry(events_ready, 300 if busy_case or parked_case else 40)
            verify_operator_access()
            if busy_case:
                assert events[:3] == [("topic", "main"), ("speech", "main"), ("busy", "busy-peer")], events
                assert session_running(worker)
                context = api(f"/api/session/{worker}/context")["data"]
                assert not any((message.get("metadata") or {}).get("mybuddies") for message in context), context
            else:
                expected = ["topic", "speech", "speech", "ignore_me", "converged", "sleep"]
                if scenario == "refresh":
                    expected.insert(1, "topic")
                if parked_case:
                    expected = ["topic", "speech", "busy", "already_ignored", "waiting", "resumed", "ignore_me",
                                "converged", "sleep"]
                if vote_case:
                    expected = ["topic", "speech", "busy", "ignore_me", "already_ignored", "waiting", "resumed", "ignore_me",
                                "converged", "sleep"]
                if scenario == "controls":
                    expected = ["topic", "paused", "resumed", "ignore_me", "ignore_me", "converged", "sleep"]
                assert [kind for kind, _ in events] == expected, events
                if vote_case:
                    counts = {}
                    for name, session in member_ids().items():
                        history = api(f"/api/session/{session}/context")["data"]
                        # Count wake and steer notices, excluding the
                        # bodyless notices that need no reply (convergence,
                        # undermanned and stall notices).
                        counts[name] = sum(
                            1 for message in history
                            if ((message.get("metadata") or {}).get("mybuddies") or {}).get("notice")
                            not in {"asleep", "waiting"}
                            and bool((message.get("metadata") or {}).get("mybuddies")))
                    print(f"Native wake notifications by participant: {counts}")
                    assert counts == {"main": 1, "reviewer": 2, "skeptic": 1}, counts
                    assert room_state()["reason"] == "all_ignored"
                if not parked_case and scenario != "controls":
                    assert [author for kind, author in events if kind == "speech"] == ["main", "reviewer"], events
                if version == 2 and not parked_case and scenario != "controls":
                    assert len(Model.member_tools) == 11
                    ordinary_size, member_size = [
                        len(json.dumps(list(group.values()), separators=(",", ":")).encode())
                        for group in (Model.ordinary_tools, Model.member_tools)
                    ]
                    print(f"MyBuddies tool definitions: ordinary 2 ({ordinary_size} bytes), participant 11 ({member_size} bytes)")
                    handoff_times(owner)
                    print(f"Provider requests through each successful commit: {sorted(Model.commit_requests.items())}")
                    if scenario in {"normal", "tail", "recover"}:
                        assert Model.commit_requests == {1: 1, 2: 1, 3: 1}, Model.commit_requests
                    if scenario == "long":
                        assert Model.inline[1] is False and Model.commit_requests[1] >= 2, Model.commit_requests
                    if scenario == "refresh":
                        assert Model.refreshed.is_set() and Model.commit_requests[1] == 3, Model.commit_requests
            label = {
                "normal": "discussion to sleep",
                "busy": "busy skip and next participant makes progress",
                "recover": "restart recovery and duplicate admission",
                "tail": "recent speaker waits for the OpenCode idle event",
                "long": "large deltas keep paginated reads",
                "refresh": "a pending short delta refreshes after a concurrent topic update",
                "parked": "all-busy rooms park and resume on real session completion events",
                "votes": "revision-scoped votes suppress repeat wakes after busy waits",
                "controls": "pause fences a stale wake, resume completes once, and replay returns the committed sequence",
            }[scenario]
            print(f"PASS OpenCode V{version} {label}")
        except Exception:
            print(log_path.read_text(encoding="utf-8", errors="replace")[-2500:])
            raise
        finally:
            Model.allow_reply.set()
            Model.release_worker.set()
            Model.release_owner.set()
            stop_all(spawned)


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("binary", type=Path)
    parser.add_argument("--version", type=int, choices=(1, 2), default=2)
    scenario = parser.add_mutually_exclusive_group()
    scenario.add_argument("--busy", dest="scenario", action="store_const", const="busy")
    scenario.add_argument("--recover", dest="scenario", action="store_const", const="recover")
    scenario.add_argument("--tail", dest="scenario", action="store_const", const="tail")
    scenario.add_argument("--long", dest="scenario", action="store_const", const="long")
    scenario.add_argument("--refresh", dest="scenario", action="store_const", const="refresh")
    scenario.add_argument("--parked", dest="scenario", action="store_const", const="parked")
    scenario.add_argument("--votes", dest="scenario", action="store_const", const="votes")
    scenario.add_argument("--controls", dest="scenario", action="store_const", const="controls")
    scenario.add_argument("--start-recover", dest="scenario", action="store_const", const="start-recover")
    parser.set_defaults(scenario="normal")
    args = parser.parse_args()
    if args.scenario != "normal" and args.version != 2:
        parser.error("This scenario uses the OpenCode V2 session API")
    if args.scenario not in {"recover", "refresh", "controls"}:
        Model.allow_reply.set()
    if args.scenario == "tail":
        Model.hold_speaker = True
    Model.controls = args.scenario == "controls"
    Model.revision_votes = args.scenario == "votes"
    with TemporaryDirectory(prefix="mybuddies-smoke-") as directory, ThreadingHTTPServer(("127.0.0.1", 0), Model) as model:
        Thread(target=model.serve_forever, daemon=True).start()
        try:
            exercise(args.binary.resolve(), args.version, args.scenario, Path(directory), model.server_port)
        finally:
            model.shutdown()
