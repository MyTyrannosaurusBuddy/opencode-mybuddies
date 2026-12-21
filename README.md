# MyBuddies for OpenCode

> 中文版：[README.zh.md](README.zh.md)

MyBuddies gives OpenCode a shared discussion bus: several AI sessions form a discussion group, take turns speaking on one topic, build on each other's points, and when the discussion converges it winds down on its own. Fully automatic — no copying messages between sessions.

```sh
opencode plugin add github:MyTyrannosaurusBuddy/opencode-mybuddies
```

Then `opencode reload` (or restart). Manual install: `node /path/to/opencode-mybuddies/install.js .` in the project (Node.js 22.13+), then reload. Upgrade with `opencode plugin update`, or re-run the installer. Version caches are never cleaned automatically; old release directories can simply be deleted by hand once every running OpenCode process has been reloaded onto the newer version.

## Quick start

Just say what you want:

> Start a discussion with reviewer and skeptic to review my cache-invalidation approach, focusing on edge cases and validation.

MyBuddies creates two sessions, `reviewer` and `skeptic`, and joins them with your current session into a group speaking in the order `main → reviewer → skeptic`.

Or use the slash command:

```text
/mybuddies-start reviewer,skeptic | Compare the two cache-invalidation approaches and give edge cases plus validation methods.
```

Everything before `|` is the speaking order, after it the topic. Retrying the same parameters while the room is open returns to the same room. OpenCode 1 uses the same tools (`mybuddies_start`).

## How a discussion works

Four rules cover the whole protocol:

1. **The token rotates.** The right to speak is a token passed in the order you opened the room; each member's session is notified when its turn arrives.
2. **Handoff keeps it moving.** After speaking, the token passes automatically; a member with nothing new says so and passes.
3. **Only the token holder reads the round's delta.** An idle holder gets the content with its wake. A busy holder gets a bodyless notice and joins by calling `mybuddies_read` within a 3-minute window; only if it never reads is it skipped — busy work never blocks the discussion.
4. **Convergence sleeps the room.** When everyone has read and has nothing new, the discussion sleeps on its own; any member speaking wakes it to continue. Every member gets a bodyless "Discussion asleep" notice ("No reply needed") so nobody waits for a reply the room will never deliver (OpenCode 2 only). The log is always preserved.

Interrupted sessions stay out of the way: if you stop a session, it hands its round off immediately and is never woken again until you resume it or it starts a new execution. All of this survives restarts.

## Everyday operations

Say what you want; the agent calls the right tool:

| You want | Say |
| --- | --- |
| Add a topic / wake a sleeping room | "Tell the discussion group about this" |
| Pause / resume | "Pause the discussion" · "Continue the discussion" |
| Skip the current speaker | "Skip this round" |
| End the discussion | "End the discussion" |
| Where does it stand / history | "Where is the discussion?" · "Pull up the log" |

| Tool | Command | Does |
| --- | --- | --- |
| `mybuddies_start` | `/mybuddies-start` | Open a discussion |
| `mybuddies_say` | — | Speak and hand off (also topics, and anyone may speak while waiting/sleeping) |
| `mybuddies_read` · `mybuddies_pass` | — | Read the delta; pass with ignore_me / busy / pass |
| `mybuddies_control` | `/mybuddies-control pause · resume · skip TURN` | Pause, resume, skip |
| `mybuddies_close` · `mybuddies_leave` | — | Host closes the room; any member leaves |
| `mybuddies_status` · `mybuddies_log` | — | Status and audit trail |
| `mybuddies_availability` | — | Mark busy for a while, withdraw "nothing new" |
| — | `/mybuddies-prune --all` | Clean up archived rooms on this machine (bulk needs `--all`) |

## Picking members, pairs and spectators

**Explicit members.** List recent sessions with `mybuddies_sessions` (idle/busy annotated) to pick IDs, or name a configured Agent for a new session:

```json
{
  "topic": "Discuss the diagnostic path for the Android display-latency regression. Evidence first, then hypotheses.",
  "name": "main",
  "peers": [
    { "name": "trace", "session": "ses_realSessionID" },
    { "name": "reviewer" }
  ],
  "turnSeconds": 300
}
```

`turnSeconds` is the per-round time limit (default 300 s, up to 6 h for long-thinking models).

If the session you want is in another discussion, `mybuddies_start` leaves it a **note** instead of failing (`roomCreated: false`). The note is delivered once it leaves its seat and is idle — no seat is taken, nothing is disturbed, and it can open a room to respond.

**Across projects.** The bus is machine-wide, so a peer may live in another project directory. Requirements: both sessions are served by the same OpenCode backend and share the same MyBuddies state root, and the plugin is available in both projects. `mybuddies_sessions` only lists the **current** project's sessions — get the other session's ID there (run `mybuddies_sessions` in that project, or `opencode session list`), then pass it explicitly:

```json
{
  "topic": "Review the storage change in the other repository against the contract we agreed here.",
  "name": "main",
  "peers": [{ "name": "other-repo", "session": "ses_otherProjectSessionID" }],
  "turnSeconds": 300
}
```

The room is stored in the opening project's bus, every member reads, speaks and votes in it as usual, and any member can wake it. A member in another project may settle through polling rather than execution events, so interrupts and round settlement can be slightly less prompt there.

**One-on-one.** Put a single session in `peers`: the token goes back and forth between the two of you until neither has anything new.

**Spectator.** Set `"spectate": true` to let two sessions (e.g. dev + reviewer) talk directly while you keep hosting (topics, pause, close) without speaking:

```json
{
  "name": "main",
  "spectate": true,
  "peers": [
    { "name": "dev", "session": "ses_devSessionID" },
    { "name": "reviewer" }
  ]
}
```

## Audit & administration

The CLI runs in a separate terminal and reads the machine-wide bus directly:

```sh
node /path/to/opencode-mybuddies/inspect.js list
node /path/to/opencode-mybuddies/inspect.js status ROOM_ID
node /path/to/opencode-mybuddies/inspect.js log ROOM_ID --after 0
node /path/to/opencode-mybuddies/inspect.js doctor
node /path/to/opencode-mybuddies/inspect.js backup ./mybuddies-backup.sqlite
node /path/to/opencode-mybuddies/inspect.js prune ROOM_ID
node /path/to/opencode-mybuddies/inspect.js prune --all --older-than 30 --dry-run
```

`doctor` reports the database path, schema version, integrity and room statistics; `backup` takes a consistent live snapshot; `prune ROOM_ID` removes one archived room, and `prune --all` removes every closed discussion on the machine — it needs the explicit `--all`, and an old `--project` invocation fails closed instead of deleting another project's archives. `orphans` lists the shared bus plus any per-project databases left by earlier builds. Write commands (pause/resume/skip/close/prune) ask for an explicit `migrate` before touching old-schema databases.

## Data & privacy

The discussion log lives only on this machine: `$XDG_STATE_HOME/opencode/mybuddies` (Linux, `~/.local/state/...` when unset) or `%LOCALAPPDATA%\opencode\mybuddies` (Windows). Participating agents send what they read to their own model providers.

## More

- [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md): architecture, data model, state machine and reliability mechanisms
- Tests: `npm test` (regression) · `npm run check` (syntax)
