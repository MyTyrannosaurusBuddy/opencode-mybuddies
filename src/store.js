import { mkdirSync, realpathSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, parse, resolve } from "node:path";
import { createHash, randomUUID } from "node:crypto";

export const limits = { members: 8, topic: 4000, speech: 6000, page: 3 };
// Internal safety valve only: turns end by consensus (all_ignored), never by
// users or models choosing a budget. This just stops an endless loop burning
// tokens if nobody ever converges.
export const maxRoundsFuse = 1000;
export const schemaVersion = 31;
const inspectedKinds = "'topic','speech'";
const wakeLeaseMs = 8_000;
const speakerGraceMs = 1_200;
// A short re-check interval for state probes and busy retry holds.
const recheckMs = 1_000;
// A resume only graces a busy holder for a few seconds; older resumes never
// excuse skipping an unrelated busy task.
const resumedGraceMs = 10_000;
// A woken long thinker is held past its deadline for at most this long before
// the round moves on.
const longThoughtCapMs = 30 * 60_000;
export { longThoughtCapMs };
// A busy holder gets this long to pick the token up (via mybuddies_read) from
// within its running work before the turn is skipped as busy.
export const busySteerWindowMs = 180_000;
// A member whose session no longer belongs to this project blocks the wait
// only for this grace period: after it, the member leaves automatically so a
// room can never deadlock on a session that cannot be reached.
export const unavailableGraceMs = 10 * 60_000;
// A failed steer delivery is retried inside its window under a short backoff.
export const steerRetryMs = 5_000;
// How many consecutive unfinished rounds (failed executions, busy passes,
// timeouts) one member may burn under a single revision before it is parked:
// its turns are then skipped without a model wake until the revision moves or
// it explicitly reconsiders. Kept small on purpose — a broken session should
// not hold the room hostage, and a working one rarely defers this often.
export const wakeRetryLimit = 3;
const wakeDeltaBytes = 4_096;
const wakeDeltaEntries = 16;
const parkedRecheckMs = 5_000;
const startLeaseMs = 15_000;
const startAttemptLimit = 5;
const blockedOutcomes = new Set(["busy", "ignore_me", "already_ignored", "pass", "timeout", "unavailable", "operator_skip"]);
// A refused read used to leave a model blind: it re-posted what it had already
// sent, because it could not see whether the peer had answered. Every refusal
// says where the unread entries will arrive and not to repeat itself.
const unreadHint = "Your next wake carries everything you have not read — do not re-post what you already sent; wait for your turn.";

function activePhase(phase) {
  return phase === "discussion";
}

export class BusError extends Error {}

export function requireBus(test, message) {
  if (!test) throw new BusError(message);
}

export function projectDirectory(canonical, directory) {
  const candidate = canonical && canonical !== parse(canonical).root ? canonical : directory;
  const absolute = resolve(candidate);
  try {
    return realpathSync.native(absolute);
  } catch {
    return absolute;
  }
}

export function stateRoot() {
  const { XDG_STATE_HOME, LOCALAPPDATA, MYBUDDIES_STATE_DIR } = process.env;
  const state = process.platform === "win32"
    ? LOCALAPPDATA || join(homedir(), "AppData", "Local")
    : XDG_STATE_HOME || join(homedir(), ".local", "state");
  return MYBUDDIES_STATE_DIR || join(state, "opencode", "mybuddies");
}

// One bus per state root, shared by every project on the machine: the
// OpenCode server addresses sessions globally, and a cross-directory member
// must reach the room's state from its own plugin instance.
export function databasePath() {
  return join(stateRoot(), "bus.sqlite");
}

export async function openBus(path, { clock = Date.now, readOnly = false, project, migrate = true } = {}) {
  if (!readOnly) mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  const sqlite = globalThis.Bun ? await import("bun:sqlite") : await import("node:sqlite");
  const isBun = Boolean(globalThis.Bun);
  const database = isBun
    ? new sqlite.Database(path, { readonly: readOnly })
    : new sqlite.DatabaseSync(path, { readOnly });
  try {
    return new Bus(database, clock, readOnly, project, migrate);
  } catch (error) {
    database.close();
    throw error;
  }
}

class Bus {
  constructor(database, clock, readOnly, project, migrate = true) {
    this.db = database;
    this.now = clock;
    this.statements = new Map();
    this.db.exec("PRAGMA busy_timeout=2500; PRAGMA foreign_keys=ON");
    if (readOnly) {
      const schema = this.get("PRAGMA user_version").user_version;
      requireBus(schema > 0 && schema <= schemaVersion, "This version cannot inspect the database schema.");
      return;
    }
    this.db.exec("PRAGMA journal_mode=WAL; PRAGMA synchronous=FULL");
    if (migrate) {
      this.write(() => {
        this.migrate();
      });
      if (project !== undefined) {
        this.run("INSERT INTO meta (key, value) VALUES ('project', ?) ON CONFLICT(key) DO UPDATE SET value=excluded.value", project);
      }
    } else {
      const schema = this.get("PRAGMA user_version").user_version;
      // Management commands on a pre-1.0 database get the same verdict as a
      // live open: "run migrate" would be a dead end, since migrate refuses
      // the pre-release schema too. A newer schema is a dead end as well.
      requireBus(schema <= schemaVersion, "This bus was created by a newer MyBuddies version.");
      requireBus(schema >= 16,
        `The database uses schema v${schema}, which predates MyBuddies 1.0.0 and can no longer be upgraded in place. ` +
        "Archive it with a pre-1.0 plugin build, or point MyBuddies at a fresh state directory.");
      requireBus(schema === schemaVersion,
        `The database uses schema v${schema}, this build expects v${schemaVersion}. ` +
        "Run \"node inspect.js migrate\" to upgrade it explicitly before issuing management commands.");
    }
  }

  migrate() {
      const schema = this.get("PRAGMA user_version").user_version;
      requireBus(schema <= schemaVersion, "This bus was created by a newer MyBuddies version.");
      // MyBuddies 1.0.0 is the first release: databases from the pre-release
      // era (schema 1-15) are no longer upgraded in place. Every released
      // version starts at schema 16; anything older must be archived with a
      // pre-1.0 build or rebuilt from a fresh state directory.
      requireBus(schema === 0 || schema >= 16,
        `The database uses schema v${schema}, which predates MyBuddies 1.0.0 and can no longer be upgraded in place. ` +
        "Archive it with a pre-1.0 plugin build, or point MyBuddies at a fresh state directory.");
      if (schema === 0) {
        this.db.exec(`
        CREATE TABLE room (
          id TEXT PRIMARY KEY, phase TEXT NOT NULL, turn INTEGER NOT NULL,
          position INTEGER NOT NULL, turns_left INTEGER NOT NULL, max_rounds INTEGER NOT NULL,
          turn_ms INTEGER NOT NULL, deadline INTEGER NOT NULL, wake_at INTEGER NOT NULL,
          wake_claimed INTEGER NOT NULL DEFAULT 0, wake_attempts INTEGER NOT NULL DEFAULT 0,
          wake_lease_until INTEGER NOT NULL DEFAULT 0, wake_offer TEXT, read_through INTEGER,
          high_water INTEGER NOT NULL DEFAULT 0, cycle_start INTEGER NOT NULL DEFAULT 0,
          reason TEXT, created_at INTEGER NOT NULL, blocked_sessions TEXT, paused_from TEXT,
          start_digest TEXT, start_location TEXT, start_limit INTEGER NOT NULL DEFAULT 0,
          start_error TEXT, host_spectates INTEGER NOT NULL DEFAULT 0,
          steer_until INTEGER NOT NULL DEFAULT 0
        );
        CREATE TABLE member (
          room_id TEXT NOT NULL REFERENCES room(id),
          session_id TEXT NOT NULL, position INTEGER NOT NULL, name TEXT NOT NULL, agent TEXT,
          auto INTEGER NOT NULL, busy_until INTEGER NOT NULL DEFAULT 0,
          cursor INTEGER NOT NULL DEFAULT 0, live INTEGER NOT NULL DEFAULT 1,
          needs_creation INTEGER NOT NULL DEFAULT 0, ignored_revision INTEGER,
          steer_since INTEGER NOT NULL DEFAULT 0, steer_delivered INTEGER NOT NULL DEFAULT 0,
          round_since INTEGER NOT NULL DEFAULT 0, interrupted_since INTEGER NOT NULL DEFAULT 0,
          interrupted_execution INTEGER NOT NULL DEFAULT 0,
          last_execution INTEGER NOT NULL DEFAULT 0, steer_attempt INTEGER NOT NULL DEFAULT 0,
          unavailable_since INTEGER NOT NULL DEFAULT 0, probe_at INTEGER NOT NULL DEFAULT 0,
          probe_seq_at INTEGER NOT NULL DEFAULT 0,
          wake_streak INTEGER NOT NULL DEFAULT 0, wake_streak_revision INTEGER NOT NULL DEFAULT 0,
          wake_charged_turn INTEGER NOT NULL DEFAULT 0,
          steer_turn INTEGER NOT NULL DEFAULT 0, read_floor INTEGER NOT NULL DEFAULT 0,
          PRIMARY KEY (room_id, position), UNIQUE (room_id, session_id), UNIQUE (room_id, name)
        );
        CREATE UNIQUE INDEX member_active_session ON member(session_id) WHERE live = 1;
        CREATE INDEX member_session_history ON member(session_id, live);
        CREATE INDEX room_phase ON room(phase);
        CREATE TABLE event (
          room_id TEXT NOT NULL REFERENCES room(id), seq INTEGER NOT NULL,
          turn INTEGER NOT NULL, kind TEXT NOT NULL, author TEXT, text TEXT, time INTEGER NOT NULL,
          PRIMARY KEY (room_id, seq)
        );
        CREATE INDEX event_discussion ON event(room_id, seq) WHERE kind IN ('topic','speech');
        CREATE TABLE meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
        CREATE TABLE turn_commit (
          room_id TEXT NOT NULL REFERENCES room(id),
          turn INTEGER NOT NULL,
          session_id TEXT NOT NULL,
          digest TEXT NOT NULL,
          event_seq INTEGER NOT NULL,
          PRIMARY KEY (room_id, turn),
          FOREIGN KEY (room_id,event_seq) REFERENCES event(room_id,seq)
        );
        CREATE TABLE invitation (
          id TEXT PRIMARY KEY,
          from_session TEXT NOT NULL,
          from_name TEXT NOT NULL,
          to_session TEXT NOT NULL,
          topic TEXT NOT NULL,
          created_at INTEGER NOT NULL,
          state TEXT NOT NULL DEFAULT 'pending',
          revision INTEGER NOT NULL DEFAULT 1,
          delivered_at INTEGER
        );
        CREATE INDEX invitation_pending ON invitation(state, to_session);
        CREATE TABLE probe_seq (seq INTEGER NOT NULL);
        INSERT INTO probe_seq (seq) VALUES (0);
        PRAGMA user_version=${schemaVersion};
      `);
        // The fresh DDL already carries every released column and lands on the
        // current version: the incremental blocks below must never run for it.
        return;
      }
      if (schema < 17) {
        // The execution the current round belongs to, remembered per member and
        // kept across reads: a failure event only ends the round when it names
        // this very execution, so stale failures from earlier work never cancel
        // a round the holder is still working on.
        const memberCols = this.all("PRAGMA table_info(member)").map((column) => column.name);
        if (!memberCols.includes("round_since")) {
          this.db.exec("ALTER TABLE member ADD COLUMN round_since INTEGER NOT NULL DEFAULT 0");
        }
        this.db.exec("PRAGMA user_version=17");
      }
      if (schema < 18) {
        // Delivery attempts per steer registration, counted durably in SQLite:
        // the first attempt is claimed transactionally before sending, so a
        // reload or a parallel instance can never mistake a retry's refusal
        // for the host's verdict on the first delivery.
        const memberCols = this.all("PRAGMA table_info(member)").map((column) => column.name);
        if (!memberCols.includes("steer_attempt")) {
          this.db.exec("ALTER TABLE member ADD COLUMN steer_attempt INTEGER NOT NULL DEFAULT 0");
          // A registration that reached v17 never counted attempts. One with
          // an unconfirmed delivery has been attempted at least once, so a
          // post-upgrade retry must never count as the first send.
          this.db.exec("UPDATE member SET steer_attempt=1 WHERE steer_since>0 AND steer_delivered=0");
        }
        this.db.exec("PRAGMA user_version=18");
      }
      if (schema < 19) {
        // The newest real execution start ever observed from host snapshots,
        // per member and monotonic. It lives in the shared database so every
        // plugin instance blocks stale terminal events against the same
        // evidence, and it feeds the same transaction that handles them.
        const memberCols = this.all("PRAGMA table_info(member)").map((column) => column.name);
        if (!memberCols.includes("last_execution")) {
          this.db.exec("ALTER TABLE member ADD COLUMN last_execution INTEGER NOT NULL DEFAULT 0");
          // Existing steers observed a real execution start: seed the record
          // with it so stale events are blocked from the first moment.
          this.db.exec("UPDATE member SET last_execution=steer_since WHERE steer_since>last_execution");
        }
        this.db.exec("PRAGMA user_version=19");
      }
      if (schema < 20) {
        // The execution the user stopped, remembered per member: resume checks
        // compare against it instead of the event arrival time, so a stop
        // whose interrupt arrived late can still be lifted by the newer
        // execution the user started meanwhile. The arrival time stays only
        // as diagnostics (interrupted_since).
        const memberCols = this.all("PRAGMA table_info(member)").map((column) => column.name);
        if (!memberCols.includes("interrupted_execution")) {
          this.db.exec("ALTER TABLE member ADD COLUMN interrupted_execution INTEGER NOT NULL DEFAULT 0");
        }
        this.db.exec("PRAGMA user_version=20");
      }
      if (schema < 21) {
        // When a session leaves this project (moved, archived), the grace
        // timer remembers when the absence started: the wait releases it
        // automatically once the grace period passes, so an unavailable
        // member can never deadlock a room.
        const memberCols = this.all("PRAGMA table_info(member)").map((column) => column.name);
        if (!memberCols.includes("unavailable_since")) {
          this.db.exec("ALTER TABLE member ADD COLUMN unavailable_since INTEGER NOT NULL DEFAULT 0");
        }
        this.db.exec("PRAGMA user_version=21");
      }
      if (schema < 22) {
        // The newest accepted probe for a member, in the bus's monotonic
        // clock: delayed probe results (older than the last accepted one) are
        // rejected outright, so an old idle response can neither clear a
        // newer absence nor touch a different room's state.
        const memberCols = this.all("PRAGMA table_info(member)").map((column) => column.name);
        if (!memberCols.includes("probe_at")) {
          this.db.exec("ALTER TABLE member ADD COLUMN probe_at INTEGER NOT NULL DEFAULT 0");
        }
        this.db.exec("PRAGMA user_version=22");
      }
      if (schema < 23) {
        // Probe ordering across instances: every probe claims its sequence
        // from this table when it starts, so a delayed response can be
        // rejected before it touches newer state.
        this.db.exec("CREATE TABLE IF NOT EXISTS probe_seq (seq INTEGER PRIMARY KEY AUTOINCREMENT)");
        this.db.exec("PRAGMA user_version=23");
      }
      if (schema < 24) {
        // The schema-23 probe_seq issued one row per probe and started at 1
        // while the v22 probe_at held millisecond timestamps: upgraded rooms
        // kept rejecting every new probe as "delayed". Collapse the table
        // into a single-row counter that continues from the highest number
        // ever issued or accepted, so the very first probe after the upgrade
        // advances the room. Absence timers keep their recorded start
        // untouched.
        const issuedTop = this.get("SELECT COALESCE(MAX(seq), 0) AS top FROM probe_seq").top;
        const acceptedTop = this.get("SELECT COALESCE(MAX(probe_at), 0) AS top FROM member").top;
        this.db.exec("DROP TABLE probe_seq");
        this.db.exec("CREATE TABLE probe_seq (seq INTEGER NOT NULL)");
        this.run("INSERT INTO probe_seq (seq) VALUES (?)", Math.max(issuedTop, acceptedTop));
        this.db.exec("PRAGMA user_version=24");
      }
      if (schema < 25) {
        // An older instance's in-flight probe can commit its millisecond
        // timestamp into member.probe_at only after this migration has run,
        // pushing the legacy watermark far above the counter and stalling the
        // upgraded room for hours. New probes compare only against a
        // dedicated sequence field, imported once from the counter here; the
        // legacy probe_at is never read or written again.
        const memberCols = this.all("PRAGMA table_info(member)").map((column) => column.name);
        if (!memberCols.includes("probe_seq_at")) {
          this.db.exec("ALTER TABLE member ADD COLUMN probe_seq_at INTEGER NOT NULL DEFAULT 0");
        }
        const { seq } = this.get("SELECT seq FROM probe_seq");
        this.run("UPDATE member SET probe_seq_at=?", seq);
        this.db.exec("PRAGMA user_version=25");
      }
      if (schema < 26) {
        // Fence the legacy watermark at the migration boundary: an older
        // instance whose probe was in flight when the new build migrated
        // keeps validating and writing member.probe_at (millisecond
        // timestamps), and its own validation cannot see the new
        // probe_seq_at field. The trigger aborts the whole write
        // transaction, so a delayed legacy response can neither change the
        // absence timer nor release a wait.
        this.db.exec(`CREATE TRIGGER IF NOT EXISTS reject_legacy_probe_write
          AFTER UPDATE OF probe_at ON member
          WHEN NEW.probe_at != OLD.probe_at
          BEGIN
            SELECT RAISE(ABORT, 'legacy probe_at writes are fenced after the upgrade');
          END`);
        this.db.exec("PRAGMA user_version=26");
      }
      if (schema < 27) {
        // A v22 probe whose watermark check fails skips the write entirely
        // and returns false; the v22 scheduler then calls recheckParked /
        // leaveExpiredUnavailable anyway, bypassing the fence. Reset the
        // legacy watermark to zero: a v22 millisecond timestamp is always
        // above zero, so its write is always attempted and the trigger
        // aborts the transaction before the follow-up calls run. The
        // counter absorbs any legacy value first, then the field is zeroed
        // and the fence reinstalled, all in this one transaction.
        this.db.exec("DROP TRIGGER IF EXISTS reject_legacy_probe_write");
        const { top } = this.get("SELECT COALESCE(MAX(probe_at), 0) AS top FROM member");
        this.run("UPDATE probe_seq SET seq = MAX(seq, ?)", top);
        this.run("UPDATE member SET probe_at=0");
        this.db.exec(`CREATE TRIGGER reject_legacy_probe_write
          AFTER UPDATE OF probe_at ON member
          WHEN NEW.probe_at != OLD.probe_at
          BEGIN
            SELECT RAISE(ABORT, 'legacy probe_at writes are fenced after the upgrade');
          END`);
        this.db.exec("PRAGMA user_version=27");
      }
      if (schema < 28) {
        // The wake budget: consecutive unfinished rounds per member under one
        // revision, persisted across reloads. Past the retry limit the member
        // is parked until the revision moves or it explicitly reconsiders.
        const memberCols = this.all("PRAGMA table_info(member)").map((column) => column.name);
        if (!memberCols.includes("wake_streak")) {
          this.db.exec("ALTER TABLE member ADD COLUMN wake_streak INTEGER NOT NULL DEFAULT 0");
        }
        if (!memberCols.includes("wake_streak_revision")) {
          this.db.exec("ALTER TABLE member ADD COLUMN wake_streak_revision INTEGER NOT NULL DEFAULT 0");
        }
        this.db.exec("PRAGMA user_version=28");
      }
      if (schema < 29) {
        // The wake budget charges at most once per turn: the turn number of
        // the latest charge, so repeated settlements of one attempt (a steer
        // re-registration, a recheck) never burn the budget twice. Steer
        // registrations remember their turn, so a window that settles on a
        // later turn is passive — a prior turn's steer never charges.
        const memberCols = this.all("PRAGMA table_info(member)").map((column) => column.name);
        if (!memberCols.includes("wake_charged_turn")) {
          this.db.exec("ALTER TABLE member ADD COLUMN wake_charged_turn INTEGER NOT NULL DEFAULT 0");
        }
        if (!memberCols.includes("steer_turn")) {
          this.db.exec("ALTER TABLE member ADD COLUMN steer_turn INTEGER NOT NULL DEFAULT 0");
        }
        this.db.exec("PRAGMA user_version=29");
      }
      if (schema < 30) {
        // v29 added steer_turn with DEFAULT 0: an active unread steer window
        // registered before the upgrade lost its turn binding, so dispatch
        // bypassed the open window and either skipped a busy holder early or
        // woke an idle one again. Backfill the binding only for a verifiably
        // active window on the room's current holder; historical steer_since
        // values on unrelated turns stay untouched.
        const active = this.all(`SELECT id, turn, position FROM room
          WHERE phase='discussion' AND steer_until > 0 AND read_through IS NULL`);
        for (const room of active) {
          this.run(`UPDATE member SET steer_turn=? WHERE room_id=? AND position=?
            AND steer_since > 0`, room.turn, room.id, room.position);
        }
        this.db.exec("PRAGMA user_version=30");
      }
      if (schema < 31) {
        // A member's read position, separate from its speech cursor: reading
        // advances it, so a member that only posts off-turn (or reads without
        // committing) stops replaying everything since its last on-turn
        // speech. The cursor keeps its meaning and replays of already-read
        // pages stay possible.
        const memberCols = this.all("PRAGMA table_info(member)").map((column) => column.name);
        if (!memberCols.includes("read_floor")) {
          this.db.exec("ALTER TABLE member ADD COLUMN read_floor INTEGER NOT NULL DEFAULT 0");
        }
        this.db.exec("PRAGMA user_version=31");
      }
  }


  close() {
    if (this.closed) return;
    this.closed = true;
    this.statements.clear();
    // Bun keeps the file handle until all prepared statements are GC'd unless
    // told to finalize them now; Node releases on close.
    if (globalThis.Bun) this.db.close(true);
    else this.db.close();
  }

  statement(sql) {
    let prepared = this.statements.get(sql);
    if (!prepared) {
      prepared = this.db.prepare(sql);
      this.statements.set(sql, prepared);
    }
    return prepared;
  }

  get(sql, ...args) { return this.statement(sql).get(...args); }
  all(sql, ...args) { return this.statement(sql).all(...args); }
  run(sql, ...args) { return this.statement(sql).run(...args); }

  write(operation) {
    this.db.exec("BEGIN IMMEDIATE");
    try {
      const result = operation();
      this.db.exec("COMMIT");
      return result;
    } catch (error) {
      // The driver may have auto-rolled the transaction back already (constraint
      // failure, I/O error): never let the rollback mask the original error.
      try {
        this.db.exec("ROLLBACK");
      } catch {
        // Nothing to roll back; the original error below is the real one.
      }
      throw error;
    }
  }

  membership(session, id) {
    const member = id
      ? this.get("SELECT * FROM member WHERE session_id=? AND room_id=?", session, id)
      : this.get("SELECT * FROM member WHERE session_id=? AND live=1", session);
    requireBus(member, "This session is not a member of this discussion. Only the session that opened the room or was listed as a peer can read and speak in it. If a subagent opened the room, ask that subagent session to relay, or open your own room. Supply a room ID to inspect an archived room.");
    return member;
  }

  room(id) {
    const room = this.get("SELECT * FROM room WHERE id=?", id);
    requireBus(room, "Discussion not found.");
    return room;
  }

  members(id) {
    return this.all("SELECT * FROM member WHERE room_id=? ORDER BY position", id);
  }

  liveMembers(id) {
    return this.all("SELECT * FROM member WHERE room_id=? AND live=1 ORDER BY position", id);
  }

  list() {
    return this.all("SELECT id, phase, turn, reason, created_at FROM room ORDER BY created_at DESC LIMIT 100");
  }

  liveSessions() {
    return this.all("SELECT DISTINCT session_id AS id FROM member WHERE live=1").map((row) => row.id);
  }

  sleepingRooms() {
    return this.all("SELECT id, turn, reason FROM room WHERE phase='sleeping'");
  }

  // Waiting rooms with the identity of their current wait: the newest waiting
  // event carries the seq and time that both the reminder timing and its
  // message id derive from, so a pause/resume of the same wait never earns a
  // second reminder and a genuinely new wait always does.
  waitingRooms() {
    return this.all(`SELECT r.id, r.turn, r.blocked_sessions,
      (SELECT e.seq FROM event e WHERE e.room_id=r.id AND e.kind='waiting' ORDER BY e.seq DESC LIMIT 1) AS wait_seq,
      (SELECT e.time FROM event e WHERE e.room_id=r.id AND e.kind='waiting' ORDER BY e.seq DESC LIMIT 1) AS wait_time
      FROM room r WHERE r.phase='waiting' AND r.blocked_sessions IS NOT NULL`);
  }

  // The current wait of one room, or null when it is not parked. The reminder
  // sweep revalidates through this before every send, so a recipient can never
  // be told about a wait that ended, blockers that changed, or a seat it no
  // longer holds.
  currentWait(id) {
    const room = this.get(`SELECT id, turn, blocked_sessions FROM room
      WHERE id=? AND phase='waiting' AND blocked_sessions IS NOT NULL`, id);
    if (!room) return null;
    const wait = this.get(`SELECT seq, time FROM event WHERE room_id=? AND kind='waiting'
      ORDER BY seq DESC LIMIT 1`, id);
    return { ...room, wait_seq: wait?.seq ?? null, wait_time: wait?.time ?? null };
  }

  hasLiveMembership(session) {
    return Boolean(this.get("SELECT 1 FROM member WHERE session_id=? AND live=1", session));
  }

  membershipState(session) {
    const entry = this.get("SELECT live FROM member WHERE session_id=? ORDER BY live DESC LIMIT 1", session);
    return entry ? (entry.live === 1 ? "live" : "archived") : "none";
  }

  append(id, turn, kind, author = null, text = null) {
    const { seq } = this.get("SELECT COALESCE(MAX(seq),0)+1 AS seq FROM event WHERE room_id=?", id);
    this.run("INSERT INTO event VALUES (?,?,?,?,?,?,?)", id, seq, turn, kind, author, text, this.now());
    if (kind === "topic" || kind === "speech") {
      this.run("UPDATE room SET high_water=? WHERE id=?", seq, id);
    }
    return seq;
  }

  enter(room, phase, position, turnsLeft, reason = null, delay = 0) {
    const now = this.now();
    this.run(`UPDATE room SET phase=?, turn=turn+1, position=?, turns_left=?,
      deadline=?, wake_at=?, wake_claimed=0, wake_attempts=0, wake_lease_until=0,
      read_through=NULL, wake_offer=NULL, blocked_sessions=NULL, paused_from=NULL, steer_until=0, reason=? WHERE id=?`,
    phase, position, turnsLeft, now + room.turn_ms, now + delay, reason, room.id);
  }

  matchingStart(session, digests, fallback = null) {
    const found = this.get(`SELECT r.id, r.start_digest, r.turn_ms, m.position FROM member m
      JOIN room r ON r.id=m.room_id WHERE m.session_id=? AND m.live=1`, session);
    if (!found) return null;
    const variants = fallback ? [
      ["v2", fallback.name, fallback.topic, found.turn_ms / 1000, fallback.spectate, fallback.peerSettings],
      [fallback.name, fallback.topic, found.turn_ms / 1000, fallback.spectate, fallback.peerSettings],
      [fallback.name, fallback.topic, 4, found.turn_ms / 1000, fallback.spectate,
        fallback.peerSettings.map((entry) => [...entry, !entry[1]])],
      [fallback.name, fallback.topic, 1000, found.turn_ms / 1000, fallback.spectate,
        fallback.peerSettings.map((entry) => [...entry, !entry[1]])],
    ] : [];
    const matches = digests.includes(found.start_digest)
      || variants.some((payload) =>
        createHash("sha256").update(JSON.stringify(payload)).digest("hex") === found.start_digest);
    requireBus(found.position === 0 && matches,
      "You have an open discussion. Retry with the same parameters to rejoin it, or close it and open a new one.");
    return this.inspect(found.id, session);
  }

  start({ members, topic, maxRounds = maxRoundsFuse, turnMs, request, spectate = false }) {
    return this.write(() => {
      if (request) {
        const digests = request.digests ?? (request.digest ? [request.digest] : []);
        const matching = this.matchingStart(members[0].session, digests, request.fallback ?? null);
        if (matching) return matching;
      }
      requireBus(members.every((member) => !this.hasLiveMembership(member.session)), "A participant already has an open discussion.");
      const rotating = members.length - Number(spectate);
      requireBus(rotating >= 2, "A spectating host needs at least two participating peers.");
      const id = randomUUID();
      const now = this.now();
      const turn = request ? 0 : 1;
      this.run(`INSERT INTO room (id, phase, turn, position, turns_left, max_rounds, turn_ms, deadline, wake_at,
        reason, created_at, start_digest, start_location, start_limit, host_spectates) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      id, request ? "starting" : "discussion", turn, spectate ? 1 : 0, rotating * maxRounds, maxRounds, turnMs,
      request ? 0 : now + turnMs, request ? now : now + 3000, request ? "provisioning" : null, now,
      (request?.digests ?? (request?.digest ? [request.digest] : []))[0] ?? null, request ? JSON.stringify(request.location) : null, request ? startAttemptLimit : 0,
      Number(spectate));
      for (const [position, member] of members.entries()) {
        this.run("INSERT INTO member (room_id, session_id, position, name, agent, auto, needs_creation) VALUES (?,?,?,?,?,?,?)",
          id, member.session, position, member.name, member.agent, Number(member.auto), Number(Boolean(member.needsCreation)));
      }
      const seq = this.append(id, turn, "topic", members[0].name, topic);
      this.run("UPDATE room SET cycle_start=? WHERE id=?", seq, id);
      return this.status(members[0].session, id);
    });
  }

  claimStart(id) {
    return this.write(() => {
      const room = this.room(id);
      const now = this.now();
      if (room.phase !== "starting" || now < Math.max(room.wake_at, room.wake_lease_until)) return null;
      if (room.wake_attempts >= room.start_limit) {
        this.failStart(room, "Creation was interrupted on the final attempt.");
        return null;
      }
      const attempt = room.wake_attempts + 1;
      this.run("UPDATE room SET wake_attempts=?, wake_lease_until=?, reason='provisioning' WHERE id=?",
        attempt, now + startLeaseMs, id);
      return {
        attempt,
        location: JSON.parse(room.start_location),
        members: this.members(id).filter((entry) => entry.live === 1),
      };
    });
  }

  ownsStart(id, attempt) {
    const room = this.room(id);
    return room.phase === "starting" && room.wake_attempts === attempt && room.wake_lease_until > this.now();
  }

  finishStart(id, attempt, error = null) {
    return this.write(() => {
      if (!this.ownsStart(id, attempt)) return false;
      const room = this.room(id);
      if (error === null) {
        if (this.undermanned(room)) {
          this.sleep(room, "last_member");
        } else {
          const first = room.host_spectates
            ? this.members(id).find((candidate) => candidate.live === 1 && candidate.position > 0)
            : this.members(id).find((candidate) => candidate.live === 1);
          this.enter(room, "discussion", first.position, room.turns_left, null, 3000);
        }
        this.run("UPDATE room SET start_error=NULL WHERE id=?", id);
      } else if (attempt >= room.start_limit) {
        this.failStart(room, error);
      } else {
        const delay = 1000 * 2 ** Math.min(attempt - 1, 4);
        this.append(id, room.turn, "start_error", null, error);
        this.run(`UPDATE room SET start_error=?, wake_lease_until=0, wake_at=?, reason='creation_retry' WHERE id=?`,
          error, this.now() + delay, id);
      }
      return true;
    });
  }

  failStart(room, error) {
    this.append(room.id, room.turn, "start_error", null, error);
    this.run(`UPDATE room SET phase='start_failed', reason='creation_failed', start_error=?, wake_lease_until=0 WHERE id=?`,
      error, room.id);
  }

  status(session, id, options = {}) {
    const member = this.membership(session, id);
    return this.inspect(member.room_id, member.session_id, options);
  }

  inspect(id, session, options = {}) {
    const room = this.room(id);
    const roster = this.members(id);
    const active = activePhase(room.phase);
    const blocked = room.blocked_sessions && new Set(JSON.parse(room.blocked_sessions));
    const now = this.now();
    // Defensive: a position that somehow points past the roster must degrade
    // to "nobody holds it" instead of throwing on an undefined seat.
    const yours = active && roster[room.position] !== undefined
      && session === roster[room.position].session_id;
    const holder = roster[room.position]?.name ?? "an empty seat";
    let guidance = null;
    if (room.phase === "discussion") {
      guidance = yours
        ? `Your turn (${room.turn}). Read the new entries, then mybuddies_say your point, or mybuddies_pass if you have nothing to add.`
        : `It is ${holder}'s turn (${room.turn}). Keep working; you will be notified when it is yours.`;
    } else if (room.phase === "waiting") {
      const waitingFor = roster.filter((member) => blocked.has(member.session_id)).map((member) => member.name).join(", ");
      guidance = `The room is waiting for ${waitingFor}. If you have something new to say, you may mybuddies_say right now; otherwise just wait.`;
    } else if (room.phase === "sleeping") {
      const seated = this.liveMembers(id);
      const rotating = room.host_spectates ? seated.filter((member) => member.position > 0) : seated;
      if (rotating.length >= 2) {
        guidance = "The discussion is asleep. mybuddies_say with a new topic reopens it; any member may wake it.";
      } else if (seated.length < 2) {
        guidance = "You are the only remaining member. mybuddies_leave to close this room, then start a new discussion when others are available.";
      } else {
        // A spectating host with a single peer left: nobody can rotate.
        guidance = "No peers remain in the rotation, so the discussion stays asleep. The host can mybuddies_close to release everyone, or a peer can mybuddies_leave.";
      }
    } else if (room.phase === "paused") {
      guidance = "The discussion is paused. The host can mybuddies_control resume when ready.";
    } else if (room.phase === "starting") {
      guidance = "Peer sessions are being created. The first token is issued once all members are ready.";
    } else if (room.phase === "start_failed") {
      guidance = `Session creation failed: ${room.start_error ?? "unknown reason"}. The host can retry with mybuddies_control resume.`;
    } else if (room.phase === "closed") {
      guidance = "The room is closed and its log preserved. Start a new discussion whenever you like.";
    }
    // Each member's real last contribution: an off-turn interjection leaves the
    // read cursor where it was (the member must still read the peers it has not
    // confirmed), so the cursor alone would claim the member never posted.
    const contributed = new Map(this.all(
      `SELECT author, MAX(seq) AS seq FROM event WHERE room_id=? AND kind IN (${inspectedKinds}) GROUP BY author`, id)
      .map((row) => [row.author, row.seq]));
    return {
      room: id, phase: room.phase, turn: room.turn, reason: room.reason,
      hostSpectates: Boolean(room.host_spectates),
      guidance,
      holder: active ? roster[room.position]?.name ?? null : null,
      yourTurn: yours,
      deadline: active ? room.deadline : null,
      ...(options.internal ? { turnsLeft: room.turns_left } : {}),
      revision: room.high_water,
      wakeAttempts: active ? (room.wake_attempts ?? 0) : null,
      ...(blocked ? {
        waitingFor: roster.filter((member) => blocked.has(member.session_id)).map((member) => member.name),
      } : {}),
      ...(room.paused_from ? { pausedFrom: JSON.parse(room.paused_from).phase } : {}),
      ...(["starting", "start_failed"].includes(room.phase) ? {
        creationAttempts: room.wake_attempts,
        creationError: room.start_error,
      } : {}),
      members: roster.map(({ session_id, name, busy_until, cursor, ignored_revision, live }) =>
        ({ session: session_id, name, busyUntil: busy_until, lastSpeech: contributed.get(name) ?? cursor,
          left: live === 0,
          ...(ignored_revision !== undefined ? { ignoredCurrentRevision: ignored_revision === room.high_water } : {}) })),
    };
  }

  history(id, after = 0, limit = 20) {
    this.room(id);
    return this.all("SELECT seq, turn, kind, author, text, time FROM event WHERE room_id=? AND seq>? ORDER BY seq LIMIT ?",
      id, after, limit);
  }

  // The audit trail for the tool, served in one transaction: the membership,
  // phase, holder and steer-window checks decide against the exact same
  // snapshot the page query reads, so a page can never mix speech committed
  // after the authorization with the authorization itself. The operator CLI
  // keeps its full access through history().
  auditLog(session, id, after = 0, limit = 20) {
    return this.write(() => {
      const member = this.membership(session, id);
      const room = this.room(member.room_id);
      requireBus(member.live === 1 || room.phase === "closed",
        "You left this room; its open discussion is only visible to seated members. Start your own room, or ask a seated peer to relay.");
      if (room.phase === "discussion" && room.position !== member.position) {
        requireBus(false, "You do not hold the speaking token. The audit trail opens when you hold the token or the room leaves its active phase.");
      }
      if (room.phase === "discussion" && room.steer_until > 0
        && this.now() >= room.steer_until && room.read_through === null) {
        requireBus(false, "The token has moved on: this round was skipped while you were busy. Wait for your next turn.");
      }
      const rows = this.all("SELECT seq, turn, kind, author, text, time FROM event WHERE room_id=? AND seq>? ORDER BY seq LIMIT ?",
        room.id, after, limit);
      return { room: room.id, rows };
    });
  }

  discussionAfter(id, from, count) {
    return this.all(`SELECT seq, kind, author, text FROM event
      WHERE room_id=? AND seq>? AND kind IN (${inspectedKinds}) ORDER BY seq LIMIT ?`, id, from, count);
  }

  recentSnippet(id) {
    return this.get(`SELECT seq, kind, author, text FROM event
      WHERE room_id=? AND kind IN (${inspectedKinds}) ORDER BY seq DESC LIMIT 1`, id);
  }

  readBase(room, member) {
    // Never restart before the current cycle: a member who stayed silent in an
    // earlier cycle must not have that whole history replayed as unread. The
    // member's read position is the floor, so entries it already read are not
    // offered again; its own speech still moves the cursor.
    return Math.max(member.read_floor, member.cursor, room.cycle_start - 1);
  }

  // The lowest cursor a replay may use: the member's own speech boundary, so a
  // page it already read can still be fetched again with an explicit after.
  readFloor(room, member, yours) {
    return yours ? Math.max(member.cursor, room.cycle_start - 1) : member.cursor;
  }

  wakeOffer(room, member) {
    if (room.wake_offer !== null) return JSON.parse(room.wake_offer);
    // A retry must use the same payload even if a new topic arrived since the first claim.
    if (room.wake_attempts > 0) return null;
    const entries = this.discussionAfter(room.id, this.readBase(room, member), wakeDeltaEntries + 1);
    if (entries.length > wakeDeltaEntries) return null;
    // Hide the reader's own earlier entries: its cursor may sit before its own
    // off-turn interjections, but re-showing them reads as foreign input. The
    // opening topic of the cycle always stays.
    const visible = entries.filter((entry) => entry.author !== member.name || entry.seq === room.cycle_start);
    const offer = { receipt: randomUUID(), through: room.high_water, entries: visible };
    const encoded = JSON.stringify(offer);
    if (Buffer.byteLength(encoded) > wakeDeltaBytes) return null;
    this.run("UPDATE room SET wake_offer=? WHERE id=?", encoded, room.id);
    return offer;
  }

  offeredThrough(room, receipt) {
    const offer = room.wake_offer === null ? null : JSON.parse(room.wake_offer);
    requireBus(offer && offer.receipt === receipt, "The wake receipt is invalid for this turn. Call mybuddies_read without it.");
    return offer.through;
  }

  read(session, { room: id, after, turn, receipt }, options = {}) {
    return this.write(() => {
      const member = this.membership(session, id);
      const room = this.room(member.room_id);
      // A departed session keeps archive access to closed rooms, but an open
      // room never serves its discussion body to a former member — not even
      // during waits, pauses or sleep, and not through an explicit room id.
      requireBus(member.live === 1 || room.phase === "closed",
        "You left this room; its open discussion is only visible to seated members. Start your own room, or ask a seated peer to relay.");
      const active = activePhase(room.phase);
      const yours = active && room.position === member.position;
      if (turn !== undefined) {
        requireBus(yours && turn === room.turn,
          `That turn has ended or belongs to another participant. ${unreadHint}`);
      }
      // The token decides who reads the discussion: an active room only serves
      // its holder, so a member can never read ahead of its own turn. Waits,
      // pauses and sleeping rooms stay open to any seated member.
      if (turn === undefined && receipt === undefined && active && !yours) {
        requireBus(false, `You do not hold the speaking token. Wait for your turn; the full delta is delivered with your wake. ${unreadHint}`);
      }
      // The steer window guards the read itself, whatever parameters it comes
      // with: once the window closes the turn has moved on. The bound is
      // inclusive, exactly like dispatch, logging and committing.
      if (yours && room.steer_until > 0 && this.now() >= room.steer_until) {
        requireBus(false,
          `The token has moved on: this round was skipped while you were busy. ${unreadHint}`);
      }
      // A successful read of the current token makes the reading execution the
      // round's execution: continuing a read round in a newer execution moves
      // the marker, so a later failure of that execution is matched to it.
      // The move is monotonic within the round — a read fed by a lagging
      // event cache can never write an older execution over a newer one.
      // Reading progress stays independent and is never reset by this.
      if (yours && options.busySince > 0 && options.busySince > member.round_since) {
        this.run("UPDATE member SET round_since=? WHERE room_id=? AND position=?",
          options.busySince, room.id, member.position);
      }
      const base = yours ? this.readBase(room, member) : Math.max(member.read_floor, member.cursor);
      // A replay may still start from the member's own speech boundary: an
      // explicit after below the read position re-reads pages it already saw.
      const floor = this.readFloor(room, member, yours);
      let offered = base;
      // Everything this member has actually received: its confirmed position,
      // plus whatever a valid wake receipt delivered in the notice itself.
      let received = base;
      if (receipt !== undefined) {
        requireBus(yours && turn === room.turn, "Use a wake receipt with its current speaking turn.");
        offered = this.offeredThrough(room, receipt);
        received = Math.max(base, offered);
      }
      const progress = yours ? room.read_through : null;
      const continuation = Math.max(progress ?? base, offered);
      if (yours && after !== undefined) {
        requireBus(after <= continuation, `Use after=${continuation} to continue this turn's reading.`);
      }
      const from = after ?? offered;
      const ceiling = Math.max(floor, room.high_water);
      requireBus(from >= floor && from <= ceiling, "The requested cursor is outside the discussion.");
      const rows = this.discussionAfter(room.id, from, limits.page + 1);
      const more = rows.length > limits.page;
      const entries = rows.slice(0, limits.page);
      const through = more ? entries.at(-1).seq : ceiling;
      if (yours && from <= continuation && through > (progress ?? -1)) {
        this.run("UPDATE room SET read_through=? WHERE id=?", through, room.id);
      }
      // Reading moves the member's read position, so the next delta and the
      // next wake offer start where this page ended instead of replaying it.
      // Without this a member that only posts off-turn re-read everything
      // since its last on-turn speech, forever. The move is confined to
      // content the member has actually received: a jump past that position
      // would hide entries it never saw, and an empty inline offer could then
      // converge the room on speech this member never read.
      if (from <= received && through > member.read_floor) {
        this.run("UPDATE member SET read_floor=? WHERE room_id=? AND position=?",
          through, room.id, member.position);
      }
      // Reading within the window locks the token for this holder and proves it
      // can respond mid-work: clear this member's memory only.
      if (yours && room.steer_until > 0) {
        this.run("UPDATE room SET steer_until=0 WHERE id=?", room.id);
      }
      if (yours) {
        this.run("UPDATE member SET steer_since=0, steer_delivered=0 WHERE room_id=? AND position=?",
          room.id, member.position);
      }
      return {
        room: room.id, phase: room.phase, turn: room.turn, yourTurn: yours,
        after: from, nextAfter: through, more, entries,
      };
    });
  }

  requireActiveTurn(room, member, turn) {
    requireBus(activePhase(room.phase) && room.turn === turn
      && room.position === member.position,
    "That speaking token is no longer valid for this session.");
  }

  commitDigest(action, value, receipt) {
    return createHash("sha256").update(JSON.stringify([action, value, receipt ?? null])).digest("hex");
  }

  committed(room, session, turn, digest) {
    return this.get(`SELECT e.seq, e.kind FROM turn_commit c JOIN event e
      ON e.room_id=c.room_id AND e.seq=c.event_seq
      WHERE c.room_id=? AND c.turn=? AND c.session_id=? AND c.digest=?`, room.id, turn, session, digest);
  }

  recordCommit(room, session, turn, digest, seq) {
    this.run("INSERT INTO turn_commit VALUES (?,?,?,?,?)", room.id, turn, session, digest, seq);
  }

  // The shared off-turn path for say without a turn and for the host-only post
  // entry: wake a sleeping room, or interject a topic without moving the token.
  offTurnSay(room, member, session, text, ownerOnly = false) {
    requireBus(room.phase !== "closed", "This room is archived.");
    requireBus(!ownerOnly || member.position === 0, "Only the opening session can post topics to this room.");
    requireBus(member.live === 1, "You have left this room. Open a new discussion instead.");
    const underlying = room.paused_from ? JSON.parse(room.paused_from).phase : room.phase;
    if (room.phase === "sleeping") {
      // Any seated member may reopen a sleeping room: the wake text becomes
      // the new cycle's topic, and the token goes to the next peer so the
      // waker is never woken with an empty delta about its own words.
      const seated = this.liveMembers(room.id);
      const rotating = room.host_spectates ? seated.filter((candidate) => candidate.position > 0) : seated;
      requireBus(rotating.length >= 2,
        "Not enough seated members to reopen the discussion. Leave or close this room and open a new discussion.");
      const seq = this.append(room.id, room.turn + 1, "topic", member.name, text);
      this.run("UPDATE room SET cycle_start=? WHERE id=?", seq, room.id);
      // The waker voiced the new revision — unless it is the spectating host,
      // who never votes. Its cursor still advances so its own words are not
      // shown back to it.
      if (room.host_spectates && member.position === 0) {
        this.run("UPDATE member SET cursor=? WHERE room_id=? AND position=?", seq, room.id, member.position);
      } else {
        this.run("UPDATE member SET cursor=?, ignored_revision=? WHERE room_id=? AND position=?",
          seq, seq, room.id, member.position);
      }
      const mine = rotating.findIndex((candidate) => candidate.position === member.position);
      const wakePosition = rotating[(mine + 1) % rotating.length]?.position ?? rotating[0].position;
      this.enter(room, "discussion", wakePosition, (seated.length - Number(room.host_spectates)) * room.max_rounds, null, 3000);
      return this.inspect(room.id, session);
    }
    requireBus(member.position === 0 || room.phase === "waiting",
      "You do not hold the speaking token. Only the opening session can speak off-turn, or any member while the room waits for a busy participant.");
    // A retry replays when the latest content is the same words from the same
    // author: an omitted-turn speech retried right after handing the token off,
    // and audit events in between, both match. A peer's speech in between is a
    // new context, so the interjection stands.
    const latest = this.get(`SELECT seq, author, text FROM event WHERE room_id=?
      AND kind IN ('topic','speech') ORDER BY seq DESC LIMIT 1`, room.id);
    if (latest && latest.author === member.name && latest.text === text) {
      return { ...this.inspect(room.id, session), replayed: latest.seq };
    }
    const seq = this.append(room.id, room.turn, "topic", member.name, text);
    if (underlying === "waiting") {
      // A waiting-room interjection voices the revision it just created, but
      // the cursor stays put: the speaker must still read the peers' entries
      // it has not confirmed, and its own words are filtered from its wake.
      if (!(room.host_spectates && member.position === 0)) {
        this.run("UPDATE member SET ignored_revision=? WHERE room_id=? AND position=?",
          seq, room.id, member.position);
      }
      this.releaseWait(room);
    }
    // A reworded repeat is not a replay, so it lands twice. When the speaker's
    // own previous post is still the newest content, the peer has not answered
    // it yet: say so, because a model that could not read the answer assumed
    // it was lost and re-sent the same verdict.
    const note = latest && latest.author === member.name
      ? `Your previous post (seq ${latest.seq}) is still the newest entry — the peer has not answered it yet. Do not re-post the same content; wait for its reply, or add only genuinely new material.`
      : undefined;
    return note === undefined ? this.inspect(room.id, session) : { ...this.inspect(room.id, session), note };
  }

  requireCurrentRead(room, receipt) {
    const read = receipt === undefined ? room.read_through
      : Math.max(room.read_through ?? -1, this.offeredThrough(room, receipt));
    requireBus(read === room.high_water,
      "Read all current entries with mybuddies_read before committing. If your wake included a receipt, pass it to read only the newer entries.");
  }

  say(session, { room: id, turn, text, receipt }) {
    return this.write(() => {
      const member = this.membership(session, id);
      const room = this.room(member.room_id);
      if (turn === undefined) {
        const active = activePhase(room.phase);
        if (active && room.position === member.position) {
          // Holding the token: an omitted turn is the same as speaking on it.
          turn = room.turn;
        } else {
          return this.offTurnSay(room, member, session, text);
        }
      }
      const digest = this.commitDigest("say", text, receipt);
      const prior = this.committed(room, session, turn, digest);
      if (prior) return { published: prior.seq, kind: prior.kind, replayed: true, ...this.inspect(room.id, session) };
      this.requireActiveTurn(room, member, turn);
      this.requireCurrentRead(room, receipt);
      const kind = "speech";
      // A steer window that expired unread moved the turn on: no stale receipt
      // or leftover context may publish on it.
      if (member.steer_since > 0 && room.steer_until > 0
        && this.now() >= room.steer_until && room.read_through === null) {
        requireBus(false, "The token has moved on: this round was skipped while you were busy. Wait for your next turn.");
      }
      const seq = this.append(room.id, turn, kind, member.name, text);
      this.recordCommit(room, session, turn, digest, seq);
      this.run("UPDATE member SET cursor=? WHERE room_id=? AND position=?", seq, room.id, member.position);
      // A direct commit proves the holder can respond mid-work: clear this
      // member's steer memory so its next busy spell gets a fresh window, and
      // the round's execution marker with it. The window itself closes too —
      // a committed round must never leak its steer window onward.
      this.run("UPDATE member SET steer_since=0, steer_delivered=0, round_since=0, steer_attempt=0 WHERE room_id=? AND position=?",
        room.id, member.position);
      if (room.steer_until > 0) this.run("UPDATE room SET steer_until=0 WHERE id=?", room.id);
      // The speech itself is the speaker's stance on the current revision, so
      // it is never woken again for a formality vote.
      this.run("UPDATE member SET ignored_revision=? WHERE room_id=? AND position=?", seq, room.id, member.position);
      this.advance(room, kind);
      return { published: seq, kind, ...this.inspect(room.id, session) };
    });
  }

  pass(session, { room: id, turn, outcome, receipt }) {
    return this.write(() => {
      const member = this.membership(session, id);
      const room = this.room(member.room_id);
      const digest = this.commitDigest("pass", outcome, receipt);
      const prior = this.committed(room, session, turn, digest);
      if (prior) return { accepted: prior.seq, kind: prior.kind, replayed: true, ...this.inspect(room.id, session) };
      this.requireActiveTurn(room, member, turn);
      // The steer deadline governs every commit on this round: a stale receipt
      // cannot speak or pass past it.
      if (member.steer_since > 0 && room.steer_until > 0
        && this.now() >= room.steer_until && room.read_through === null) {
        requireBus(false, "The token has moved on: this round was skipped while you were busy. Wait for your next turn.");
      }
      if (outcome === "ignore_me") {
        this.requireCurrentRead(room, receipt);
        this.run("UPDATE member SET ignored_revision=? WHERE room_id=? AND position=?",
          room.high_water, room.id, member.position);
        // A valid receipt acknowledges everything the wake delivered up to the
        // current revision, so the read position moves with it: the next delta
        // must not replay messages this member already answered. Delivery alone
        // never moves it — only a commit that passed the read check does.
        if (room.high_water > member.read_floor) {
          this.run("UPDATE member SET read_floor=? WHERE room_id=? AND position=?",
            room.high_water, room.id, member.position);
        }
      }
      const seq = this.finishWithoutSpeech(room, member, outcome);
      this.recordCommit(room, session, turn, digest, seq);
      // A direct commit proves the holder can respond mid-work.
      this.run("UPDATE member SET steer_since=0, steer_delivered=0, round_since=0, steer_attempt=0 WHERE room_id=? AND position=?",
        room.id, member.position);
      return { accepted: seq, kind: outcome, ...this.inspect(room.id, session) };
    });
  }

  // A turn is only charged against the wake budget when this round actually
  // asked the member for a response (a wake was claimed or a steer was
  // registered) and the member failed to complete it. Passive skips — still
  // busy from an earlier spell, a parked budget, a pre-dispatch availability
  // handoff — leave the streak exactly as it is. One attempt is charged at
  // most once: wake_charged_turn remembers the turn of the latest charge.
  finishWithoutSpeech(room, member, outcome) {
    // The round's execution marker dies with the round: a failure arriving
    // after this settlement can no longer be matched to anything. Only a
    // steer registered for this very turn counts as an attempt: a window
    // that settles after the room moved on is passive, and the settled
    // execution keeps its steer_since so it is never steered again.
    const attempted = room.wake_attempts > 0
      || (member.steer_since > 0 && member.steer_turn === room.turn);
    this.run("UPDATE member SET round_since=0, steer_attempt=0 WHERE room_id=? AND position=?",
      room.id, member.position);
    // The steer window belongs to this turn's holder; once the turn settles
    // the window must not leak into the next holder's registration.
    if (room.steer_until > 0) this.run("UPDATE room SET steer_until=0 WHERE id=?", room.id);
    if ((outcome === "busy" || outcome === "timeout") && attempted
      && member.wake_charged_turn !== room.turn) {
      const streak = member.wake_streak_revision === room.high_water ? member.wake_streak + 1 : 1;
      this.run("UPDATE member SET wake_streak=?, wake_streak_revision=?, wake_charged_turn=? WHERE room_id=? AND position=?",
        streak, room.high_water, room.turn, room.id, member.position);
    } else if (outcome !== "busy" && outcome !== "timeout" && member.wake_streak !== 0) {
      this.run("UPDATE member SET wake_streak=0, wake_streak_revision=0, wake_charged_turn=0 WHERE room_id=? AND position=?",
        room.id, member.position);
    }
    const seq = this.append(room.id, room.turn, outcome, member.name);
    this.advance(room, outcome);
    return seq;
  }

  // Whether this member's wake budget is spent for the room's current
  // revision: its turns are skipped without a wake until something moves.
  wakeBudgetSpent(room, member) {
    return member.wake_streak_revision === room.high_water && member.wake_streak >= wakeRetryLimit;
  }

  advance(room, outcome) {
    const members = this.members(room.id).filter((member) => member.live === 1);
    const rotating = room.host_spectates ? members.filter((member) => member.position > 0) : members;
    // Defense in depth: every entry into a rotating discussion keeps at least
    // two rotating members. If any future path shrinks the roster mid-turn,
    // park the room instead of spinning a one-person discussion.
    if (rotating.length < 2) {
      this.sleep(room, "last_member");
      return;
    }
    const left = room.turns_left - Number(outcome !== "busy" && outcome !== "unavailable"
      && outcome !== "already_ignored" && outcome !== "left");
    // A speech has just advanced high_water beyond every existing vote.
    const unanimous = outcome !== "speech" && rotating.every((member) => member.ignored_revision === room.high_water);
    if (unanimous || left === 0) {
      const reason = unanimous ? "all_ignored" : "round_limit";
      this.append(room.id, room.turn, "converged", null, reason);
      this.sleep(room, reason);
      return;
    }
    const index = rotating.findIndex((candidate) => candidate.position === room.position);
    // A departed holder is no longer in the pool: hand the token to the first
    // seated member after its old seat, wrapping to the pool start.
    const next = index >= 0
      ? rotating[(index + 1) % rotating.length]
      : (rotating.find((candidate) => candidate.position > room.position) ?? rotating[0]);
    const blocked = outcome === "speech" ? [] : this.blockedSweep(room, members);
    if (blocked.length === 0) {
      this.enter(room, "discussion", next?.position, left);
      return;
    }
    this.append(room.id, room.turn, "waiting", null, "participants_busy");
    this.enter(room, "waiting", next?.position, left, "participants_busy");
    const retryAt = Math.min(this.nextParkedCheck(blocked), this.now() + 250);
    this.run("UPDATE room SET blocked_sessions=?, wake_at=? WHERE id=?",
      JSON.stringify(blocked.map((member) => member.session_id)), retryAt, room.id);
  }

  blockedSweep(room, members) {
    const rotating = members.length - Number(room.host_spectates);
    const events = this.all(`SELECT kind,author FROM event WHERE room_id=? AND kind IN
      ('busy','ignore_me','already_ignored','pass','timeout','unavailable','operator_skip','topic','speech',
      'waiting','resumed','paused','vote_retracted')
      ORDER BY seq DESC LIMIT ?`, room.id, rotating);
    if (events.length !== rotating || events.some(({ kind }) => !blockedOutcomes.has(kind))) return [];
    // Unavailable members block like busy ones: probing them at a low rate is
    // far cheaper than skipping their turn and burning the round budget.
    const blocked = new Set(events
      .filter((event) => event.kind === "busy" || event.kind === "unavailable")
      .map((event) => event.author));
    return members.filter((member) => blocked.has(member.name));
  }

  nextParkedCheck(members) {
    const now = this.now();
    return Math.min(now + parkedRecheckMs, ...members.map((member) => member.busy_until).filter((until) => until > now));
  }

  parkedMembers(id, expectedTurn) {
    const room = this.room(id);
    if (room.phase !== "waiting" || room.turn !== expectedTurn) return [];
    const blocked = new Set(JSON.parse(room.blocked_sessions));
    return this.members(id).filter((member) => blocked.has(member.session_id) && member.live === 1);
  }

  isParked(session) {
    const waiting = this.all("SELECT blocked_sessions FROM room WHERE phase='waiting' AND blocked_sessions IS NOT NULL");
    return waiting.some((row) => JSON.parse(row.blocked_sessions).includes(session));
  }

  recheckParked(id, expectedTurn, readySession, snapshotSince) {
    return this.write(() => {
      const members = this.parkedMembers(id, expectedTurn);
      if (!members.length) return false;
      const ready = members.find((member) => member.session_id === readySession
        && member.busy_until <= this.now() && member.interrupted_since === 0
        // The snapshot must not predate the shared execution record: a stale
        // idle snapshot never releases a wait the newer execution still owns.
        && !(snapshotSince !== undefined && snapshotSince < member.last_execution));
      if (!ready) {
        if (readySession === undefined) this.run("UPDATE room SET wake_at=? WHERE id=?", this.nextParkedCheck(members), id);
        return false;
      }
      const room = this.room(id);
      this.append(id, room.turn, "resumed", ready.name, "participant_available");
      this.resumeRotation(room, room.position);
      return true;
    });
  }

  sleep(room, reason) {
    this.append(room.id, room.turn, "sleep", null, reason);
    this.enter(room, "sleeping", 0, 0, reason);
  }

  undermanned(room) {
    const seated = this.liveMembers(room.id);
    const rotating = room.host_spectates ? seated.filter((candidate) => candidate.position > 0) : seated;
    return rotating.length < 2;
  }

  // The pool a discussion token may ever rest on: everyone, minus the
  // spectating host when it does not rotate. Every seat recalculation must go
  // through this so a host seat is never handed a speaking token.
  rotatingPool(room) {
    const live = this.liveMembers(room.id);
    return room.host_spectates ? live.filter((candidate) => candidate.position > 0) : live;
  }

  // Every path that can re-enter an active rotation must park the room when
  // fewer than two rotating members remain: a one-person discussion spins
  // forever, and an empty one crashes the seat update.
  resumeRotation(room, position) {
    if (this.undermanned(room)) {
      this.sleep(room, "last_member");
      return;
    }
    this.enter(room, "discussion", position, room.turns_left);
  }

  releaseWait(room) {
    if (room.phase === "paused") {
      this.run("UPDATE room SET paused_from=?, blocked_sessions=NULL WHERE id=?",
        JSON.stringify({ phase: "discussion", reason: null }), room.id);
    } else {
      this.resumeRotation(room, room.position);
    }
  }

  post(session, { room: id, text }) {
    return this.write(() => {
      const member = this.membership(session, id);
      const room = this.room(member.room_id);
      return this.offTurnSay(room, member, session, text, true);
    });
  }

  availability(session, { room: id, busySeconds, reconsider }) {
    return this.write(() => {
      const member = this.membership(session, id);
      requireBus(member.live, "You have left this room. Leave its archive alone and start a new discussion instead.");
      const room = this.room(member.room_id);
      const priorPhase = room.paused_from ? JSON.parse(room.paused_from).phase : room.phase;
      if (reconsider) {
        requireBus(priorPhase === "discussion" || priorPhase === "waiting", "Votes can be withdrawn while a discussion is in progress.");
      }
      const hasCurrentVote = member.ignored_revision === room.high_water;
      const withdrewVote = reconsider && hasCurrentVote;
      const busyUntil = busySeconds === undefined ? member.busy_until : busySeconds === 0 ? 0 : this.now() + busySeconds * 1000;
      // Reconsidering is the explicit resume that re-arms a parked member's
      // wake budget for the current revision.
      this.run("UPDATE member SET busy_until=?, ignored_revision=?, wake_streak=?, wake_streak_revision=? WHERE room_id=? AND position=?",
        busyUntil, reconsider ? null : member.ignored_revision,
        reconsider ? 0 : member.wake_streak, reconsider ? 0 : member.wake_streak_revision,
        member.room_id, member.position);
      if (withdrewVote) this.append(room.id, room.turn, "vote_retracted", member.name);
      if (busyUntil > this.now() && room.position === member.position && activePhase(room.phase)
        && !(room.phase === "discussion" && hasCurrentVote && !withdrewVote)) {
        // The handoff charges only when the member was actually asked this
        // round and is deferring from within its wake; a pre-dispatch mark
        // stays passive.
        this.finishWithoutSpeech(room, member, this.now() >= room.deadline ? "timeout" : "busy");
      }
      if (withdrewVote && priorPhase === "waiting") this.releaseWait(room);
      else if (room.phase === "waiting") this.run("UPDATE room SET wake_at=? WHERE id=?", this.now(), room.id);
      return this.inspect(member.room_id, session);
    });
  }

  control(session, { room: id, action, turn }) {
    return this.write(() => {
      const member = this.membership(session, id);
      requireBus(member.position === 0, "Only the opening session can control this discussion.");
      const room = this.room(member.room_id);
      if (turn !== undefined) requireBus(turn === room.turn, "The room has moved to a different turn.");
      if (action === "pause") {
        if (room.phase === "paused") return this.inspect(room.id, session);
        requireBus(activePhase(room.phase) || room.phase === "waiting", "Only an active or waiting room can pause.");
        const paused = { phase: room.phase, reason: room.reason };
        this.append(room.id, room.turn, "paused", member.name);
        this.enter(room, "paused", room.position, room.turns_left, "owner_paused");
        this.run("UPDATE room SET paused_from=?, blocked_sessions=? WHERE id=?",
          JSON.stringify(paused), room.blocked_sessions, room.id);
      } else if (action === "resume") {
        if (room.phase === "start_failed") {
          this.append(room.id, room.turn, "start_retried", member.name);
          this.run(`UPDATE room SET phase='starting', reason='provisioning', wake_at=?, start_limit=?, start_error=NULL WHERE id=?`,
            this.now(), room.wake_attempts + startAttemptLimit, room.id);
          return this.inspect(room.id, session);
        }
        requireBus(room.phase === "paused" || room.phase === "waiting", "The room is not paused or waiting.");
        const prior = room.paused_from ? JSON.parse(room.paused_from) : { phase: "discussion", reason: null };
        this.append(room.id, room.turn, "resumed", member.name, "owner_requested");
        if (prior.phase === "discussion") {
          this.resumeRotation(room, room.position);
        } else if (prior.phase === "waiting") {
          if (this.undermanned(room)) this.sleep(room, "last_member");
          else {
            this.enter(room, prior.phase, room.position, room.turns_left, prior.reason);
            this.run("UPDATE room SET blocked_sessions=? WHERE id=?", room.blocked_sessions, room.id);
          }
        } else {
          this.enter(room, prior.phase, room.position, room.turns_left, prior.reason);
        }
      } else {
        requireBus(action === "skip" && turn !== undefined && activePhase(room.phase),
          "Skipping requires the exact turn of an active room.");
        const holder = this.get("SELECT * FROM member WHERE room_id=? AND position=?", room.id, room.position);
        // A position pointing past the roster must not throw mid-skip: report
        // the room state instead of skipping nobody. Bun returns null (not
        // undefined) for a missing row, so check both.
        requireBus(holder != null, "The room points at a departed seat and cannot skip; mybuddies_close the room and start a new discussion.");
        this.finishWithoutSpeech(room, holder, "operator_skip");
      }
      return this.inspect(room.id, session);
    });
  }

  archive(session, id) {
    return this.write(() => {
      const member = this.membership(session, id);
      requireBus(member.position === 0, "Only the room host can close this discussion. Use mybuddies_leave to exit instead.");
      const room = this.room(member.room_id);
      if (room.phase !== "closed") {
        this.append(room.id, room.turn, "closed", member.name);
        this.enter(room, "closed", 0, 0, "owner_closed");
        this.run("UPDATE member SET live=0 WHERE room_id=?", room.id);
      }
      return this.inspect(room.id, session);
    });
  }

  leave(session, id) {
    return this.write(() => {
      const member = this.membership(session, id);
      const room = this.room(member.room_id);
      requireBus(room.phase !== "closed", "This room is archived.");
      // Repeats are a no-op: the seat is already released and the departure was
      // already recorded and announced.
      if (member.live !== 1) {
        return { ...this.inspect(room.id, session), departed: false, undermanned: this.undermanned(room) };
      }
      const currentRoom = this.departSeat(room, member);
      return {
        ...this.inspect(currentRoom.id, session),
        departed: true,
        undermanned: this.undermanned(currentRoom),
      };
    });
  }

  // The full departure transition, shared by the explicit leave and the
  // automatic expired-unavailable departure: holder handoff, host-seat
  // handover or closure, wait-list filtering, seat repair and undermanned
  // parking all happen here, so both paths behave identically.
  departSeat(room, member) {
    const successor = member.position === 0
      ? this.members(room.id).filter((candidate) => candidate.live === 1 && candidate.position > 0)
        .sort((a, b) => a.position - b.position)[0]
      : null;
    // Mark the seat empty first: every transition below must see the room
    // without the departing member (rotations, unanimity, blockers).
    this.run("UPDATE member SET live=0 WHERE room_id=? AND position=?", room.id, member.position);
    // A holder leaving hands the token off before the seat changes, even past
    // its deadline: the room must never point at a departed seat.
    if (activePhase(room.phase) && room.position === member.position) {
      this.finishWithoutSpeech(room, member, "left");
      room = this.room(room.id);
    } else {
      this.append(room.id, room.turn, "left", member.name);
    }
    // A paused room may still point at the departed holder; move the seat
    // within the rotation pool only.
    if (room.phase === "paused" && room.position === member.position) {
      const pool = this.rotatingPool(room)
        .filter((candidate) => candidate.position !== member.position);
      const next = pool.find((candidate) => candidate.position > member.position) ?? pool[0];
      this.run("UPDATE room SET position=? WHERE id=?", next?.position ?? 0, room.id);
    }
    if (member.position === 0) {
      if (successor) {
        // The opener leaving hands the host seat to the next live member. A
        // spectating host seat is handed over as a participating seat, so the
        // rotation pool keeps every remaining member.
        this.append(room.id, room.turn, "owner_left", member.name, successor.name);
        const old = successor.position;
        this.run("UPDATE member SET position=-1 WHERE room_id=? AND position=0", room.id);
        this.run("UPDATE member SET position=0 WHERE room_id=? AND position=?", room.id, old);
        this.run("UPDATE member SET position=?, live=0 WHERE room_id=? AND position=-1", old, room.id);
        this.run("UPDATE room SET host_spectates=0 WHERE id=?", room.id);
        // Keep the current holder seat pointed at the same member across the
        // swap. A sleeping seat has no holder; keep it on the host seat.
        const current = this.room(room.id);
        if (current.phase === "sleeping") {
          this.run("UPDATE room SET position=0 WHERE id=?", room.id);
        } else if (current.position === 0) this.run("UPDATE room SET position=? WHERE id=?", old, room.id);
        else if (current.position === old) this.run("UPDATE room SET position=0 WHERE id=?", room.id);
      } else {
        this.append(room.id, room.turn, "closed", member.name);
        this.enter(room, "closed", 0, 0, "owner_closed");
        this.run("UPDATE member SET live=0 WHERE room_id=?", room.id);
      }
    }
    // A room must not keep waiting for a member who just left, even across a pause.
    const priorWaiting = room.phase === "waiting"
      || (room.phase === "paused" && (JSON.parse(room.paused_from ?? '{"phase":"discussion"}').phase === "waiting"));
    if (priorWaiting && room.blocked_sessions !== null) {
      const blocked = JSON.parse(room.blocked_sessions).filter((session) => session !== member.session_id);
      if (blocked.length === 0) {
        if (room.phase === "waiting") {
          const pool = this.rotatingPool(room);
          const index = pool.findIndex((candidate) => candidate.position >= room.position);
          const next = (index >= 0 ? pool[index] : pool[0])?.position ?? 0;
          this.resumeRotation(room, next);
          room = this.room(room.id);
        } else {
          this.run("UPDATE room SET paused_from=?, blocked_sessions=NULL WHERE id=?",
            JSON.stringify({ phase: "discussion", reason: null }), room.id);
        }
      } else {
        this.run("UPDATE room SET blocked_sessions=?, wake_at=? WHERE id=?",
          JSON.stringify(blocked), this.now(), room.id);
      }
    }
    // Defense in depth: an empty room closes itself.
    if (room.phase !== "closed") {
      const { remaining } = this.get("SELECT COUNT(*) AS remaining FROM member WHERE room_id=? AND live=1", room.id);
      if (remaining === 0) {
        this.append(room.id, room.turn, "closed", member.name);
        this.enter(room, "closed", 0, 0, "owner_closed");
        room = this.room(room.id);
      }
    }
    // A room's seat must always point at a seated member, or the scheduler
    // finds nothing to run even when the wait can resolve.
    let currentRoom = this.room(room.id);
    if (currentRoom.phase === "waiting" || activePhase(currentRoom.phase)) {
      const seated = this.members(currentRoom.id).some((candidate) =>
        candidate.position === currentRoom.position && candidate.live === 1);
      if (!seated) {
        const pool = this.rotatingPool(currentRoom);
        const index = pool.findIndex((candidate) => candidate.position >= currentRoom.position);
        const next = (index >= 0 ? pool[index] : pool[0])?.position ?? 0;
        this.run("UPDATE room SET position=? WHERE id=?", next, currentRoom.id);
      }
    }
    // A single remaining rotating member has nobody to rotate with: park the
    // room asleep instead of spinning a one-person discussion or waiting
    // forever. A sleeping room that loses enough members re-parks under
    // last_member so the remaining member gets the updated (distinct) notice.
    currentRoom = this.room(room.id);
    if (this.undermanned(currentRoom)
      && (currentRoom.phase === "discussion" || currentRoom.phase === "waiting"
        || (currentRoom.phase === "sleeping" && currentRoom.reason !== "last_member"))) {
      this.sleep(currentRoom, "last_member");
      currentRoom = this.room(room.id);
    }
    return currentRoom;
  }

  prune(id, { dryRun = false } = {}) {
    return this.write(() => {
      const room = this.room(id);
      requireBus(room.phase === "closed", "Only an archived room can be pruned.");
      const { members } = this.get("SELECT COUNT(*) AS members FROM member WHERE room_id=?", id);
      const { events } = this.get("SELECT COUNT(*) AS events FROM event WHERE room_id=?", id);
      if (dryRun) return { room: id, members, events };
      this.run("DELETE FROM turn_commit WHERE room_id=?", id);
      this.run("DELETE FROM event WHERE room_id=?", id);
      this.run("DELETE FROM member WHERE room_id=?", id);
      this.run("DELETE FROM room WHERE id=?", id);
      return { room: id, members, events };
    });
  }

  projectPath() {
    try {
      return this.get("SELECT value FROM meta WHERE key='project'")?.value ?? null;
    } catch {
      return null;
    }
  }

  invite(fromSession, fromName, toSession, topic) {
    return this.write(() => {
      // Refresh an existing queued note (pending or already claimed): the new
      // text replaces the old one under a new revision, while the claim's state
      // is left untouched so the in-flight snapshot cannot mark the refreshed
      // text delivered.
      const existing = this.get(`SELECT id FROM invitation WHERE from_session=? AND to_session=?
        AND (state='pending' OR state LIKE 'claimed:%')`, fromSession, toSession);
      if (existing) {
        this.run("UPDATE invitation SET topic=?, from_name=?, created_at=?, revision=revision+1 WHERE id=?",
          topic, fromName, this.now(), existing.id);
        return existing.id;
      }
      const id = randomUUID();
      this.run(`INSERT INTO invitation (id, from_session, from_name, to_session, topic, created_at, state)
        VALUES (?,?,?,?,?,?,'pending')`, id, fromSession, fromName, toSession, topic, this.now());
      return id;
    });
  }

  pendingInvitations(session) {
    return this.all(`SELECT id, from_session, from_name, to_session, topic, created_at, revision FROM invitation
      WHERE to_session=? AND state='pending' ORDER BY created_at`, session);
  }

  pendingInvitationsAll() {
    // Recover claims whose delivery never finished (crash or unload): a claim
    // older than a minute is stale and returns to pending. Legacy 'delivering'
    // states from versions without a lease token are stale by definition and
    // never match a current claim, so they are swept back as well. The sweep
    // only writes when something actually qualifies, so the per-tick call
    // stays read-only in the steady state.
    const cutoff = this.now() - 60_000;
    const stale = this.get(`SELECT COUNT(*) AS c FROM invitation WHERE state='delivering'
      OR (state LIKE 'delivering:%' AND CAST(substr(state, 12) AS INTEGER) < ?)
      OR (state LIKE 'claimed:%:%'
        AND CAST(substr(state, 9, instr(substr(state, 9), ':') - 1) AS INTEGER) < ?)`,
    cutoff, cutoff).c;
    if (stale > 0) {
      this.run(`UPDATE invitation SET state='pending' WHERE state='delivering'
        OR (state LIKE 'delivering:%' AND CAST(substr(state, 12) AS INTEGER) < ?)
        OR (state LIKE 'claimed:%:%'
          AND CAST(substr(state, 9, instr(substr(state, 9), ':') - 1) AS INTEGER) < ?)`,
      cutoff, cutoff);
    }
    return this.all(`SELECT id, from_session, from_name, to_session, topic, created_at, revision FROM invitation
      WHERE state='pending' ORDER BY created_at`);
  }

  markInvitationDelivered(id, token, revision, topic, fromName) {
    return this.write(() => {
      // Only the claimed snapshot may confirm. The revision guards refreshes
      // from this version, and the topic/name comparison additionally catches
      // refreshes written by older builds that never bump the revision — the
      // hot-upgrade window must not let the old text mark the new one delivered.
      const row = this.get(`SELECT revision, topic, from_name FROM invitation WHERE id=? AND state LIKE 'claimed:%:' || ?`,
        id, token);
      if (!row) return;
      if (row.revision === revision && row.topic === topic && row.from_name === fromName) {
        this.run("UPDATE invitation SET state='delivered', delivered_at=? WHERE id=?", this.now(), id);
      } else {
        this.run("UPDATE invitation SET state='pending' WHERE id=?", id);
      }
    });
  }

  claimInvitation(id) {
    return this.write(() => {
      const token = randomUUID();
      const result = this.run(`UPDATE invitation SET state=? WHERE id=? AND (state='pending'
        OR (state LIKE 'claimed:%:%'
          AND CAST(substr(state, 9, instr(substr(state, 9), ':') - 1) AS INTEGER) < ?))`,
      `claimed:${this.now()}:${token}`, id, this.now() - 60_000);
      if (result.changes !== 1) return null;
      return {
        token,
        invitation: this.get(`SELECT id, from_session, from_name, to_session, topic, created_at, revision
          FROM invitation WHERE id=?`, id),
      };
    });
  }

  cancelInvitation(id) {
    return this.write(() => {
      // Retire the note as delivered so the prune sweep can remove it; there is
      // no session left that could ever receive it.
      this.run("UPDATE invitation SET state='delivered', delivered_at=? WHERE id=? AND state='pending'",
        this.now(), id);
    });
  }

  releaseInvitation(id, token) {
    return this.write(() => {
      this.run("UPDATE invitation SET state='pending' WHERE id=? AND state LIKE 'claimed:%:' || ?", id, token);
    });
  }

  closedRooms() {
    return this.all(`SELECT room.id, room.created_at,
      (SELECT MAX(time) FROM event e WHERE e.room_id = room.id AND e.kind='closed') AS closed_at,
      (SELECT COUNT(*) FROM event e WHERE e.room_id = room.id) AS events
      FROM room WHERE room.phase='closed' ORDER BY room.created_at`);
  }

  pruneClosed(before, { dryRun = false } = {}) {
    return this.write(() => {
      const rooms = this.closedRooms().filter((room) => before === undefined
        || (room.closed_at ?? room.created_at) < before);
      const noteFilter = before === undefined
        ? "state='delivered'"
        : "state='delivered' AND delivered_at IS NOT NULL AND delivered_at < ?";
      const noteArgs = before === undefined ? [] : [before];
      const { invitations } = this.get(`SELECT COUNT(*) AS invitations FROM invitation WHERE ${noteFilter}`, ...noteArgs);
      if (dryRun) {
        return {
          rooms: rooms.length,
          events: rooms.reduce((sum, room) => sum + room.events, 0),
          invitations,
        };
      }
      for (const room of rooms) {
        this.run("DELETE FROM turn_commit WHERE room_id=?", room.id);
        this.run("DELETE FROM event WHERE room_id=?", room.id);
        this.run("DELETE FROM member WHERE room_id=?", room.id);
        this.run("DELETE FROM room WHERE id=?", room.id);
      }
      this.run(`DELETE FROM invitation WHERE ${noteFilter}`, ...noteArgs);
      return {
        rooms: rooms.length,
        events: rooms.reduce((sum, room) => sum + room.events, 0),
        invitations,
      };
    });
  }

  schedule() {
    const now = this.now();
    const starting = this.all(`SELECT r.id, r.turn, r.phase, r.deadline, r.blocked_sessions,
      '' AS session_id, '' AS name, NULL AS agent, 0 AS busy_until, 0 AS repeat_vote,
      max(r.wake_at, r.wake_lease_until) AS ready_at
      FROM room r WHERE r.phase='starting'`);
    const rotating = this.all(`SELECT r.id, r.turn, r.phase, r.deadline, r.blocked_sessions,
        m.session_id, m.name, m.agent, m.busy_until,
        (r.phase='discussion' AND m.ignored_revision IS r.high_water) AS repeat_vote,
        CASE
          WHEN r.phase='waiting' THEN r.wake_at
          WHEN r.phase='discussion' AND m.ignored_revision=r.high_water THEN ?
          WHEN m.busy_until > ? THEN min(r.deadline, ?)
          WHEN r.wake_claimed=0 AND r.read_through IS NULL
            THEN min(r.deadline, max(r.wake_at, r.wake_lease_until))
          ELSE r.deadline
        END AS ready_at
      FROM room r JOIN member m ON r.id=m.room_id AND r.position=m.position
      WHERE r.phase IN ('discussion','waiting') AND m.live=1`, now, now, now);
    return [...starting, ...rotating];
  }

  // Whether a turn that was actually asked for has been held past the absolute
  // long-thought cap: from then on the token moves on whatever any probe says.
  longThoughtCapReached(room, now) {
    return now >= room.deadline
      && (room.wake_claimed === 1 || room.read_through !== null)
      && now - room.deadline > longThoughtCapMs;
  }

  dispatch(id, expectedTurn, state, { retryable = false, busySince, includeDelta = false, openingGrace = false, snapshotSince } = {}) {
    return this.write(() => {
      const room = this.room(id);
      if (room.turn !== expectedTurn || !activePhase(room.phase)) return null;
      const member = this.get("SELECT * FROM member WHERE room_id=? AND position=?", id, room.position);
      const now = this.now();
      // A snapshot older than the shared execution record is stale: it decides
      // nothing about the member's state — a lagging idle snapshot can neither
      // settle an open steer window nor hand the token on. The room's own
      // timers still run, or a permanently stale probe could park the room
      // forever: an unread steer window that expired, the absolute cap on a
      // turn that was asked for, and the ordinary deadline of a turn nobody
      // ever asked for (forfeited passively, without inferring idleness).
      if (snapshotSince !== undefined && snapshotSince < member.last_execution) {
        const steerExpired = member.steer_since > 0 && member.steer_turn === room.turn
          && room.steer_until > 0 && room.read_through === null && now >= room.steer_until;
        const asked = room.wake_claimed === 1 || room.read_through !== null;
        if (steerExpired || this.longThoughtCapReached(room, now) || (!asked && now >= room.deadline)) {
          this.finishWithoutSpeech(room, member, "busy");
        }
        return null;
      }
      // A session that left the project and came back resets its absence
      // timer: only a fresh absence may count toward the automatic departure.
      if (member.unavailable_since > 0
        && (state === "idle" || state === "busy")) {
        this.run("UPDATE member SET unavailable_since=0 WHERE room_id=? AND position=?",
          room.id, member.position);
      }
      if (room.phase === "discussion" && member.ignored_revision === room.high_water) {
        this.finishWithoutSpeech(room, member, "already_ignored");
        return null;
      }
      // The wake budget is spent for this revision: skip the turn without a
      // model wake. The skip is passive — no attempt is charged, and the
      // park persists until the revision moves or the member reconsiders.
      if (this.wakeBudgetSpent(room, member)) {
        this.finishWithoutSpeech(room, member, "busy");
        return null;
      }
      // A session the user explicitly stopped is never woken or steered, no
      // matter what the host reports: the round ends here until a new
      // execution starts for it.
      if (member.interrupted_since > 0) {
        this.finishWithoutSpeech(room, member, "busy");
        return null;
      }
      // The steer window settles before anything else. Once it expires unread
      // the turn is forfeited no matter the session's state. While it is open:
      // - same busy execution: wait, or resend the bodyless notice (stable id);
      // - a new busy execution: fall through to the busy branch for a fresh
      //   chance under the original deadline;
      // - idle with the notice enqueued: give the host a chance to continue
      //   the inbox (OpenCode does this naturally), never resume it ourselves;
      // - idle without an enqueued notice, or archived/unavailable: forfeit
      //   conservatively — a user-stopped session must never be restarted;
      // - unknown: re-check inside the window.
      if (member.steer_since > 0 && member.steer_turn === room.turn
        && room.steer_until > 0 && room.read_through === null) {
        if (now >= room.steer_until) {
          this.finishWithoutSpeech(room, member, "busy");
          return null;
        }
        if (state === "busy" && member.steer_since === busySince) {
          // Confirmed enqueued: wait silently for the read. Explicitly
          // rejected: no point retrying this window either. Only an unknown
          // outcome is resent under its stable id (the host dedupes).
          if (member.steer_delivered !== 0) return { waitUntil: room.steer_until };
          return { steer: true, waitUntil: room.steer_until };
        }
        if (state !== "busy") {
          if (state === "idle" && member.steer_delivered === 1) {
            return { waitUntil: room.steer_until };
          }
          if (state === "unknown") {
            return { waitUntil: Math.min(room.steer_until, now + recheckMs) };
          }
          this.finishWithoutSpeech(room, member, "busy");
          return null;
        }
        // A new busy execution falls through to the busy branch below.
      }
      if (now >= room.deadline || member.busy_until > now) {
        // A holder still executing past its deadline is deep in thought, not
        // silent: wait for its execution to settle so its speech stays valid.
        // The hold applies only to a round this session was actually woken for,
        // and only within a hard cap so a stuck call cannot park the room.
        if (state === "busy" && member.busy_until <= now && busySince !== undefined
          && (room.wake_claimed === 1 || room.read_through !== null)
          && now - room.deadline <= longThoughtCapMs) {
          return { waitUntil: now + recheckMs };
        }
        // No evidence either way on a turn this session was actually asked for:
        // recheck instead of expiring it just because this instance never saw
        // the execution event. Past the cap the token moves on regardless.
        if (state === "unknown" && (room.wake_claimed === 1 || room.read_through !== null)
          && now - room.deadline <= longThoughtCapMs) {
          return { waitUntil: now + recheckMs };
        }
        const kind = state === "busy" || state === "unknown" || member.busy_until > now ? "busy" : "timeout";
        // A still-busy member skipped before its deadline was never asked
        // this round, so the settlement is passive unless a wake or steer
        // attempt was actually recorded for it.
        this.finishWithoutSpeech(room, member, kind);
        return null;
      }
      if (state === "unknown") return { waitUntil: this.now() + 1000 };
      if (state === "expire" || room.wake_claimed || room.read_through !== null
        || now < Math.max(room.wake_at, room.wake_lease_until)) return null;

      // A retry can see the execution started by its own earlier admission. The
      // busy work may be this very wake (a crash replay) or unrelated tasks:
      // either way the wake itself must not be re-queued, and no confirmation is
      // owed. The session advancing the turn on its own proves the wake landed;
      // otherwise the sweep retries once it settles.
      const retry = retryable && room.wake_attempts > 0;
      if (state === "busy" && retry) {
        return { waitUntil: Math.min(room.deadline, now + recheckMs) };
      }
      if (state === "busy" && !retry) {
        // The opening session started this execution before the room existed; it is
        // about to make its opening speech, not doing independent work. Wait for the
        // execution to settle instead of skipping the turn. Hosts without a busy
        // timestamp (OpenCode 1) declare openingGrace to get the same wait.
        const openingOwner = room.turn === 1 && member.position === 0
          && ((busySince !== undefined && busySince <= room.created_at) || openingGrace);
        if (openingOwner) return { waitUntil: now + recheckMs };
        // A room just resumed from a wait: the holder was idle a moment ago and may
        // be running a short task before responding. Wait for it to settle instead
        // of skipping the turn and losing the wake window again. The grace is
        // bounded: only the immediately preceding turn's resume counts, and only
        // within a short window after it.
        const recentResumed = this.get(`SELECT time, turn FROM event WHERE room_id=? AND kind='resumed'
          ORDER BY seq DESC LIMIT 1`, room.id);
        if (recentResumed && busySince !== undefined
          && recentResumed.turn === room.turn - 1
          && now - recentResumed.time <= resumedGraceMs
          && busySince >= recentResumed.time) {
          return { waitUntil: now + recheckMs };
        }
        const recent = this.get(`SELECT time FROM event WHERE room_id=? AND author=?
          AND kind IN ('speech','pass','ignore_me') AND time>=?
          ORDER BY seq DESC LIMIT 1`, room.id, member.name, busySince ?? now - speakerGraceMs);
        if (recent) {
          const waitUntil = (busySince === undefined ? recent.time : room.wake_at) + speakerGraceMs;
          if (waitUntil > now) return { waitUntil };
        }
      }
      if (state === "busy" && !retry) {
        // A busy holder gets one bounded chance to pick the token up from within
        // its running work. The window closes once at the earlier of the turn
        // deadline and the 3-minute grace, survives restarts, and is never
        // extended: reading, waiting and resending all use the same deadline.
        if (busySince !== undefined && room.read_through === null) {
          // A snapshot whose execution predates the shared monotonic record is
          // stale: it can never re-register the round, overwrite the marker or
          // send a second notice — the newer execution keeps its steer.
          if (member.last_execution > busySince) return null;
          // Each execution gets exactly one bounded chance. Delivery states:
          // 0 = outcome unknown, 1 = confirmed enqueued, 2 = explicitly
          // rejected. Only a confirmed notice counts as spent; an unknown
          // outcome is also spent conservatively once the window closes
          // (resending a fresh notice would risk a duplicate the host may
          // have kept), while an explicit rejection keeps the chance unused.
          // (The still-open window never reaches this branch: the settlement
          // block above already handles the same execution while it is open.)
          if (member.steer_since === busySince) {
            // Window settled.
            if (member.steer_delivered !== 2) {
              this.finishWithoutSpeech(room, member, "busy");
              return null;
            }
            // Explicitly rejected: a later round reopens the window.
          }
          const until = member.steer_since === busySince
            ? Math.min(room.deadline, now + busySteerWindowMs)
            : (room.steer_until > 0 ? room.steer_until : Math.min(room.deadline, now + busySteerWindowMs));
          if (room.steer_until === 0) {
            this.run("UPDATE room SET steer_until=? WHERE id=?", until, id);
          }
          this.run("UPDATE member SET steer_since=?, steer_delivered=0, round_since=?, steer_attempt=0, steer_turn=? WHERE room_id=? AND position=?",
            busySince, busySince, room.turn, room.id, member.position);
          return { steer: true, waitUntil: until };
        }
        this.finishWithoutSpeech(room, member, "busy");
        return null;
      }
      if (state === "unavailable" || state === "deleted" || state === "archived") {
        // Start the absence timer when the session first leaves the project;
        // a later return resets it (see the dispatch preamble below).
        if (member.unavailable_since === 0) {
          this.run("UPDATE member SET unavailable_since=? WHERE room_id=? AND position=?",
            now, room.id, member.position);
        }
        this.finishWithoutSpeech(room, member, "unavailable");
        return null;
      }
      const attempt = room.wake_attempts + 1;
      const offer = includeDelta ? this.wakeOffer(room, member) : null;
      // The wake preview rides on the same snapshot as the claim: the runtime
      // must never look the snippet up later, or a speech committed by
      // another instance between the claim and the send would leak into the
      // old turn's notice.
      const snippet = this.recentSnippet(room.id);
      this.run("UPDATE room SET wake_claimed=?, wake_attempts=?, wake_lease_until=? WHERE id=?",
        retryable ? 0 : 1, attempt, retryable ? Math.min(room.deadline, now + wakeLeaseMs) : 0, id);
      return offer ? { attempt, offer, snippet } : { attempt, snippet };
    });
  }

  // Every probe claims its sequence from this single-row counter when it
  // starts: SQLite hands out a cross-instance monotonic order (write
  // transactions serialize), so two instances probing in the same millisecond
  // can never tie. The response submits under the same sequence and is
  // rejected if a newer probe has already been accepted.
  claimProbeSeq() {
    return this.write(() => this.get("UPDATE probe_seq SET seq = seq + 1 RETURNING seq").seq);
  }

  // The single transactional entry point for probe results: the seat, room
  // and turn are re-validated, a delayed response (older than the newest
  // accepted probe) is rejected outright, and only an accepted result may
  // change anything — the absence record, the wait release and the
  // expired-unavailable departure all commit inside this one transaction.
  // Returns what happened so the runtime can re-arm the scheduler only when
  // the room actually moved.
  applyProbe(session, roomId, turn, probeSeq, state, lastExecution) {
    const rejected = { accepted: false, departed: false, released: false };
    return this.write(() => {
      const member = this.get("SELECT * FROM member WHERE session_id=? AND live=1", session);
      if (!member || member.room_id !== roomId) return rejected;
      const room = this.room(roomId);
      if (room.turn !== turn) return rejected;
      if (!(probeSeq > member.probe_seq_at)) return rejected;
      this.run("UPDATE member SET probe_seq_at=? WHERE room_id=? AND position=?",
        probeSeq, member.room_id, member.position);
      if (state === "deleted") {
        // The session is gone: run the full departure transition (host
        // handover, wait-list filtering, seat repair, undermanned parking),
        // identical to an explicit leave.
        this.departSeat(room, member);
        return { accepted: true, departed: true, released: false };
      }
      if (state === "unavailable" || state === "archived") {
        // A session outside this project blocks the wait only during its
        // grace period; past it, the departure is re-validated and executed
        // in this same transaction so a return confirmed elsewhere can
        // never be undone.
        if (member.unavailable_since === 0) {
          this.run("UPDATE member SET unavailable_since=? WHERE room_id=? AND position=?",
            this.now(), member.room_id, member.position);
          return { accepted: true, departed: false, released: false };
        }
        const blocked = new Set(JSON.parse(room.blocked_sessions ?? "[]"));
        if (room.phase === "waiting" && blocked.has(member.session_id)
          && this.now() - member.unavailable_since >= unavailableGraceMs) {
          this.departSeat(room, member);
          return { accepted: true, departed: true, released: false };
        }
        return { accepted: true, departed: false, released: false };
      }
      if (state === "idle" || state === "busy") {
        // Reachable again, idle or mid-work: the absence timer starts over —
        // but only on a snapshot at least as fresh as the shared execution
        // record, so a stale idle response cannot wipe a newer absence.
        if (member.unavailable_since > 0
          && !(lastExecution !== undefined && lastExecution < member.last_execution)) {
          this.run("UPDATE member SET unavailable_since=0 WHERE room_id=? AND position=?",
            member.room_id, member.position);
        }
        if (state === "busy") return { accepted: true, departed: false, released: false };
        // Only a truly idle member releases the wait: unavailable, archived
        // and user-interrupted members keep blocking at the low probe rate
        // instead of spinning or waking a session the user just stopped.
        const blocked = new Set(JSON.parse(room.blocked_sessions ?? "[]"));
        const ready = room.phase === "waiting" && blocked.has(member.session_id)
          && member.busy_until <= this.now() && member.interrupted_since === 0
          && !this.wakeBudgetSpent(room, member)
          && !(lastExecution !== undefined && lastExecution < member.last_execution);
        if (ready) {
          this.append(room.id, room.turn, "resumed", member.name, "participant_available");
          this.resumeRotation(room, room.position);
          return { accepted: true, departed: false, released: true };
        }
        return { accepted: true, departed: false, released: false };
      }
      // Stopped probes and unknown states change nothing.
      return { accepted: true, departed: false, released: false };
    });
  }

  // Claims this delivery attempt transactionally: the counter says which
  // attempt of the current registration this send is, across reloads and
  // parallel instances. The claim re-validates everything the dispatch
  // decided on — a pause, a turn change, an expired window or a state another
  // instance already wrote makes the claim fail and no notice goes out.
  claimSteerAttempt(id, turn, sessionId, busySince) {
    return this.write(() => {
      const room = this.room(id);
      if (room.turn !== turn || !activePhase(room.phase)) return null;
      const member = this.get("SELECT * FROM member WHERE room_id=? AND session_id=?", id, sessionId);
      if (!member || member.position !== room.position) return null;
      if (member.steer_since !== busySince || member.steer_delivered !== 0) return null;
      // A newer execution recorded after the registration voids the claim:
      // the old notice must never reach an execution it does not belong to.
      if (busySince < member.last_execution) return null;
      if (room.steer_until === 0 || this.now() >= room.steer_until) return null;
      this.run("UPDATE member SET steer_attempt=steer_attempt+1 WHERE room_id=? AND session_id=? AND steer_since=?",
        id, sessionId, busySince);
      const row = this.get("SELECT steer_attempt AS attempt, steer_delivered AS delivered FROM member WHERE room_id=? AND session_id=?",
        id, sessionId);
      return row ?? null;
    });
  }

  steerDelivered(id, turn, sessionId, busySince, outcome = 1) {
    this.write(() => {
      // A receipt only confirms the delivery it belongs to: the room must still
      // be on the same turn and the member on the same notified execution.
      // outcome: 1 = confirmed enqueued, 2 = explicitly rejected by the host.
      const room = this.room(id);
      if (room.turn !== turn) return;
      if (outcome === 1) {
        this.run("UPDATE member SET steer_delivered=1 WHERE room_id=? AND session_id=? AND steer_since=?",
          id, sessionId, busySince);
        return;
      }
      // A rejection only counts as the host's verdict on the FIRST attempt of
      // this registration: it can neither overwrite a confirmation another
      // instance already wrote, nor reclassify a prior unknown outcome.
      this.run("UPDATE member SET steer_delivered=2 WHERE room_id=? AND session_id=? AND steer_since=?"
        + " AND steer_attempt=1 AND steer_delivered=0",
        id, sessionId, busySince);
    });
  }

  // The user explicitly stopped this session's execution. The stop is durable
  // and gates every wake path (rotation, resend, released waits) until a new
  // execution starts. If the session is the current holder — read or not —
  // the round ends immediately: the token is handed on by commitment, not by
  // how many pages were read. The caller must name the stopped execution: the
  // adapter drops the identity of every event older than the current
  // execution, so a defined identity proves this was a genuine stop of the
  // session's current execution — a stale round marker (an earlier execution)
  // never shields it.
  interruptSeat(session, busySince) {
    return this.write(() => {
      const member = this.get("SELECT * FROM member WHERE session_id=? AND live=1", session);
      if (!member) return false;
      // A delayed leftover that cannot name its execution neither ends the
      // round nor blocks the newer execution.
      if (busySince === undefined) return false;
      // Newer execution evidence — the shared monotonic record from host
      // snapshots, plus the bus's own steer markers — proves this interrupt
      // belongs to older work: it is ignored entirely, even when the event
      // arrived before the new execution's start event.
      if (member.last_execution > busySince) return false;
      if (member.steer_since > busySince || member.round_since > busySince) return false;
      this.run("UPDATE member SET interrupted_since=?, interrupted_execution=? WHERE room_id=? AND position=?",
        this.now(), busySince, member.room_id, member.position);
      const room = this.room(member.room_id);
      if (!activePhase(room.phase) || room.position !== member.position) return false;
      this.finishWithoutSpeech(room, member, "busy");
      return true;
    });
  }

  // A reliable start event settles three things in one transaction: the
  // shared execution record advances (whether or not the member holds the
  // token), the durable stop lifts only on evidence newer than the stopped
  // execution, and the round binds to the new work when the member holds it.
  executionStarted(session, since) {
    if (since === undefined) return false;
    return this.write(() => {
      const member = this.get("SELECT * FROM member WHERE session_id=? AND live=1", session);
      if (!member) return false;
      let changed = false;
      if (since > member.last_execution) {
        this.run("UPDATE member SET last_execution=? WHERE room_id=? AND position=?",
          since, member.room_id, member.position);
        changed = true;
      }
      // The stop lifts only when the start is verifiably newer than the
      // stopped execution. A stop migrated from v19 has no execution record:
      // it stays stopped and falls back to the arrival time as its lower
      // bound — only evidence newer than the stop itself counts.
      if (member.interrupted_since > 0
        && since > (member.interrupted_execution > 0 ? member.interrupted_execution : member.interrupted_since)) {
        this.run("UPDATE member SET interrupted_since=0, interrupted_execution=0 WHERE room_id=? AND position=?",
          member.room_id, member.position);
        changed = true;
      }
      const room = this.room(member.room_id);
      if (activePhase(room.phase) && room.position === member.position
        && since > member.round_since) {
        this.run("UPDATE member SET round_since=? WHERE room_id=? AND position=?",
          since, member.room_id, member.position);
        changed = true;
      }
      return changed;
    });
  }

  // Records the newest real execution start the host snapshot has shown,
  // monotonically per member, in the shared database: every plugin instance
  // then blocks stale terminal events against the same evidence.
  recordExecution(session, since) {
    if (!(since > 0)) return;
    this.write(() => {
      this.run("UPDATE member SET last_execution=? WHERE session_id=? AND live=1 AND last_execution<?",
        since, session, since);
    });
  }

  // An execution that failed can process no notice. Only a failure belonging
  // to the very execution this round belongs to ends it early: the caller must
  // name the failed execution, it must match the round's recorded one, and no
  // newer execution may have been observed. A stale failure — or one that
  // cannot name its execution — never cancels a round the holder is still
  // working on.
  forfeitSeat(session, busySince) {
    return this.write(() => {
      const member = this.get("SELECT * FROM member WHERE session_id=? AND live=1", session);
      if (!member) return false;
      const room = this.room(member.room_id);
      if (!activePhase(room.phase) || room.position !== member.position) return false;
      if (member.round_since === 0) return false;
      if (busySince === undefined || busySince !== member.round_since) return false;
      if (member.last_execution > busySince) return false;
      this.finishWithoutSpeech(room, member, "busy");
      return true;
    });
  }

  // The host knows the session ran again after the stop (a real execution
  // start newer than the stopped execution): the user resumed it while the
  // plugin was away, so the durable stop is stale and must be lifted. Legacy
  // idle transitions never arrive here — only real execution starts do, and
  // a v19 stop without an execution record stays stopped until newer evidence.
  reconcileStop(session, lastExecution) {
    if (!(lastExecution > 0)) return false;
    return this.write(() => {
      const member = this.get("SELECT * FROM member WHERE session_id=? AND live=1", session);
      if (!member || member.interrupted_since === 0) return false;
      const stopped = member.interrupted_execution > 0 ? member.interrupted_execution : member.interrupted_since;
      if (!(lastExecution > stopped)) return false;
      this.run("UPDATE member SET interrupted_since=0, interrupted_execution=0 WHERE room_id=? AND position=?",
        member.room_id, member.position);
      return true;
    });
  }

  deliveryFinished(id, turn, attempt, error = null) {
    this.write(() => {
      const room = this.room(id);
      if (room.turn !== turn || room.wake_attempts !== attempt) return;
      if (error === null) {
        this.run("UPDATE room SET wake_claimed=1, wake_lease_until=0 WHERE id=?", id);
        return;
      }
      this.append(id, turn, "wake_error", null, error);
      if (!room.wake_claimed) {
        const retryAt = Math.min(room.deadline, this.now() + 1000 * 2 ** Math.min(attempt - 1, 3));
        this.run("UPDATE room SET wake_lease_until=? WHERE id=?", retryAt, id);
      }
    });
  }
}
