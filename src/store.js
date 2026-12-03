import { mkdirSync, realpathSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, parse, resolve } from "node:path";
import { createHash, randomUUID } from "node:crypto";

export const limits = { members: 8, topic: 4000, speech: 6000, page: 3 };
// Internal safety valve only: turns end by consensus (all_ignored), never by
// users or models choosing a budget. This just stops an endless loop burning
// tokens if nobody ever converges.
export const maxRoundsFuse = 1000;
export const schemaVersion = 9;
const inspectedKinds = "'topic','speech'";
const wakeLeaseMs = 8_000;
const speakerGraceMs = 1_200;
const summaryRecheckMs = 1_000;
const wakeDeltaBytes = 4_096;
const wakeDeltaEntries = 16;
const parkedRecheckMs = 5_000;
const startLeaseMs = 15_000;
const startAttemptLimit = 5;
const blockedOutcomes = new Set(["busy", "ignore_me", "already_ignored", "pass", "timeout", "unavailable", "operator_skip"]);

function activePhase(phase) {
  return phase === "discussion" || phase === "summary";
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

export function databasePath(project) {
  const identity = process.platform === "win32" ? project.toLowerCase() : project;
  const hash = createHash("sha256").update(identity).digest("hex");
  return join(stateRoot(), hash, "bus.sqlite");
}

export async function openBus(path, { clock = Date.now, readOnly = false, project } = {}) {
  if (!readOnly) mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  const sqlite = globalThis.Bun ? await import("bun:sqlite") : await import("node:sqlite");
  const database = sqlite.Database ? new sqlite.Database(path, { readonly: readOnly })
    : new sqlite.DatabaseSync(path, { readOnly });
  try {
    return new Bus(database, clock, readOnly, project);
  } catch (error) {
    database.close();
    throw error;
  }
}

class Bus {
  constructor(database, clock, readOnly, project) {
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
    this.write(() => {
      const schema = this.get("PRAGMA user_version").user_version;
      requireBus(schema <= schemaVersion, "This bus was created by a newer MyBuddies version.");
      if (schema === 0) this.db.exec(`
        CREATE TABLE room (
          id TEXT PRIMARY KEY, phase TEXT NOT NULL, turn INTEGER NOT NULL,
          position INTEGER NOT NULL, turns_left INTEGER NOT NULL, max_rounds INTEGER NOT NULL,
          turn_ms INTEGER NOT NULL, deadline INTEGER NOT NULL, wake_at INTEGER NOT NULL,
          wake_claimed INTEGER NOT NULL DEFAULT 0, read_through INTEGER,
          high_water INTEGER NOT NULL DEFAULT 0,
          cycle_start INTEGER NOT NULL DEFAULT 0, reason TEXT,
          created_at INTEGER NOT NULL
        );
        CREATE TABLE member (
          room_id TEXT NOT NULL REFERENCES room(id),
          session_id TEXT NOT NULL, position INTEGER NOT NULL, name TEXT NOT NULL, agent TEXT,
          auto INTEGER NOT NULL, busy_until INTEGER NOT NULL DEFAULT 0,
          cursor INTEGER NOT NULL DEFAULT 0, live INTEGER NOT NULL DEFAULT 1,
          PRIMARY KEY (room_id, position), UNIQUE (room_id, session_id), UNIQUE (room_id, name)
        );
        CREATE UNIQUE INDEX member_active_session ON member(session_id) WHERE live = 1;
        CREATE INDEX room_phase ON room(phase);
        CREATE TABLE event (
          room_id TEXT NOT NULL REFERENCES room(id), seq INTEGER NOT NULL,
          turn INTEGER NOT NULL, kind TEXT NOT NULL, author TEXT, text TEXT, time INTEGER NOT NULL,
          PRIMARY KEY (room_id, seq)
        );
        CREATE INDEX event_discussion ON event(room_id, seq) WHERE kind IN ('topic','speech');
        CREATE TABLE meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
        CREATE TABLE invitation (
          id TEXT PRIMARY KEY,
          from_session TEXT NOT NULL,
          from_name TEXT NOT NULL,
          to_session TEXT NOT NULL,
          topic TEXT NOT NULL,
          created_at INTEGER NOT NULL,
          state TEXT NOT NULL DEFAULT 'pending'
        );
        CREATE INDEX invitation_pending ON invitation(to_session, state);
      `);
      if (schema < 2) this.db.exec(`
        ALTER TABLE room ADD COLUMN wake_attempts INTEGER NOT NULL DEFAULT 0;
        ALTER TABLE room ADD COLUMN wake_lease_until INTEGER NOT NULL DEFAULT 0;
        CREATE INDEX member_session_history ON member(session_id, live);
        PRAGMA user_version=2;
      `);
      if (schema < 3) this.db.exec(`
        ALTER TABLE room ADD COLUMN wake_offer TEXT;
        PRAGMA user_version=3;
      `);
      if (schema < 4) this.db.exec(`
        ALTER TABLE room ADD COLUMN blocked_sessions TEXT;
        ALTER TABLE room ADD COLUMN paused_from TEXT;
        CREATE TABLE turn_commit (
          room_id TEXT NOT NULL REFERENCES room(id),
          turn INTEGER NOT NULL,
          session_id TEXT NOT NULL,
          digest TEXT NOT NULL,
          event_seq INTEGER NOT NULL,
          PRIMARY KEY (room_id, turn),
          FOREIGN KEY (room_id,event_seq) REFERENCES event(room_id,seq)
        );
        PRAGMA user_version=4;
      `);
      if (schema < 5) this.db.exec(`
        ALTER TABLE room ADD COLUMN start_digest TEXT;
        ALTER TABLE room ADD COLUMN start_location TEXT;
        ALTER TABLE room ADD COLUMN start_limit INTEGER NOT NULL DEFAULT 0;
        ALTER TABLE room ADD COLUMN start_error TEXT;
        ALTER TABLE member ADD COLUMN needs_creation INTEGER NOT NULL DEFAULT 0;
        PRAGMA user_version=5;
      `);
      if (schema < 6) {
        this.db.exec("ALTER TABLE member ADD COLUMN ignored_revision INTEGER");
        const rooms = schema === 0 ? [] : this.all("SELECT id, high_water, quiet FROM room WHERE quiet>0 AND phase IN ('discussion','paused')");
        for (const room of rooms) {
          this.run(`UPDATE member SET ignored_revision=? WHERE room_id=? AND name IN (
            SELECT author FROM event WHERE room_id=? AND kind='ignore_me' AND seq>? ORDER BY seq DESC LIMIT ?
          )`, room.high_water, room.id, room.id, room.high_water, room.quiet);
        }
        this.db.exec("PRAGMA user_version=6");
      }
      if (schema < 7) {
        this.db.exec("ALTER TABLE room ADD COLUMN host_spectates INTEGER NOT NULL DEFAULT 0");
        this.db.exec("PRAGMA user_version=7");
      }
      if (schema < 8) {
        this.db.exec("CREATE TABLE IF NOT EXISTS meta (key TEXT PRIMARY KEY, value TEXT NOT NULL)");
        this.db.exec("PRAGMA user_version=8");
      }
      if (schema < 9) {
        this.db.exec(`CREATE TABLE IF NOT EXISTS invitation (
          id TEXT PRIMARY KEY,
          from_session TEXT NOT NULL,
          from_name TEXT NOT NULL,
          to_session TEXT NOT NULL,
          topic TEXT NOT NULL,
          created_at INTEGER NOT NULL,
          state TEXT NOT NULL DEFAULT 'pending'
        )`);
        this.db.exec("CREATE INDEX IF NOT EXISTS invitation_pending ON invitation(to_session, state)");
        this.db.exec("PRAGMA user_version=9");
      }
    });
    if (project !== undefined) {
      this.run("INSERT INTO meta (key, value) VALUES ('project', ?) ON CONFLICT(key) DO UPDATE SET value=excluded.value", project);
    }
  }

  close() { this.db.close(); }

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
      this.db.exec("ROLLBACK");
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

  list() {
    return this.all("SELECT id, phase, turn, reason, created_at FROM room ORDER BY created_at DESC LIMIT 100");
  }

  liveSessions() {
    return this.all("SELECT DISTINCT session_id AS id FROM member WHERE live=1").map((row) => row.id);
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
      read_through=NULL, wake_offer=NULL, blocked_sessions=NULL, paused_from=NULL, reason=? WHERE id=?`,
    phase, position, turnsLeft, now + room.turn_ms, now + delay, reason, room.id);
  }

  matchingStart(session, digests) {
    const found = this.get(`SELECT r.id, r.start_digest, m.position FROM member m
      JOIN room r ON r.id=m.room_id WHERE m.session_id=? AND m.live=1`, session);
    if (!found) return null;
    requireBus(found.position === 0 && digests.includes(found.start_digest),
      "A participant already has an open discussion. A room created by an older plugin version cannot be re-requested; close it first and open a new one.");
    return this.inspect(found.id, session);
  }

  start({ members, topic, maxRounds = maxRoundsFuse, turnMs, request, spectate = false }) {
    return this.write(() => {
      if (request) {
        const digests = request.digests ?? (request.digest ? [request.digest] : []);
        const matching = this.matchingStart(members[0].session, digests);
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
      return { attempt, location: JSON.parse(room.start_location), members: this.members(id) };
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
        const first = room.host_spectates
          ? this.members(id).find((candidate) => candidate.live === 1 && candidate.position > 0)
          : this.members(id).find((candidate) => candidate.live === 1);
        this.enter(room, "discussion", first?.position ?? 0, room.turns_left, null, 3000);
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
    const yours = active && session === roster[room.position].session_id;
    const holder = roster[room.position]?.name;
    let guidance = null;
    if (room.phase === "discussion") {
      guidance = yours
        ? `Your turn (${room.turn}). Read the new entries, then mybuddies_say your point, or mybuddies_pass if you have nothing to add.`
        : `It is ${holder}'s turn (${room.turn}). Keep working; you will be notified when it is yours.`;
    } else if (room.phase === "waiting") {
      const waitingFor = roster.filter((member) => blocked.has(member.session_id)).map((member) => member.name).join(", ");
      guidance = `The room is waiting for ${waitingFor}. If you have something new to say, you may mybuddies_say right now; otherwise just wait.`;
    } else if (room.phase === "summary") {
      guidance = yours
        ? "This is the summary turn. Read all entries, then mybuddies_say the final summary."
        : `The summary is being prepared by ${holder}. Wait for it or keep working.`;
    } else if (room.phase === "sleeping") {
      guidance = "The discussion is asleep. mybuddies_say with a new topic reopens it; any member may wake it.";
    } else if (room.phase === "paused") {
      guidance = "The discussion is paused. The host can mybuddies_control resume when ready.";
    } else if (room.phase === "starting") {
      guidance = "Peer sessions are being created. The first token is issued once all members are ready.";
    } else if (room.phase === "start_failed") {
      guidance = `Session creation failed: ${room.start_error ?? "unknown reason"}. The host can retry with mybuddies_control resume.`;
    } else if (room.phase === "closed") {
      guidance = "The room is closed and its log preserved. Start a new discussion whenever you like.";
    }
    return {
      room: id, phase: room.phase, turn: room.turn, reason: room.reason,
      hostSpectates: Boolean(room.host_spectates),
      guidance,
      holder: active ? roster[room.position].name : null,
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
        ({ session: session_id, name, busyUntil: busy_until, lastSpeech: cursor,
          left: live === 0,
          ...(ignored_revision !== undefined ? { ignoredCurrentRevision: ignored_revision === room.high_water } : {}) })),
    };
  }

  history(id, after = 0, limit = 20) {
    this.room(id);
    return this.all("SELECT seq, turn, kind, author, text, time FROM event WHERE room_id=? AND seq>? ORDER BY seq LIMIT ?",
      id, after, limit);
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
    return room.phase === "summary" ? room.cycle_start - 1 : member.cursor;
  }

  wakeOffer(room, member) {
    if (room.wake_offer !== null) return JSON.parse(room.wake_offer);
    // A retry must use the same payload even if a new topic arrived since the first claim.
    if (room.wake_attempts > 0) return null;
    const entries = this.discussionAfter(room.id, this.readBase(room, member), wakeDeltaEntries + 1);
    if (entries.length > wakeDeltaEntries) return null;
    // Hide the reader's own earlier entries: its cursor may sit before its own
    // off-turn interjections, but re-showing them reads as foreign input. The
    // opening topic of the cycle always stays, and the summary holder needs
    // everything, including its own words, to summarize.
    const visible = room.phase === "summary"
      ? entries
      : entries.filter((entry) => entry.author !== member.name || entry.seq === room.cycle_start);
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

  read(session, { room: id, after, turn, receipt }) {
    return this.write(() => {
      const member = this.membership(session, id);
      const room = this.room(member.room_id);
      const active = activePhase(room.phase);
      const yours = active && room.position === member.position;
      if (turn !== undefined) requireBus(yours && turn === room.turn, "That turn has ended or belongs to another participant.");
      const base = yours ? this.readBase(room, member) : member.cursor;
      let offered = base;
      if (receipt !== undefined) {
        requireBus(yours && turn === room.turn, "Use a wake receipt with its current speaking turn.");
        offered = this.offeredThrough(room, receipt);
      }
      const progress = yours ? room.read_through : null;
      const continuation = Math.max(progress ?? base, offered);
      if (yours && after !== undefined) {
        requireBus(after <= continuation, `Use after=${continuation} to continue this turn's reading.`);
      }
      const from = after ?? offered;
      const ceiling = Math.max(base, room.high_water);
      requireBus(from >= base && from <= ceiling, "The requested cursor is outside the discussion.");
      const rows = this.discussionAfter(room.id, from, limits.page + 1);
      const more = rows.length > limits.page;
      const entries = rows.slice(0, limits.page);
      const through = more ? entries.at(-1).seq : ceiling;
      if (yours && from <= continuation && through > (progress ?? -1)) {
        this.run("UPDATE room SET read_through=? WHERE id=?", through, room.id);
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
          requireBus(room.phase !== "closed", "This room is archived.");
          const underlying = room.paused_from ? JSON.parse(room.paused_from).phase : room.phase;
          requireBus(underlying !== "summary", "Finish or pass the current summary before posting a new topic.");
          if (room.phase === "sleeping") {
            // Any seated member may reopen a sleeping room; the waker speaks first.
            requireBus(member.live === 1, "You have left this room. Open a new discussion instead.");
            // A spectating host never rotates, so the token goes to the first peer.
            const { size } = this.get("SELECT COUNT(*) AS size FROM member WHERE room_id=? AND live=1", room.id);
            const wakePosition = room.host_spectates && member.position === 0
              ? this.members(room.id).find((candidate) => candidate.live === 1 && candidate.position > 0)?.position ?? 0
              : member.position;
            this.enter(room, "discussion", wakePosition, (size - Number(room.host_spectates)) * room.max_rounds, null, 3000);
            const seq = this.append(room.id, room.turn + 1, "topic", member.name, text);
            this.run("UPDATE room SET cycle_start=? WHERE id=?", seq, room.id);
            this.run("UPDATE member SET cursor=? WHERE room_id=? AND position=?", seq, room.id, member.position);
          } else {
            requireBus(member.position === 0 || room.phase === "waiting",
              "You do not hold the speaking token. Only the opening session can speak off-turn, or any member while the room waits for a busy participant.");
            const latest = this.get(`SELECT seq, kind, author, text FROM event
              WHERE room_id=? ORDER BY seq DESC LIMIT 1`, room.id);
            if (latest && latest.author === member.name && latest.text === text
              && (latest.kind === "speech" || latest.kind === "topic")) {
              return { ...this.inspect(room.id, session), replayed: latest.seq };
            }
            this.append(room.id, room.turn, "topic", member.name, text);
            if (underlying === "waiting") this.releaseWait(room);
          }
          return this.inspect(room.id, session);
        }
      }
      const digest = this.commitDigest("say", text, receipt);
      const prior = this.committed(room, session, turn, digest);
      if (prior) return { published: prior.seq, kind: prior.kind, replayed: true, ...this.inspect(room.id, session) };
      this.requireActiveTurn(room, member, turn);
      this.requireCurrentRead(room, receipt);
      const kind = room.phase === "summary" ? "summary" : "speech";
      const seq = this.append(room.id, turn, kind, member.name, text);
      this.recordCommit(room, session, turn, digest, seq);
      this.run("UPDATE member SET cursor=? WHERE room_id=? AND position=?", seq, room.id, member.position);
      if (kind === "speech") {
        // The speech itself is the speaker's stance on the current revision, so
        // it is never woken again for a formality vote.
        this.run("UPDATE member SET ignored_revision=? WHERE room_id=? AND position=?", seq, room.id, member.position);
      }
      if (kind === "summary") this.sleep(room, room.reason);
      else this.advance(room, kind);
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
      if (outcome === "ignore_me") {
        requireBus(room.phase === "discussion", "For a summary turn, use pass or busy.");
        this.requireCurrentRead(room, receipt);
        this.run("UPDATE member SET ignored_revision=? WHERE room_id=? AND position=?",
          room.high_water, room.id, member.position);
      }
      const seq = this.finishWithoutSpeech(room, member, outcome);
      this.recordCommit(room, session, turn, digest, seq);
      return { accepted: seq, kind: outcome, ...this.inspect(room.id, session) };
    });
  }

  finishWithoutSpeech(room, member, outcome) {
    const seq = this.append(room.id, room.turn, outcome, member.name);
    if (room.phase === "summary") this.sleep(room, `${room.reason}; summary_${outcome}`);
    else this.advance(room, outcome);
    return seq;
  }

  advance(room, outcome) {
    const members = this.members(room.id).filter((member) => member.live === 1);
    const rotating = room.host_spectates ? members.filter((member) => member.position > 0) : members;
    const left = room.turns_left - Number(outcome !== "busy" && outcome !== "already_ignored" && outcome !== "left");
    // A speech has just advanced high_water beyond every existing vote.
    const unanimous = outcome !== "speech" && rotating.every((member) => member.ignored_revision === room.high_water);
    if (unanimous || left === 0) {
      const reason = unanimous ? "all_ignored" : "round_limit";
      this.append(room.id, room.turn, "converged", null, reason);
      this.enter(room, "summary", 0, left, reason);
      return;
    }
    const index = rotating.findIndex((candidate) => candidate.position === room.position);
    const next = rotating[(index + 1) % rotating.length]?.position ?? rotating[0]?.position;
    const blocked = outcome === "speech" ? [] : this.blockedSweep(room, members);
    if (blocked.length === 0) {
      this.enter(room, "discussion", next, left);
      return;
    }
    this.append(room.id, room.turn, "waiting", null, "participants_busy");
    this.enter(room, "waiting", next, left, "participants_busy");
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
    const busy = new Set(events.filter((event) => event.kind === "busy").map((event) => event.author));
    return members.filter((member) => busy.has(member.name));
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

  recheckParked(id, expectedTurn, readySession) {
    return this.write(() => {
      const members = this.parkedMembers(id, expectedTurn);
      if (!members.length) return false;
      const ready = members.find((member) => member.session_id === readySession && member.busy_until <= this.now());
      if (!ready) {
        if (readySession === undefined) this.run("UPDATE room SET wake_at=? WHERE id=?", this.nextParkedCheck(members), id);
        return false;
      }
      const room = this.room(id);
      this.append(id, room.turn, "resumed", ready.name, "participant_available");
      this.enter(room, "discussion", room.position, room.turns_left);
      return true;
    });
  }

  sleep(room, reason) {
    this.append(room.id, room.turn, "sleep", null, reason);
    this.enter(room, "sleeping", 0, 0, reason);
  }

  releaseWait(room) {
    if (room.phase === "paused") {
      this.run("UPDATE room SET paused_from=?, blocked_sessions=NULL WHERE id=?",
        JSON.stringify({ phase: "discussion", reason: null }), room.id);
    } else {
      this.enter(room, "discussion", room.position, room.turns_left);
    }
  }

  post(session, { room: id, text }) {
    return this.write(() => {
      const member = this.membership(session, id);
      const room = this.room(member.room_id);
      requireBus(member.position === 0 && room.phase !== "closed", "Only the opening session can post topics to this room.");
      const underlying = room.paused_from ? JSON.parse(room.paused_from).phase : room.phase;
      requireBus(underlying !== "summary", "Finish or pass the current summary before posting a new topic.");
      if (room.phase === "sleeping") {
        const { size } = this.get("SELECT COUNT(*) AS size FROM member WHERE room_id=? AND live=1", room.id);
        const wakePosition = room.host_spectates && member.position === 0
          ? this.members(room.id).find((candidate) => candidate.live === 1 && candidate.position > 0)?.position ?? 0
          : member.position;
        this.enter(room, "discussion", wakePosition, (size - Number(room.host_spectates)) * room.max_rounds, null, 3000);
        const seq = this.append(room.id, room.turn + 1, "topic", member.name, text);
        this.run("UPDATE room SET cycle_start=? WHERE id=?", seq, room.id);
      } else {
        this.append(room.id, room.turn, "topic", member.name, text);
        if (underlying === "waiting") this.releaseWait(room);
      }
      return this.inspect(room.id, session);
    });
  }

  availability(session, { room: id, busySeconds, reconsider }) {
    return this.write(() => {
      const member = this.membership(session, id);
      requireBus(member.live, "This room is archived.");
      const room = this.room(member.room_id);
      const priorPhase = room.paused_from ? JSON.parse(room.paused_from).phase : room.phase;
      if (reconsider) {
        requireBus(priorPhase === "discussion" || priorPhase === "waiting", "Votes can be withdrawn while a discussion is in progress.");
      }
      const hasCurrentVote = member.ignored_revision === room.high_water;
      const withdrewVote = reconsider && hasCurrentVote;
      const busyUntil = busySeconds === undefined ? member.busy_until : busySeconds === 0 ? 0 : this.now() + busySeconds * 1000;
      this.run("UPDATE member SET busy_until=?, ignored_revision=? WHERE room_id=? AND position=?",
        busyUntil, reconsider ? null : member.ignored_revision,
        member.room_id, member.position);
      if (withdrewVote) this.append(room.id, room.turn, "vote_retracted", member.name);
      if (busyUntil > this.now() && room.position === member.position && activePhase(room.phase)
        && !(room.phase === "discussion" && hasCurrentVote && !withdrewVote)) {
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
        this.enter(room, prior.phase, room.position, room.turns_left, prior.reason);
        if (prior.phase === "waiting") {
          this.run("UPDATE room SET blocked_sessions=? WHERE id=?", room.blocked_sessions, room.id);
        }
      } else {
        requireBus(action === "skip" && turn !== undefined && activePhase(room.phase),
          "Skipping requires the exact turn of an active room.");
        const holder = this.get("SELECT * FROM member WHERE room_id=? AND position=?", room.id, room.position);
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
      const successor = member.position === 0
        ? this.members(room.id).filter((candidate) => candidate.live === 1 && candidate.position > 0)
          .sort((a, b) => a.position - b.position)[0]
        : null;
      // A holder leaving hands the token off before the seat changes, even past
      // its deadline: the room must never point at a departed seat.
      if (activePhase(room.phase) && room.position === member.position) {
        this.finishWithoutSpeech(room, member, "left");
      } else {
        this.append(room.id, room.turn, "left", member.name);
      }
      // A paused room may still point at the departed holder; move the seat.
      if (room.phase === "paused" && room.position === member.position) {
        const live = this.members(room.id)
          .filter((candidate) => candidate.live === 1 && candidate.position !== member.position);
        const next = live.find((candidate) => candidate.position > member.position) ?? live[0];
        this.run("UPDATE room SET position=? WHERE id=?", next?.position ?? 0, room.id);
      }
      if (member.position === 0) {
        if (successor) {
          // The opener leaving hands the host seat to the next live member.
          this.append(room.id, room.turn, "owner_left", member.name, successor.name);
          const old = successor.position;
          this.run("UPDATE member SET position=-1 WHERE room_id=? AND position=0", room.id);
          this.run("UPDATE member SET position=0 WHERE room_id=? AND position=?", room.id, old);
          this.run("UPDATE member SET position=?, live=0 WHERE room_id=? AND position=-1", old, room.id);
          // Keep the current holder seat pointed at the same member across the swap.
          const current = this.room(room.id);
          if (current.position === 0) this.run("UPDATE room SET position=? WHERE id=?", old, room.id);
          else if (current.position === old) this.run("UPDATE room SET position=0 WHERE id=?", room.id);
        } else {
          this.append(room.id, room.turn, "closed", member.name);
          this.enter(room, "closed", 0, 0, "owner_closed");
          this.run("UPDATE member SET live=0 WHERE room_id=?", room.id);
        }
      } else {
        this.run("UPDATE member SET live=0 WHERE room_id=? AND position=?", room.id, member.position);
      }
      // A room must not keep waiting for a member who just left, even across a pause.
      const priorWaiting = room.phase === "waiting"
        || (room.phase === "paused" && (JSON.parse(room.paused_from ?? '{"phase":"discussion"}').phase === "waiting"));
      if (priorWaiting && room.blocked_sessions !== null) {
        const blocked = JSON.parse(room.blocked_sessions).filter((session) => session !== member.session_id);
        if (blocked.length === 0) {
          if (room.phase === "waiting") {
            const live = this.members(room.id).filter((candidate) => candidate.live === 1);
            const index = live.findIndex((candidate) => candidate.position >= room.position);
            const next = (index >= 0 ? live[index] : live[0])?.position ?? 0;
            this.enter(room, "discussion", next, room.turns_left);
          } else {
            this.run("UPDATE room SET paused_from=? WHERE id=?",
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
        }
      }
      // A room's seat must always point at a seated member, or the scheduler
      // finds nothing to run even when the wait can resolve.
      const currentRoom = this.room(room.id);
      if (currentRoom.phase === "waiting" || activePhase(currentRoom.phase)) {
        const seated = this.members(currentRoom.id).some((candidate) =>
          candidate.position === currentRoom.position && candidate.live === 1);
        if (!seated) {
          const live = this.members(currentRoom.id).filter((candidate) => candidate.live === 1);
          const index = live.findIndex((candidate) => candidate.position >= currentRoom.position);
          const next = (index >= 0 ? live[index] : live[0])?.position ?? 0;
          this.run("UPDATE room SET position=? WHERE id=?", next, currentRoom.id);
        }
      }
      return this.inspect(room.id, session);
    });
  }

  prune(id) {
    return this.write(() => {
      const room = this.room(id);
      requireBus(room.phase === "closed", "Only an archived room can be pruned.");
      const { members } = this.get("SELECT COUNT(*) AS members FROM member WHERE room_id=?", id);
      const { events } = this.get("SELECT COUNT(*) AS events FROM event WHERE room_id=?", id);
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
      const id = randomUUID();
      this.run(`INSERT INTO invitation (id, from_session, from_name, to_session, topic, created_at, state)
        VALUES (?,?,?,?,?,?,'pending')`, id, fromSession, fromName, toSession, topic, this.now());
      return id;
    });
  }

  pendingInvitations(session) {
    return this.all(`SELECT id, from_session, from_name, to_session, topic, created_at FROM invitation
      WHERE to_session=? AND state='pending' ORDER BY created_at`, session);
  }

  pendingInvitationsAll() {
    // Recover claims whose delivery never finished (crash or unload): a claim
    // older than a minute is stale and returns to pending.
    this.run(`UPDATE invitation SET state='pending' WHERE state LIKE 'delivering:%'
      AND CAST(substr(state, 12) AS INTEGER) < ?`, this.now() - 60_000);
    return this.all(`SELECT id, from_session, from_name, to_session, topic, created_at FROM invitation
      WHERE state='pending' ORDER BY created_at`);
  }

  markInvitationDelivered(id) {
    return this.write(() => {
      this.run("UPDATE invitation SET state='delivered' WHERE id=? AND state LIKE 'delivering:%'", id);
    });
  }

  claimInvitation(id) {
    return this.write(() => {
      const result = this.run(`UPDATE invitation SET state=? WHERE id=? AND state='pending'`,
        `delivering:${this.now()}`, id);
      return result.changes === 1;
    });
  }

  releaseInvitation(id) {
    return this.write(() => {
      this.run("UPDATE invitation SET state='pending' WHERE id=? AND state LIKE 'delivering:%'", id);
    });
  }

  closedRooms() {
    return this.all(`SELECT room.id, room.created_at,
      (SELECT MAX(time) FROM event e WHERE e.room_id = room.id AND e.kind='closed') AS closed_at,
      (SELECT COUNT(*) FROM event e WHERE e.room_id = room.id) AS events
      FROM room WHERE room.phase='closed' ORDER BY room.created_at`);
  }

  pruneClosed(before) {
    return this.write(() => {
      const rooms = this.closedRooms().filter((room) => before === undefined
        || (room.closed_at ?? room.created_at) < before);
      for (const room of rooms) {
        this.run("DELETE FROM turn_commit WHERE room_id=?", room.id);
        this.run("DELETE FROM event WHERE room_id=?", room.id);
        this.run("DELETE FROM member WHERE room_id=?", room.id);
        this.run("DELETE FROM room WHERE id=?", room.id);
      }
      const { invitations } = this.get("SELECT COUNT(*) AS invitations FROM invitation WHERE state='delivered'");
      this.run("DELETE FROM invitation WHERE state='delivered'");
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
      WHERE r.phase IN ('discussion','summary','waiting') AND m.live=1`, now, now, now);
    return [...starting, ...rotating];
  }

  dispatch(id, expectedTurn, state, { retryable = false, busySince, includeDelta = false, openingGrace = false } = {}) {
    return this.write(() => {
      const room = this.room(id);
      if (room.turn !== expectedTurn || !activePhase(room.phase)) return null;
      const member = this.get("SELECT * FROM member WHERE room_id=? AND position=?", id, room.position);
      const now = this.now();
      if (room.phase === "discussion" && member.ignored_revision === room.high_water) {
        this.finishWithoutSpeech(room, member, "already_ignored");
        return null;
      }
      if (now >= room.deadline || member.busy_until > now) {
        // A holder still executing past its deadline is deep in thought, not
        // silent: wait for its execution to settle so its speech stays valid.
        if (state === "busy" && member.busy_until <= now && busySince !== undefined) {
          return { waitUntil: now + summaryRecheckMs };
        }
        const kind = state === "busy" || member.busy_until > now ? "busy" : "timeout";
        this.finishWithoutSpeech(room, member, kind);
        return null;
      }
      if (state === "unknown") return { waitUntil: this.now() + 1000 };
      if (state === "expire" || room.wake_claimed || room.read_through !== null
        || now < Math.max(room.wake_at, room.wake_lease_until)) return null;

      // A retry can see the execution started by its own earlier admission. The V2
      // inbox deduplicates the message and queues behind a different run if needed.
      const retry = retryable && room.wake_attempts > 0;
      if (state === "busy" && !retry) {
        if (room.phase === "summary") return { waitUntil: now + summaryRecheckMs };
        // The opening session started this execution before the room existed; it is
        // about to make its opening speech, not doing independent work. Wait for the
        // execution to settle instead of skipping the turn. Hosts without a busy
        // timestamp (OpenCode 1) declare openingGrace to get the same wait.
        const openingOwner = room.turn === 1 && member.position === 0
          && ((busySince !== undefined && busySince <= room.created_at) || openingGrace);
        if (openingOwner) return { waitUntil: now + summaryRecheckMs };
        // A room just resumed from a wait: the holder was idle a moment ago and may
        // be running a short task before responding. Wait for it to settle instead
        // of skipping the turn and losing the wake window again.
        const recentResumed = this.get(`SELECT time FROM event WHERE room_id=? AND kind='resumed'
          ORDER BY seq DESC LIMIT 1`, room.id);
        if (recentResumed && busySince !== undefined && busySince >= recentResumed.time) {
          return { waitUntil: now + summaryRecheckMs };
        }
        const recent = this.get(`SELECT time FROM event WHERE room_id=? AND author=?
          AND kind IN ('speech','pass','ignore_me') AND time>=?
          ORDER BY seq DESC LIMIT 1`, room.id, member.name, busySince ?? now - speakerGraceMs);
        if (recent) {
          const waitUntil = (busySince === undefined ? recent.time : room.wake_at) + speakerGraceMs;
          if (waitUntil > now) return { waitUntil };
        }
      }
      if (state === "unavailable" || (state === "busy" && !retry)) {
        this.finishWithoutSpeech(room, member, state);
        return null;
      }
      const attempt = room.wake_attempts + 1;
      const offer = includeDelta ? this.wakeOffer(room, member) : null;
      this.run("UPDATE room SET wake_claimed=?, wake_attempts=?, wake_lease_until=? WHERE id=?",
        retryable ? 0 : 1, attempt, retryable ? Math.min(room.deadline, now + wakeLeaseMs) : 0, id);
      return offer ? { attempt, offer } : { attempt };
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
