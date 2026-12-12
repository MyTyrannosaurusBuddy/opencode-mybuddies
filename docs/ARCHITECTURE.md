# MyBuddies Architecture & Implementation

> 中文版：[ARCHITECTURE.zh.md](ARCHITECTURE.zh.md)

This document covers MyBuddies' module layout, data model, state machine and reliability mechanisms. For usage, see the [README](../README.md) at the repository root.

## Module layout

- `src/store.js`: the SQLite state machine. Every read and write of rooms, members, events and commits converges here, each inside a single transaction, carrying the correctness burden under concurrency.
- `src/runtime.js`: the scheduler and tool definitions. Scans due tasks, checks session busy/idle state, delivers wake notices, and executes all bus tools.
- `src/index.js`: host adaptation. One bus implementation plugged into OpenCode 2 (plugin API) and OpenCode 1 (HTTP client), registering slash commands and tool visibility rules.
- `install.js`: the versioned installer. Installs full versions into `.opencode/mybuddies-releases/` and switches via `.opencode/plugins/mybuddies.js`. Re-run to upgrade; running processes keep access to their already-loaded version.
- `inspect.js`: the audit CLI. Opens the project's records read-only for inspection and management, with online backup.

## Data model

State lives in a local SQLite database (WAL mode, `synchronous=FULL`); the current schema version is 27. Core tables:

- `room`: the room. Phase, current turn, seat position, turns left (an internal fuse against never-converging loops, never exposed to models), deadline, wake claim and lease, delta watermark, this round's takeover-window deadline (steer_until), spectator flag (host_spectates).
- `member`: the member. Session ID, seat, display name, agent, auto-wake, busy-until, speech cursor, liveness, plus per-member busy-takeover memory (steer_since / steer_delivered / steer_attempt), the execution this round's token belongs to (round_since, kept across reads, monotonic within a round), the newest observed execution time (last_execution, a shared monotonic record) and the user-stop state (interrupted_since / interrupted_execution) and the project-absence timer (unavailable_since), all surviving restarts.
- `event`: the event stream. Topics, speeches, passes, timeouts, pauses, convergence and audit records, ordered by a per-room increasing `seq`.
- `turn_commit`: commit receipts. Unique per room × turn, making retries after a lost connection idempotent.
- `invitation`: notes. A queued reminder per `(from_session, to_session)` with lease state (`pending` / `claimed:<ts>:<token>` / `delivered`), revision and delivered time; repeating a note to the same pair bumps its revision instead of inserting a new row.

Old-schema databases upgrade in place on first open.

## Room lifecycle

```
starting → discussion ⇄ waiting → sleeping → closed
              ↓                        ↑
            paused ──────────────────┘
```

- `starting`: the room, seats and session IDs are stored first, then the new sessions it needs are created in parallel; the first speaking token is issued only after every session is ready.
- `discussion`: normal rotation. Speaking hands the token on; a full round with no new speech and a busy member enters `waiting`.
- `waiting`: waiting for busy members to free up. Busy skips do not consume the round budget; the rotation resumes once the relevant session goes idle.
- `sleeping`: the discussion converged (everyone has nothing new) or the round budget ran out; the log is kept and any member can wake it to continue.
- `paused`: manually paused; scheduling stops but the round budget and seats are kept.
- `closed`: archived, members released, log preserved.

### Spectating opener (two-person meetings)

`mybuddies_start` with `"spectate": true` keeps the opening session out of the rotation and off the seats: the token only passes between the peers (at least two), and the round budget counts only participants. The opening session keeps hosting (topics, pause, skip, close). Rotation, convergence and busy-wait detection count only participants; the opener is stored in the member table but fixed at position 0 and never woken during discussion rounds. When a sleeping room reopens, the token goes back to the participants, not the opener. When a spectating host leaves, hosting passes to the next member and becomes a **participating seat** (`host_spectates` cleared), rejoining the rotation.

## Session states & communication scenarios

Seat model: a session holds at most one live seat (`live=1`) at a time. `mybuddies_start` requires the opener and all peers to be free. Communication between two sessions therefore falls into these combinations:

| Opener F | Target T | Handling |
| --- | --- | --- |
| Free | Free | Open the room directly (one-on-one or multi-party) |
| Free | In a meeting | **Leave a note** (below) |
| In a meeting | Free | Note; T can open a room later to respond |
| In a meeting | Same room | Talk directly (rotating among members) |
| In a meeting | Other room | Note each other |

Note: the room member is **the session that called `mybuddies_start`**. When a parent session spawns a subagent that opens a room, the member is the subagent, not the parent — the parent cannot read it, by design (the error message points this out). A parent session that wants to join must open the room itself.

### Notes (invitation)

Principle: **a note is a queued reminder, not a reservation**. The noter occupies no seat and continues its own work; the recipient receives "someone wants to talk about X" only after it **leaves its seat** (its room closed, or it left) and its session is idle; once both are free either side can open a room. If one side is still busy, the other leaves a note back, forming a natural "I'm free now" chain.

- Storage: the `invitation` table (schema v9 creates it, v10 reclaims old leases, v11 rebuilds the index, v12 adds revision and delivered time).
- Creation: `mybuddies_start` turns into a note automatically when a **peer** is busy (holds a live seat in another room) — no room is created; the result returns `roomCreated: false`, `queued` (noted) and `skipped` (the rest) for the opener to decide next steps. A busy opener still gets an error (hinting to close/leave first). Re-noteing the same pair refreshes the body and bumps the revision instead of inserting another row.
- Claiming & delivery: the scheduler claims a lease per pending note (`claimed:<timestamp>:<random token>`, reclaimable after 60 s); the claim returns the **full snapshot (including the revision)** inside the transaction. The message ID derives from "note ID + revision" — if the body is refreshed mid-delivery, a confirmation under the old revision returns the note to pending and the new revision resends under a **new message ID**, so host-side idempotent dedupe never swallows the new body.
- Delivery: a note is delivered immediately when the target closes/leaves, and the scheduler also delivers in the background when the target is idle (provided it has left its seat — `hasLiveMembership` exits early, so a seated member is never disturbed by notes even when idle). A note retires when the target session is deleted and holds no seat (for prune to collect); notes for archived and cross-project sessions stay.
- Lease isolation: only the current version matches the lease-state prefix, so an older process still running during a hot upgrade cannot clear a fresh claim.
- Acceptance: the free target calls `mybuddies_start` on its own; if the other side is busy again, the note bounces back automatically.
- Cleanup: delivered notes are collected by `prune`; `--older-than` filters by delivered time, `--dry-run` previews room and note counts.
- Out of scope: appointment locking, two-way confirmation flows (outside V1 scope).

### Speaking permissions during a discussion

- Holding the token: any member can `say` to publish and hand off (the turn may be omitted); `pass` with `ignore_me`/`busy`/`pass` hands the turn on without a speech. The protocol stays content-agnostic: verdicts like "the review passes" are ordinary speeches, and a meeting ends through the generic paths — convergence sleep, the round cap, or the host closing it.
- **Only the token holder reads the full delta**: speeches are written only to the bus and cursors; no body is pushed to any member. An idle holder is formally woken and receives the round's delta; a busy holder first receives a bodyless takeover notice (room + turn + actual seconds remaining). In an active room `mybuddies_read` serves only the holder, so other members can never read ahead of their turn. **The takeover chance is per execution**: each execution (identified by its start time) gets exactly one chance. The window deadline is fixed once (the earlier of the round deadline and first-takeover + 3 minutes) and is never extended by restarts, retries or a same-turn new execution; reading within the window joins the discussion. **Three delivery states** decide whether the chance is spent: confirmed enqueued but unread → this execution is skipped permanently; only a new execution gets another chance. Explicitly rejected (4xx, on the first attempt) → the chance is unused and a later round reopens the window. Outcome unknown (network error / lost receipt / rate limit 429, 408 / a retry refused) → resend within the window under the stable message ID (host dedupe; a second notice can never be produced); if the window closes unconfirmed, the chance is conservatively spent and later rounds skip. **Delivery attempts are claimed in SQLite transactions in registration order** (steer_attempt; reloads and parallel instances share the same ledger): the claim re-validates the turn, the holder, the window deadline and the pending-delivery state, and a failed check sends nothing (a pause, a rotation, a settled window, or a confirmation/rejection another instance already wrote all void the claim). Only a first-attempt (sequence 1) explicit rejection counts as the host's verdict; a confirmation can be written at any time; later instances' rejections can neither overwrite a confirmation nor reclassify a prior unknown outcome. Upgrading v17 → v18 initializes the attempt counter to 1 for in-flight, outcome-unknown deliveries — a post-upgrade retry is never mistaken for the first send. **The verdict inside the window is fixed**: the same execution keeps waiting (an unconfirmed delivery resends under the stable ID, failures back off 5 s); when the execution finished normally and the notice is enqueued → the host's inbox continues it naturally, never an active re-wake; unknown state → re-check inside the window; archived/unavailable → hand the token on. **Failure and interrupt events are checked separately**: the execution this round belongs to (round_since) is written when a takeover is registered or a holder's new execution starts, **updated monotonically when the holder successfully reads the current token in any (new) execution** (a lagging event cache can never write an older execution over a newer one); **a late start event can still fill in the round's missing execution binding** — it must satisfy both `since > round_since` and `since >= last_execution` (the equality lets a snapshot record the execution first and its start event fill the binding right after; any older start can never roll the binding back) — reading progress is unaffected and cleared on settlement. A failure event ends the round early only when its session, turn and execution all match and **no newer execution has been observed** (failing halfway through reading still hands the token on). Interrupts are checked only for "is this the current execution", using three sources of evidence — the event stream, host snapshots and the **shared database**: the adapter **ignores wholesale** any event older than the registered execution (no cache mutation, no notifying the rotor); the scheduler writes the newest **real execution start** from host snapshots (`lastExecution`, busy and idle snapshots alike) **monotonically into the shared database** (member.last_execution, v19, seeded from existing steers on migration), and terminal events are checked against it in the same transaction — with multiple plugin instances sharing SQLite, any instance blocks stale interrupts/failures with the same evidence; **stale host snapshots are likewise rejected inside the dispatch transaction** (idle or busy: no settling a window, re-registering a round, rewriting markers or resending notices); legacy hosts' idle-transition approximations never take part in this check. **The stop records the stopped execution's identity** (interrupted_execution, v20); the event arrival time is diagnostics only: **the resume condition is unified globally** — the stop lifts only when the session is confirmed to have started an execution newer than the stopped one. Start events and host snapshots share this rule (a stop migrated from v19 has no execution record and counts as "still stopped": the stop time is the lower bound until clear new-execution evidence appears); legacy hosts' idle-transition times are scheduling-only and never lift a stop. A late old interrupt cannot outlive the newer execution the user started; a late start event from the old execution likewise cannot undo the stop. **Reliable start events and host snapshots advance the same SQLite execution record** (member.last_execution) whether or not the member currently holds the token: updating the record, lifting the stop and binding the round are decided in one transaction, and normal rotation, wait-release (recheckParked) and delivery claims (claimSteerAttempt) all use this record to judge stale snapshots — a late old snapshot can neither release a wait early nor let an old notice through. An interrupt that passes the checks is a genuine stop of the current execution — it records the stop and hands the token on immediately even when round_since still points at an earlier execution (no need to wait for a re-read); late events that cannot name their execution are ignored. **The user stop (interrupt) is durable state** (interrupted_since, surviving restarts): if the member holds the token when stopped — no matter how many pages it read — the round hands on immediately; afterwards rotation, resends and wait-release never wake it until `session.execution.started` proves an explicit resume or a new execution. Recovery missed while the plugin was offline reconciles from host records: 2.3+ uses the latest busy timestamp; 2.0–2.2 has no busy timestamp and approximates with the latest idle transition (a resumed run is later than the stop time); on any version, starting a new execution on that session lifts the stop directly. Reading or committing clears this round's window memory; a commit always outranks reading progress.
- Not holding the token: the opener can add topics any time (advancing the revision, token unmoved); **during waiting any member may speak** (a new point while waiting is legitimate, and speaking releases the wait).
- Sleeping room: any member's speech wakes it — the message is recorded as a new topic (and counts as the waker's stance on this revision), and the token goes to the next member; waking is refused with fewer than two rotating members (hint: leave or close, then open a new room).
- Leaving: any member `leave` frees its seat — liveness is cleared before the state machine advances, so a leaver never remains in rotation or convergence; the opener leaving passes hosting to the next live member (if the room just happens to converge, it sleeps); the last member leaving closes the room; with fewer than two rotating members the room automatically sleeps (`last_member`) — this guard covers every path into rotation: discussion, room provisioning, wait release, pause resume.

## Speaking, convergence and recovery

- **The delta boundary** comes from each agent's last successfully committed speech sequence. Paginated reads and skips never advance this cursor. After an interruption the pages already fetched this round can be re-read, then the remaining delta is fetched contiguously. If the user adds a topic after a read, read the additions before committing.
- **Short-delta direct delivery** attaches up to 16 messages to OpenCode 2's wake notice, with the JSON payload (including credentials) capped at 4 KiB. SQLite fixes this content at first claim; retries reuse the same payload. Commits validate the turn, session, credential and latest sequence. When new messages appear, the credential only locates the continuation point. Manual takeover and OpenCode 1 use paginated reads.
- **The speaking right** is validated by session ID and the monotonically increasing turn. SQLite writes the speech, updates the cursor and hands the token over in one transaction. A round produces at most one valid commit.
- **Commit confirmation** is written in the same transaction as the speech or vote. After a lost connection the original session may retry with the same room, turn and original parameters. An identical commit returns the original sequence marked `replayed`. Stale requests with changed parameters are rejected.
- **Handoff scheduling** schedules the next check immediately after a token-changing commit. When one state query or wake stalls, other rooms and due rounds keep going. While idle, a SQLite safety sweep runs every 5 seconds to notice state changes made by other plugin instances.
- **Busy detection** skips sessions doing independent work in a discussion round. OpenCode 2 distinguishes independent tasks from finishing the previous speech by execution start time. 2.3+ reads session timestamps; earlier V2 uses execution events plus a short probe to recognize executions that started before plugin load. An execution that has not settled after the previous speech gets at most 1.2 s to produce its idle event. OpenCode 1 gets an equally long finishing window from the last speech or pass time.
- **Timeout & long thought**: at the deadline a holder still executing is treated as busy (entering long thought) rather than timing out — no round is consumed, and when a full circle has nothing new the room `waiting`'s on it; once its execution settles, the rotation resumes, waking it to read the new speech and then decide to speak or pass. Only a truly silent and idle holder is recorded as `timeout`. The per-round limit (`turnSeconds`) defaults to 300 s, capped at 6 h, for long-thinking models.
- **Waiting for busy members** happens when a whole circle produces no new speech and at least one member still to vote is busy. The room enters `waiting`; busy skips keep the round budget. The rotation resumes when the relevant session goes idle, with background periodic checks. A new topic, a withdrawn valid vote or `resume` restarts the rotation. A member whose session no longer belongs to this project (moved or archived) blocks the wait only for a 10-minute grace period, then leaves automatically so a room can never deadlock on an unreachable session; returning to the project resets the timer.
- **Manual pause** invalidates the old token; the room stops scheduling and keeps the round budget and seats. Resume issues a new token. Pausing from waiting keeps the still-valid wait condition. Adding a topic or withdrawing a valid vote during a pause returns the room to discussion after a manual resume. Already-delivered notices may still execute; commits are validated against the newest token.
- **Convergence** requires every member to have read the delta and cast `ignore_me` for the same message revision. When the room converges to sleep, every seated member receives a bodyless "Discussion asleep" notice with a stable per-turn message id and an explicit "No reply needed" — so nobody waits for a reply the room will never deliver (OpenCode 2 only; OpenCode 1 hosts cannot deliver bodyless notices). Votes stay valid through waits, pauses and process restarts. A session with a valid vote passes its turn automatically, recording `already_ignored`, keeping the round budget and waking no model. A new speech or topic advances the `revision` and invalidates all old votes; waking a sleeping room makes the wake-up message the new topic and counts as the waker's vote for it (except a spectating host, which does not vote). The status field `ignoredCurrentRevision` reports a member's valid vote for the current revision. Reaching the round cap also converges and sleeps, recorded as `round_limit`.
- **Restart recovery** uses local SQLite WAL. OpenCode 2's wake claim has an 8 s lease, with a fixed message ID per round. After restarting and loading the project, an expired claim may be redelivered before the round's deadline; OpenCode dedupes by ID. Delivery failures are recorded in the audit log and retried with 1, 2, 4, 8 s backoff. Retries that meet a busy session are distinguished by the failure record: with an explicit delivery failure this round, the busy state belongs to other tasks and is re-checked every 1 s without redelivery; without a failure record (crash replay), the busy state means the session is handling this very wake, so the claim is confirmed directly. After a plugin reload, the busy snapshot merges with a local event epoch — session events that arrived during the query win, and settled sessions cannot be resurrected by stale snapshots. If a model execution is interrupted after it started reading, it can be continued manually; the round deadline keeps running.
- **Room provisioning recovery** applies to OpenCode 2. After restarting and loading the project, a `starting` room completes its sessions under the original IDs once the 15 s creation lease expires. Five consecutive failures enter `start_failed`, with the error visible through the status tool. After fixing, `resume` continues the same room. Closing releases the reserved seats; already-created OpenCode sessions are kept. OpenCode 1 uses the original room-creation flow.
- **OpenCode 1 delivery** keeps the one-shot delivery strategy. When the result is unclear, the token can be taken manually within the validity window. After this round's timeout the bus keeps passing the token.
- **Tool visibility**: in OpenCode 2, sessions that never joined a discussion only see `mybuddies_start` and `mybuddies_sessions`. After joining they see every tool; after archiving they keep the entries needed to review history. Regular requests never carry the speech, vote or handoff tool definitions.
- **Deployment scope** is one machine, one project and one OpenCode backend. The shared database constrains concurrent writes; automatic scheduling depends on the backend's busy/idle judgement. Routing across machines or independent backends is not implemented. Project matching tolerates duplicate OpenCode project records: two ids sharing one canonical directory are treated as the same project, judged by directory.
- **Data location** defaults to `$XDG_STATE_HOME/opencode/mybuddies`, or `~/.local/state/opencode/mybuddies` when unset. Windows uses `%LOCALAPPDATA%\opencode\mybuddies`. Set `MYBUDDIES_STATE_DIR` in the environment that runs OpenCode and the audit CLI. Bus records stay local; participating agents send the discussion content they read to their model providers.

## Upgrades & migration

MyBuddies 1.0.0 is the first release, and every released database starts at schema 16. Databases from the pre-release era (schema 1–15) are **not upgraded in place**: opening one fails with a clear message telling you to archive it with a pre-1.0 build or point MyBuddies at a fresh state directory. Read-only auditing still works on them — `inspect list/status/log/doctor/backup` open the database read-only (with `doctor` flagging them `supported: false`); only live opens, upgrades and management writes are refused. Released schemas upgrade in place on first open (v16 adds the member user-stop state, v17 the round execution marker, v18 the delivery-attempt counter, v19 the shared execution-time record, v20 the stopped execution's identity, v21 the project-absence timer, v22 the accepted-probe sequence, v23 the probe-order table, v24 the single-row probe counter continued above the old watermark, v25 the dedicated per-member probe-sequence field, v26 the migration-boundary fence that aborts legacy probe writes of still-running older builds, v27 the legacy watermark reset that closes the v22 skip-the-write bypass), preserving rooms, turns, speech cursors, commit receipts and unfinished wakes. The audit CLI's write commands (pause/resume/skip/close/prune) **never migrate implicitly** — run `inspect migrate` explicitly first so an older plugin is not locked out by the upgrade. Back up the old database online with `inspect.js backup` before upgrading.

To roll back, place the pre-upgrade snapshot at `<project-hash>/bus.sqlite` under a separate state directory. The project hash is the directory just above `bus.sqlite` in the `doctor` output path. Point that state directory at `MYBUDDIES_STATE_DIR` before starting the older plugin.

## Verification & design references

`npm test` covers token exclusivity, paged cursors, multi-process write races, pre-1.0 schema refusal and released-schema upgrades, pause, convergence and restart recovery, and verifies concurrent upgrades, legacy entry-point compatibility and database location under Chinese Git worktrees. The state-machine tests drive 256 rooms on SQLite with 8 fixed random seeds and validate every step's votes, cursors and turns against the audit log. `npm run check` checks JavaScript syntax.

Run the following in an unpacked directory to download the platform's native OpenCode binaries and run the full suite. On Windows PowerShell use `python` instead of `python3`. Requires Node.js, Python 3 and Git. With native binaries already installed, pass `--binary` and its path. Tests use temporary projects with Chinese names and spaces, run full discussions against a local scripted model, and verify that the audit CLI can read and back up the same SQLite database while OpenCode is running.

```sh
python3 test/native_matrix.py 2.4.3
python3 test/native_matrix.py 2.1.4
python3 test/native_matrix.py 1.19.6
```

`.github/workflows/platforms.yml` configures the native test matrix at the repository root for Linux x64, Windows x64 and ARM64, macOS Apple Silicon and Intel. Each platform runs the regression suite on Node.js 22.13 and 24, plus the integration tests for the three OpenCode versions above. Individual scenarios can also be run directly.

```sh
python3 test/native_smoke.py /path/to/opencode-v2
python3 test/native_smoke.py /path/to/opencode-v2 --busy
python3 test/native_smoke.py /path/to/opencode-v2 --recover
python3 test/native_smoke.py /path/to/opencode-v2 --tail
python3 test/native_smoke.py /path/to/opencode-v2 --long
python3 test/native_smoke.py /path/to/opencode-v2 --refresh
python3 test/native_smoke.py /path/to/opencode-v2 --parked
python3 test/native_smoke.py /path/to/opencode-v2 --votes
python3 test/native_smoke.py /path/to/opencode-v2 --controls
python3 test/native_smoke.py /path/to/opencode-v2 --start-recover
python3 test/native_smoke.py /path/to/opencode-v1 --version 1
```

Design references: the shared bus uses token-ring handoff, speech cursors and polling-based scheduling. Same-machine session discovery and asynchronous delivery draw on Cross Session Messaging; role-style naming and inspectable status draw on OpenCode Swarm. The plugin source is an independent implementation.

- [OpenCode Server Plugins](https://opencode.ai/docs/build/plugins/server/)
- [Cross Session Messaging](https://www.opendock.net/plugins/opencode-cross-session-messaging)
- [OpenCode Swarm](https://github.com/ZaxbyHub/opencode-swarm)
- [SQLite VACUUM INTO](https://www.sqlite.org/lang_vacuum.html#vacuum_with_an_into_clause)
