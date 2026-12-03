import { strict as assert } from "node:assert";
import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { openBus, projectDirectory } from "../src/store.js";
import { createRuntime, wakeText } from "../src/runtime.js";

const runNode = promisify(execFile);
const storeSource = new URL("../src/store.js", import.meta.url).href;

async function fixture(t) {
  const directory = await mkdtemp(join(tmpdir(), "mybuddies-"));
  const path = join(directory, "bus.sqlite");
  let time = 10_000;
  const handles = new Set();
  async function open(file = path, options = {}) {
    const bus = await openBus(file, { clock: () => time, ...options });
    handles.add(bus);
    return bus;
  }
  function close(bus) {
    bus.close();
    handles.delete(bus);
  }
  t.after(async () => {
    for (const bus of handles) close(bus);
    await rm(directory, { recursive: true, force: true });
  });
  return { path, bus: await open(), open, close, advance: (ms) => { time += ms; } };
}

const roster = (sessions, auto = true) => sessions.map((session) => ({ session, name: session, auto, agent: null }));
const start = (bus, sessions = ["A", "B", "C"], maxRounds = 4, auto = true) => bus.start({
  members: roster(sessions, auto), topic: "Opening topic", maxRounds, turnMs: 10_000,
});
const due = (bus) => bus.schedule().filter((task) => task.ready_at <= bus.now());

function readAll(bus, session, { room, turn } = bus.status(session)) {
  let page = bus.read(session, { room, turn });
  const entries = [...page.entries];
  while (page.more) {
    page = bus.read(session, { room, turn, after: page.nextAfter });
    entries.push(...page.entries);
  }
  return entries;
}

function speak(bus, session, text) {
  const { room, turn } = bus.status(session);
  readAll(bus, session, { room, turn });
  return bus.say(session, { room, turn, text });
}

test("single speaking token, cross-handle order and per-speaker cursor", async (t) => {
  const fx = await fixture(t);
  const first = fx.bus;
  const second = await fx.open();
  const { room } = start(first);
  assert.throws(() => second.say("B", { room, turn: 1, text: "out of order" }), /token/);
  assert.throws(() => first.say("A", { room, turn: 1, text: "unread" }), /mybuddies_read/);
  assert.throws(() => second.read("outsider", { room }), /not a member/);
  assert.equal(speak(first, "A", "Point A").holder, "B");
  assert.throws(() => second.say("A", { room, turn: 1, text: "duplicate" }), /token/);
  assert.deepEqual(readAll(second, "B").map((item) => item.text), ["Opening topic", "Point A"]);
  assert.equal(speak(second, "B", "Point B").holder, "C");
  assert.equal(speak(first, "C", "Point C").holder, "A");
  assert.deepEqual(readAll(second, "A").map((item) => item.text), ["Point B", "Point C"]);
});

test("paged reading cannot skip a page or commit past a newly posted topic", async (t) => {
  const { bus } = await fixture(t);
  const { room, turn } = start(bus, ["A", "B"]);
  for (let i = 0; i < 5; i++) bus.post("A", { room, text: `Update ${i}` });
  const first = bus.read("A", { room, turn });
  assert.equal(first.more, true);
  assert.throws(() => bus.read("A", { room, turn, after: 5 }), /Use after=3/);
  assert.throws(() => bus.say("A", { room, turn, text: "premature" }), /Read all current/);
  const last = bus.read("A", { room, turn, after: first.nextAfter });
  assert.equal(last.more, false);
  bus.post("A", { room, text: "Update in flight" });
  assert.throws(() => bus.say("A", { room, turn, text: "stale view" }), /Read all current/);
  assert.deepEqual(bus.read("A", { room, turn, after: last.nextAfter }).entries.map((entry) => entry.text), ["Update in flight"]);
  assert.equal(bus.say("A", { room, turn, text: "Ready" }).published, 8);
});

test("a page can be replayed after progress is persisted, without advancing the speech cursor", async (t) => {
  const fx = await fixture(t);
  const { bus } = fx;
  const { room, turn } = start(bus, ["A", "B"]);
  for (let i = 0; i < 8; i++) bus.post("A", { room, text: `Update ${i}` });
  const first = bus.read("A", { room, turn });
  const second = bus.read("A", { room, turn, after: first.nextAfter });
  fx.close(bus);
  const reopened = await fx.open();
  assert.deepEqual(reopened.read("A", { room, turn, after: first.nextAfter }), second);
  assert.throws(() => reopened.read("A", { room, turn, after: 8 }), /Use after=6/);
  assert.equal(reopened.status("A").members[0].lastSpeech, 0);
  assert.equal(reopened.read("A", { room, turn, after: second.nextAfter }).more, false);
  assert.equal(reopened.say("A", { room, turn, text: "Ready" }).published, 10);
});

test("pass and busy preserve last-speech cursor and cannot produce all_ignored", async (t) => {
  const { bus } = await fixture(t);
  const { room } = start(bus, ["A", "B"]);
  assert.equal(bus.membershipState("A"), "live");
  assert.equal(bus.membershipState("C"), "none");
  readAll(bus, "A");
  bus.pass("A", { room, turn: 1, outcome: "ignore_me" });
  bus.availability("B", { room, busySeconds: 20 });
  assert.equal(bus.status("A").turn, 3);
  assert.equal(bus.status("A").phase, "waiting");
  assert.equal(bus.status("A").members[0].lastSpeech, 0);
  assert.equal(bus.control("A", { room, action: "resume" }).phase, "discussion");
  assert.equal(readAll(bus, "A")[0].seq, 1);
  bus.pass("A", { room, turn: 4, outcome: "pass" });
  assert.deepEqual(bus.history(room).map((e) => e.kind), ["topic", "ignore_me", "busy", "waiting", "resumed", "pass"]);
});

test("all ignore_me triggers an owner summary, persists across reopen, and restores the ring", async (t) => {
  const fx = await fixture(t);
  const { bus } = fx;
  const { room } = start(bus, ["A", "B"]);
  assert.throws(() => bus.pass("A", { room, turn: 1, outcome: "ignore_me" }), /Read all/);
  readAll(bus, "A");
  bus.pass("A", { room, turn: 1, outcome: "ignore_me" });
  readAll(bus, "B");
  bus.pass("B", { room, turn: 2, outcome: "ignore_me" });
  assert.equal(bus.status("A").phase, "summary");
  assert.equal(speak(bus, "A", "Final summary").phase, "sleeping");
  assert.deepEqual(bus.read("A", { room }).entries, []);
  fx.close(bus);
  const reopened = await fx.open();
  assert.equal(reopened.status("B").reason, "all_ignored");
  assert.equal(reopened.history(room).find((e) => e.kind === "summary").text, "Final summary");
  assert.throws(() => reopened.post("B", { room, text: "Can't reopen" }), /opening session/);
  assert.equal(reopened.post("A", { room, text: "Second topic" }).holder, "A");
  assert.deepEqual(readAll(reopened, "A").map((e) => e.text), ["Second topic"]);
  assert.throws(() => start(reopened, ["B", "C"]), /already has/);
  assert.equal(reopened.archive("A", room).phase, "closed");
  assert.equal(reopened.membershipState("B"), "archived");
  assert.ok(start(reopened, ["B", "C"]).room);
});

test("only one scheduler claims a wake and an expired token can never publish", async (t) => {
  const fx = await fixture(t);
  const other = await fx.open();
  const { bus } = fx;
  const { room, turn } = start(bus, ["A", "B"], 1);
  const delivered = [];
  const host = {
    state: async (session) => ({ state: session === "A" ? "idle" : "busy" }),
    wake: async (task) => { delivered.push(task); },
  };
  const primary = createRuntime(bus, host);
  const duplicate = createRuntime(other, host);
  fx.advance(3_500);
  await Promise.all([primary.tick(), duplicate.tick()]);
  assert.equal(delivered.length, 1);
  fx.advance(6_500);
  await primary.tick();
  assert.throws(() => bus.say("A", { room, turn, text: "late" }), /token/);
  fx.advance(700);
  await duplicate.tick();
  assert.equal(bus.status("A").reason, "participants_busy");
  assert.equal(bus.status("A", undefined, { internal: true }).turnsLeft, 1);
  assert.deepEqual(bus.history(room).map((e) => e.kind), ["topic", "timeout", "busy", "waiting"]);
});

test("an ambiguous delivery failure is logged once and does not invalidate manual participation", async (t) => {
  const fx = await fixture(t);
  const { bus } = fx;
  const { room } = start(bus, ["A", "B"]);
  let attempts = 0;
  const runtime = createRuntime(bus, {
    state: async () => ({ state: "idle" }),
    wake: async () => { attempts += 1; throw new Error("confirmation lost"); },
  });
  fx.advance(3_100);
  await runtime.tick();
  await runtime.tick();
  assert.equal(attempts, 1);
  assert.equal(bus.history(room).at(-1).kind, "wake_error");
  assert.equal(speak(bus, "A", "Manual recovery").holder, "B");
});

test("retryable delivery backs off, then reuses the same turn while the original wake is busy", async (t) => {
  const fx = await fixture(t);
  const { bus } = fx;
  const { room, turn } = start(bus, ["A", "B"]);
  const other = await fx.open();
  const tasks = [];
  const host = {
    retryWake: true,
    state: async () => ({ state: tasks.length ? "busy" : "idle" }),
    wake: async (task) => {
      tasks.push(`${task.id}:${task.turn}:${task.session_id}`);
      if (tasks.length === 1) throw new Error("ack lost");
    },
  };
  const first = createRuntime(bus, host);
  const second = createRuntime(other, host);
  fx.advance(3100);
  await Promise.all([first.tick(), second.tick()]);
  fx.advance(999);
  await second.tick();
  assert.equal(tasks.length, 1);
  fx.advance(1);
  await Promise.all([first.tick(), second.tick()]);
  assert.deepEqual(tasks, [`${room}:${turn}:A`, `${room}:${turn}:A`]);
  assert.equal(bus.status("A").wakeAttempts, 2);
  assert.deepEqual(bus.history(room).map((entry) => entry.kind), ["topic", "wake_error"]);
  assert.deepEqual(due(bus), []);
});

test("a replacement scheduler recovers an unacknowledged lease and ignores a stale acknowledgement", async (t) => {
  const fx = await fixture(t);
  const { bus } = fx;
  const { room, turn } = bus.start({ members: roster(["A", "B"]), topic: "Test", maxRounds: 2, turnMs: 30_000 });
  fx.advance(3000);
  assert.deepEqual(bus.dispatch(room, turn, "idle", { retryable: true }), { attempt: 1 });
  fx.close(bus);
  const replacement = await fx.open();
  fx.advance(7999);
  assert.deepEqual(due(replacement), []);
  fx.advance(1);
  assert.ok(due(replacement).some((task) => task.id === room));
  assert.deepEqual(replacement.dispatch(room, turn, "idle", { retryable: true }), { attempt: 2 });
  replacement.deliveryFinished(room, turn, 1, "old transport error");
  replacement.deliveryFinished(room, turn, 2);
  assert.deepEqual(replacement.history(room).map((entry) => entry.kind), ["topic"]);
  assert.equal(replacement.room(room).wake_claimed, 1);
  assert.equal(speak(replacement, "A", "Recovered").holder, "B");
  assert.equal(replacement.status("B").wakeAttempts, 0);
});

test("legacy schema migrates in place and retains a previously claimed V1 wake", async (t) => {
  const fx = await fixture(t);
  const { bus } = fx;
  const { room } = start(bus, ["A", "B"]);
  fx.advance(3_100);
  assert.deepEqual(bus.dispatch(room, 1, "idle"), { attempt: 1 });
  fx.close(bus);
  const legacy = new DatabaseSync(fx.path);
  try {
    legacy.exec(`ALTER TABLE room DROP COLUMN wake_attempts;
      ALTER TABLE room DROP COLUMN wake_lease_until;
      ALTER TABLE room DROP COLUMN wake_offer;
      ALTER TABLE room DROP COLUMN blocked_sessions;
      ALTER TABLE room DROP COLUMN paused_from;
      ALTER TABLE room DROP COLUMN start_digest;
      ALTER TABLE room DROP COLUMN start_location;
      ALTER TABLE room DROP COLUMN start_limit;
      ALTER TABLE room DROP COLUMN start_error;
      ALTER TABLE room DROP COLUMN host_spectates;
      ALTER TABLE member DROP COLUMN needs_creation;
      ALTER TABLE member DROP COLUMN ignored_revision;
      ALTER TABLE room ADD COLUMN quiet INTEGER NOT NULL DEFAULT 0;
      DROP TABLE turn_commit;
      DROP TABLE meta;
      DROP INDEX member_session_history;
      PRAGMA user_version=1;`);
  } finally {
    legacy.close();
  }
  const preview = await openBus(fx.path, { readOnly: true });
  try {
    assert.equal(preview.get("PRAGMA user_version").user_version, 1);
    assert.equal(preview.status("A").wakeAttempts, 0);
  } finally {
    preview.close();
  }
  const migrated = await fx.open();
  assert.equal(migrated.room(room).wake_claimed, 1);
  assert.equal(migrated.status("A").wakeAttempts, 0);
  assert.deepEqual(due(migrated), []);
  assert.equal(speak(migrated, "A", "Kept the discussion").holder, "B");
  assert.equal(readAll(migrated, "B")[0].text, "Opening topic");
});

test("existing sessions join like any other roster entry", async (t) => {
  const { bus } = await fixture(t);
  let creates = 0;
  const runtime = createRuntime(bus, {
    exists: async (id) => id === "B",
    create: async () => `created-${++creates}`,
  });
  const invalid = await runtime.invoke("mybuddies_start", "A", { peers: [{ name: "main" }], topic: "test" });
  assert.equal(invalid.ok, false);
  const missing = await runtime.invoke("mybuddies_start", "A", { peers: [{ name: "x" }, { name: "y", session: "not-here" }], topic: "test" });
  assert.equal(missing.ok, false);
  assert.equal(creates, 0);
  const valid = await runtime.invoke("mybuddies_start", "A", { peers: [{ name: "B", session: "B" }, { name: "C" }], topic: "test" });
  assert.equal(valid.ok, true);
  assert.deepEqual(valid.members.map((m) => m.name), ["main", "B", "C"]);
});

test("handoff is ready at commit, and every turn is announced at its wake time", async (t) => {
  const { bus } = await fixture(t);
  const auto = start(bus, ["A", "B"]);
  assert.equal(bus.schedule()[0].ready_at, bus.now() + 3000);
  speak(bus, "A", "Hand off");
  assert.equal(bus.schedule()[0].ready_at, bus.now());
  bus.archive("A", auto.room);
  const next = start(bus, ["A", "B"], 4, false);
  assert.equal(bus.schedule()[0].ready_at, bus.now() + 3000);
});

test("an idle event releases a recent speaker without polling the whole grace period", async (t) => {
  const { bus, advance } = await fixture(t);
  const { room } = start(bus, ["A", "B"]);
  speak(bus, "A", "Point A");
  speak(bus, "B", "Point B");
  let busy = true;
  const probed = [];
  const woken = [];
  const runtime = createRuntime(bus, {
    state: async (session) => { probed.push(session); return { state: busy ? "busy" : "idle", busySince: 9_999 }; },
    wake: async (task) => { woken.push(task.session_id); },
  });
  await runtime.tick();
  assert.equal(bus.status("A").holder, "A");
  advance(100);
  busy = false;
  runtime.sessionSettled("unrelated");
  await runtime.tick();
  assert.deepEqual(probed, ["A"]);
  runtime.sessionSettled("A");
  await runtime.tick();
  assert.deepEqual(probed, ["A", "A"]);
  assert.deepEqual(woken, ["A"]);
  assert.deepEqual(bus.history(room).map((entry) => entry.kind), ["topic", "speech", "speech"]);
});

test("the previous speaker's grace is bounded if it stays busy", async (t) => {
  const { bus, advance } = await fixture(t);
  const { room } = start(bus, ["A", "B"]);
  speak(bus, "A", "Point A");
  speak(bus, "B", "Point B");
  const runtime = createRuntime(bus, { state: async () => ({ state: "busy" }) });
  await runtime.tick();
  advance(1199);
  await runtime.tick();
  assert.equal(bus.status("A").turn, 3);
  advance(1);
  await runtime.tick();
  assert.equal(bus.status("B").turn, 4);
  assert.equal(bus.history(room).at(-1).kind, "busy");
});

test("a new unrelated execution is skipped even when the session spoke recently", async (t) => {
  const { bus, advance } = await fixture(t);
  const { room } = start(bus, ["A", "B"]);
  speak(bus, "A", "Point A");
  advance(100);
  const busySince = bus.now();
  speak(bus, "B", "Point B");
  const runtime = createRuntime(bus, { state: async () => ({ state: "busy", busySince }) });
  await runtime.tick();
  assert.equal(bus.status("B").holder, "B");
  assert.equal(bus.history(room).at(-1).kind, "busy");
});

test("an unresolved host request does not block dispatch in a different room", async (t) => {
  const { bus, advance } = await fixture(t);
  start(bus, ["A", "B"]);
  let finish;
  const blocked = new Promise((resolve) => { finish = resolve; });
  const woken = [];
  const runtime = createRuntime(bus, {
    state: (session) => session === "A" ? blocked : { state: "idle" },
    wake: async (task) => { woken.push(task.session_id); },
  });
  advance(3000);
  const first = runtime.tick();
  start(bus, ["C", "D"]);
  advance(3000);
  await runtime.tick();
  assert.deepEqual(woken, ["C"]);
  finish({ state: "idle" });
  await first;
  assert.deepEqual(woken, ["C", "A"]);
});

test("a hung status request cannot hold the token past its deadline", async (t) => {
  const { bus, advance } = await fixture(t);
  const { room } = start(bus, ["A", "B"]);
  let finish;
  const blocked = new Promise((resolve) => { finish = resolve; });
  const woken = [];
  const runtime = createRuntime(bus, {
    state: (session) => session === "A" ? blocked : { state: "idle" },
    wake: async (task) => { woken.push(task.session_id); },
  });
  advance(3000);
  const first = runtime.tick();
  advance(7000);
  await runtime.tick();
  await runtime.tick();
  assert.deepEqual(woken, ["B"]);
  finish({ state: "idle" });
  await first;
  assert.deepEqual(woken, ["B"]);
  assert.deepEqual(bus.history(room).map((entry) => entry.kind), ["topic", "timeout"]);
});

test("idle scheduling performs one fallback scan every five seconds and stops cleanly", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  let now = 0;
  let scans = 0;
  let closed = false;
  const bus = {
    now: () => now,
    schedule: () => { scans += 1; return []; },
    close: () => { closed = true; },
  };
  const runtime = createRuntime(bus, {});
  runtime.run();
  assert.equal(scans, 1);
  now = 4999;
  t.mock.timers.tick(4999);
  assert.equal(scans, 1);
  now += 1;
  t.mock.timers.tick(1);
  assert.equal(scans, 2);
  await runtime.stop();
  now += 5000;
  t.mock.timers.tick(5000);
  assert.equal(scans, 2);
  assert.equal(closed, true);
});

const inline = { retryable: true, includeDelta: true };

test("the right wake receipt permits a direct speech and an empty delta permits a direct vote", async (t) => {
  const fx = await fixture(t);
  const { bus } = fx;
  const { room } = start(bus, ["A", "B"]);
  fx.advance(3000);
  const owner = bus.dispatch(room, 1, "idle", inline).offer;
  assert.deepEqual(owner.entries.map((event) => event.text), ["Opening topic"]);
  assert.equal(bus.room(room).read_through, null);
  assert.throws(() => bus.say("A", { room, turn: 1, text: "Missing receipt" }), /mybuddies_read/);
  assert.throws(() => bus.say("A", { room, turn: 1, text: "Wrong receipt", receipt: "invented" }), /receipt is invalid/);
  assert.throws(() => bus.read("B", { room, turn: 1, receipt: owner.receipt }), /belongs to another/);
  assert.equal(bus.say("A", { room, turn: 1, receipt: owner.receipt, text: "Direct speech" }).holder, "B");
  const peer = bus.dispatch(room, 2, "idle", inline).offer;
  assert.throws(() => bus.pass("B", { room, turn: 2, receipt: owner.receipt, outcome: "ignore_me" }), /receipt is invalid/);
  const ignored = bus.pass("B", { room, turn: 2, receipt: peer.receipt, outcome: "ignore_me" });
  assert.equal(ignored.phase, "summary");
  const summary = bus.dispatch(room, 3, "idle", inline).offer;
  assert.deepEqual(summary.entries.map((event) => event.text), ["Opening topic", "Direct speech"]);
  assert.equal(bus.say("A", { room, turn: 3, receipt: summary.receipt, text: "Final summary" }).phase, "sleeping");
});

test("new messages invalidate direct commitment and can be paged from the offered sequence", async (t) => {
  const fx = await fixture(t);
  const { bus } = fx;
  const { room, turn } = start(bus, ["A", "B"]);
  fx.advance(3000);
  const { offer } = bus.dispatch(room, turn, "idle", inline);
  for (let i = 0; i < 5; i++) bus.post("A", { room, text: `New ${i}` });
  assert.throws(() => bus.say("A", { room, turn, receipt: offer.receipt, text: "Stale" }), /newer entries/);
  assert.throws(() => bus.pass("A", { room, turn, receipt: offer.receipt, outcome: "ignore_me" }), /newer entries/);
  assert.throws(() => bus.read("A", { room, turn, receipt: offer.receipt, after: 3 }), /Use after=1/);
  const first = bus.read("A", { room, turn, receipt: offer.receipt });
  assert.deepEqual(first.entries.map((entry) => entry.text), ["New 0", "New 1", "New 2"]);
  assert.equal(first.more, true);
  assert.throws(() => bus.say("A", { room, turn, receipt: offer.receipt, text: "Partial refresh" }), /newer entries/);
  const second = bus.read("A", { room, turn, after: first.nextAfter });
  assert.deepEqual(second.entries.map((entry) => entry.text), ["New 3", "New 4"]);
  assert.equal(bus.say("A", { room, turn, receipt: offer.receipt, text: "Fresh" }).published, 7);
});

test("restart reuses the exact short delta and never expands an already claimed reference wake", async (t) => {
  const fx = await fixture(t);
  const original = fx.bus;
  const { room, turn } = original.start({ members: roster(["A", "B"]), topic: "Opening", maxRounds: 2, turnMs: 30_000 });
  const old = original.start({ members: roster(["C", "D"]), topic: "Legacy wake", maxRounds: 2, turnMs: 30_000 });
  fx.advance(3000);
  const { offer } = original.dispatch(room, turn, "idle", inline);
  assert.deepEqual(original.dispatch(old.room, 1, "idle", { retryable: true }), { attempt: 1 });
  original.post("A", { room, text: "Appended after claim" });
  fx.close(original);
  const replacement = await fx.open();
  fx.advance(8000);
  const recovered = replacement.dispatch(room, turn, "idle", inline);
  assert.equal(recovered.attempt, 2);
  assert.equal(JSON.stringify(recovered.offer), JSON.stringify(offer));
  assert.equal(replacement.dispatch(old.room, 1, "idle", inline).attempt, 2);
  assert.equal(replacement.read("A", { room, turn, receipt: offer.receipt }).entries[0].text, "Appended after claim");
});

test("inline wake falls back to pages on either the UTF-8 byte limit or entry count", async (t) => {
  const fx = await fixture(t);
  const { bus } = fx;
  const long = bus.start({ members: roster(["A", "B"]), topic: "中".repeat(2000), maxRounds: 3, turnMs: 30_000 });
  const many = start(bus, ["C", "D"]);
  for (let i = 0; i < 16; i++) bus.post("C", { room: many.room, text: `Update ${i}` });
  fx.advance(3000);
  assert.equal(bus.dispatch(long.room, 1, "idle", inline).attempt, 1);
  assert.equal(bus.dispatch(many.room, 1, "idle", inline).attempt, 1);
  assert.equal(readAll(bus, "A")[0].text.length, 2000);
  assert.equal(readAll(bus, "C").length, 17);
  assert.equal(bus.say("C", { room: many.room, turn: 1, text: "After regular pagination" }).holder, "D");
});

test("an all-busy sweep survives restart without burning the round budget", async (t) => {
  const fx = await fixture(t);
  const { bus } = fx;
  const { room } = start(bus, ["A", "B"], 1);
  fx.advance(3000);
  bus.dispatch(room, 1, "busy");
  bus.dispatch(room, 2, "busy");
  assert.deepEqual(bus.status("A").waitingFor, ["A", "B"]);
  assert.equal(bus.status("A", undefined, { internal: true }).turnsLeft, 2);
  assert.equal(bus.status("A").deadline, null);
  fx.close(bus);
  const replacement = await fx.open();
  const calls = [];
  const state = { A: "busy", B: "busy" };
  const runtime = createRuntime(replacement, {
    state: async (id) => { calls.push(id); return { state: state[id] }; },
  });
  fx.advance(250);
  await runtime.tick();
  assert.deepEqual(calls, ["A", "B"]);
  fx.advance(4999);
  await runtime.tick();
  assert.deepEqual(calls, ["A", "B"]);
  state.B = "idle";
  runtime.sessionSettled("B");
  await runtime.tick();
  assert.equal(replacement.status("A").phase, "discussion");
  assert.equal(replacement.status("A").holder, "A");
  assert.equal(replacement.status("A", undefined, { internal: true }).turnsLeft, 2);
  assert.equal(replacement.history(room).at(-1).author, "B");
});

test("explicit busy windows park mixed sweeps and suppress host probes until their expiry", async (t) => {
  const { bus, advance } = await fixture(t);
  const { room } = start(bus, ["A", "B"], 1);
  bus.availability("B", { room, busySeconds: 2 });
  readAll(bus, "A");
  bus.pass("A", { room, turn: 1, outcome: "ignore_me" });
  bus.dispatch(room, 2, "expire");
  const parked = bus.status("A", undefined, { internal: true });
  assert.deepEqual(parked.waitingFor, ["B"]);
  assert.equal(parked.turnsLeft, 1);
  let probes = 0;
  const runtime = createRuntime(bus, {
    state: async () => { probes++; return { state: "idle" }; },
  });
  advance(250);
  await runtime.tick();
  assert.equal(probes, 0);
  assert.equal(bus.schedule()[0].ready_at, 12_000);
  advance(1750);
  await runtime.tick();
  assert.equal(probes, 1);
  assert.equal(bus.status("A").phase, "discussion");
});

test("pause invalidates a delivered wake, reissues the same seat, and fences an operator skip", async (t) => {
  const { bus, advance } = await fixture(t);
  const { room } = start(bus, ["A", "B"]);
  advance(3000);
  const { offer } = bus.dispatch(room, 1, "idle", inline);
  assert.throws(() => bus.control("B", { room, action: "pause" }), /opening session/);
  const paused = bus.control("A", { room, action: "pause" });
  const pausedBudget = bus.status("A", undefined, { internal: true }).turnsLeft;
  assert.equal(paused.phase, "paused");
  assert.equal(paused.pausedFrom, "discussion");
  assert.equal(paused.deadline, null);
  assert.equal(bus.control("A", { room, action: "pause" }).turn, paused.turn);
  assert.deepEqual(bus.schedule(), []);
  assert.throws(() => bus.say("A", { room, turn: 1, receipt: offer.receipt, text: "Late" }), /token/);
  bus.post("A", { room, text: "Added while paused" });
  advance(20_000);
  const resumed = bus.control("A", { room, action: "resume" });
  assert.equal(bus.status("A", undefined, { internal: true }).turnsLeft, pausedBudget);
  assert.equal(resumed.holder, "A");
  assert.equal(resumed.deadline, bus.now() + 10000);
  assert.deepEqual(readAll(bus, "A").map((entry) => entry.text), ["Opening topic", "Added while paused"]);
  assert.throws(() => bus.control("A", { room, action: "skip" }), /exact turn/);
  assert.throws(() => bus.control("A", { room, action: "skip", turn: 1 }), /different turn/);
  assert.equal(bus.control("A", { room, action: "skip", turn: resumed.turn }).holder, "B");
  assert.equal(bus.history(room).at(-1).kind, "operator_skip");
});

test("pausing a waiting room preserves its blockers and a new topic releases the wait", async (t) => {
  const { bus, advance } = await fixture(t);
  const { room } = start(bus, ["A", "B"]);
  advance(3000);
  bus.dispatch(room, 1, "busy");
  bus.dispatch(room, 2, "busy");
  const parked = bus.status("A");
  assert.equal(parked.phase, "waiting");
  assert.equal(bus.control("A", { room, action: "pause" }).pausedFrom, "waiting");
  assert.equal(bus.recheckParked(room, parked.turn, "A"), false);
  const waiting = bus.control("A", { room, action: "resume" });
  assert.equal(waiting.phase, "waiting");
  assert.deepEqual(waiting.waitingFor, ["A", "B"]);
  assert.equal(bus.post("A", { room, text: "An additional question" }).phase, "discussion");
  assert.equal(bus.status("A").waitingFor, undefined);
});

test("a new topic in a paused wait clears old votes and resumes at the same seat", async (t) => {
  const { bus } = await fixture(t);
  const { room } = start(bus, ["A", "B"]);
  readAll(bus, "A");
  bus.pass("A", { room, turn: 1, outcome: "ignore_me" });
  bus.availability("B", { room, busySeconds: 60 });
  const waiting = bus.status("A", undefined, { internal: true });
  assert.equal(waiting.phase, "waiting");
  assert.deepEqual(waiting.waitingFor, ["B"]);
  bus.control("A", { room, action: "pause" });
  const updated = bus.post("A", { room, text: "A question needs attention while B works" });
  assert.equal(updated.phase, "paused");
  assert.equal(updated.pausedFrom, "discussion");
  assert.ok(updated.members.every((member) => !member.ignoredCurrentRevision));
  const resumed = bus.control("A", { room, action: "resume" });
  assert.equal(resumed.holder, "A");
  assert.equal(bus.status("A", undefined, { internal: true }).turnsLeft, waiting.turnsLeft);
  assert.equal(speak(bus, "A", "An immediate answer is available").holder, "B");
});

test("an exact publication and explicit pass replay across reopen without moving the token", async (t) => {
  const fx = await fixture(t);
  const { bus } = fx;
  const { room } = start(bus, ["A", "B"]);
  fx.advance(3000);
  const { offer } = bus.dispatch(room, 1, "idle", inline);
  const speech = { room, turn: 1, receipt: offer.receipt, text: "Durable speech" };
  const passed = { room, turn: 2, outcome: "pass" };
  const sent = bus.say("A", speech);
  const vote = bus.pass("B", passed);
  fx.close(bus);
  const reopened = await fx.open();
  assert.equal(reopened.say("A", speech).published, sent.published);
  assert.equal(reopened.say("A", speech).replayed, true);
  assert.equal(reopened.pass("B", passed).accepted, vote.accepted);
  assert.equal(reopened.pass("B", passed).replayed, true);
  assert.throws(() => reopened.say("A", { ...speech, text: "Changed" }), /token/);
  assert.throws(() => reopened.say("B", speech), /token/);
  assert.throws(() => reopened.pass("B", { ...passed, outcome: "busy" }), /token/);
  assert.equal(reopened.status("A").turn, 3);
  assert.deepEqual(reopened.history(room).map((event) => event.kind), ["topic", "speech", "pass"]);
  reopened.archive("A", room);
  assert.equal(reopened.say("A", speech).replayed, true);
});

test("competing writers across eight processes commit once in each of twelve rooms", { timeout: 15000 }, async (t) => {
  const fx = await fixture(t);
  const { bus } = fx;
  const rooms = Array.from({ length: 12 }, (_, index) => {
    const owner = `owner-${index}`;
    const { room } = start(bus, [owner, `peer-${index}`]);
    readAll(bus, owner);
    return { room, owner, turn: 1, text: "Shared result" };
  });
  const worker = `
    import { setTimeout } from "node:timers/promises";
    const [source, path, payload, startAt, index] = process.argv.slice(1);
    const { openBus } = await import(source);
    const rooms = JSON.parse(payload);
    const bus = await openBus(path, { clock: () => 10000 });
    try {
      await setTimeout(Math.max(0, Number(startAt) - Date.now()));
      const offset = Number(index) % rooms.length;
      const outcomes = [...rooms.slice(offset), ...rooms.slice(0, offset)].map(({owner, ...args}) => {
        const result = bus.say(owner, args);
        let conflict = false;
        try {
          bus.say(owner, { ...args, text: "Conflicting result" });
        } catch (error) {
          if (!error.message.includes("token is no longer valid")) throw error;
          conflict = true;
        }
        return { seq: result.published, replayed: Boolean(result.replayed), conflict };
      });
      console.log(JSON.stringify(outcomes));
    } finally { bus.close(); }
  `;
  const startAt = Date.now() + 400;
  const outcomes = await Promise.all(Array.from({ length: 8 }, async (_, index) => {
    const { stdout } = await runNode(process.execPath, ["--input-type=module", "-e", worker, "--",
      storeSource, fx.path, JSON.stringify(rooms), String(startAt), String(index)], { timeout: 10000 });
    return JSON.parse(stdout);
  }));
  const committed = outcomes.flat();
  assert.equal(committed.length, 96);
  assert.equal(committed.filter((result) => result.replayed).length, 84);
  assert.ok(committed.every((result) => result.seq === 2 && result.conflict));
  for (const { room, owner } of rooms) {
    assert.equal(bus.status(owner, room).turn, 2);
    assert.deepEqual(bus.history(room).map((event) => event.kind), ["topic", "speech"]);
  }
  assert.equal(bus.get("PRAGMA integrity_check").integrity_check, "ok");
  assert.deepEqual(bus.all("PRAGMA foreign_key_check"), []);
});

test("a process killed directly after commit can be retried without duplicating publication", async (t) => {
  const fx = await fixture(t);
  const { bus } = fx;
  const { room, turn } = start(bus, ["A", "B"]);
  readAll(bus, "A");
  const writer = `
    const [source, path, room] = process.argv.slice(1);
    const { openBus } = await import(source);
    const bus = await openBus(path, { clock: () => 10000 });
    bus.say("A", { room, turn: 1, text: "Before acknowledgement" });
    if (process.platform === "win32") process.exit(74);
    process.kill(process.pid, "SIGKILL");
  `;
  await assert.rejects(
    runNode(process.execPath, ["--input-type=module", "-e", writer, "--", storeSource, fx.path, room]),
    (error) => error.signal === "SIGKILL" || error.code === 74,
  );
  const reopened = await fx.open();
  const retried = reopened.say("A", { room, turn, text: "Before acknowledgement" });
  assert.equal(retried.published, 2);
  assert.equal(retried.replayed, true);
  assert.equal(retried.holder, "B");
  assert.equal(reopened.history(room).filter((event) => event.kind === "speech").length, 1);
});

test("operator diagnostics and concurrent backup work while the WAL database is open", async (t) => {
  const fx = await fixture(t);
  const project = projectDirectory(undefined, dirname(fx.path));
  const stateDirectory = join(project, "state");
  const key = process.platform === "win32" ? project.toLowerCase() : project;
  const hash = createHash("sha256").update(key).digest("hex");
  const path = join(stateDirectory, hash, "bus.sqlite");
  const snapshot = join(project, "snapshot.sqlite");
  const live = await fx.open(path);
  const { room } = start(live, ["owner", "peer"]);
  speak(live, "owner", "Already stored in the WAL");
  live.control("owner", { room, action: "pause" });
  const inspect = fileURLToPath(new URL("../inspect.js", import.meta.url));
  const run = async (...args) => {
    const { stdout } = await runNode(process.execPath, [inspect, "--project", project, ...args], {
      env: { ...process.env, MYBUDDIES_STATE_DIR: stateDirectory },
    });
    return JSON.parse(stdout);
  };
  assert.deepEqual((await run("doctor")).phases, [{ phase: "paused", count: 1 }]);
  const copies = await Promise.allSettled([run("backup", snapshot), run("backup", snapshot)]);
  assert.equal(copies.filter((result) => result.status === "fulfilled").length, 1);
  const copy = await openBus(snapshot, { readOnly: true });
  try {
    assert.equal(copy.inspect(room).phase, "paused");
    assert.equal(copy.history(room)[1].text, "Already stored in the WAL");
    assert.equal(copy.get("PRAGMA quick_check").quick_check, "ok");
  } finally {
    copy.close();
  }
});

test("concurrent V2 starts reserve the roster before creating sessions and coalesce matching requests", async (t) => {
  const { bus, open } = await fixture(t);
  const other = await open();
  let release;
  const blocked = new Promise((resolve) => { release = resolve; });
  let started;
  const bothStarted = new Promise((resolve) => { started = resolve; });
  const created = [];
  const host = {
    exists: async () => true,
    creationLocation: { directory: "/workspace/test", workspaceID: "test" },
    async ensureCreated(member) {
      created.push(member.session_id);
      if (created.length === 2) started();
      await blocked;
    },
  };
  const first = createRuntime(bus, host);
  const second = createRuntime(other, host);
  const request = { topic: "One room", peers: [{ name: "A" }, { name: "B" }, { name: "Shared", session: "shared" }] };
  const opened = first.invoke("mybuddies_start", "owner", request);
  try {
    await bothStarted;
    const provisional = bus.status("owner");
    assert.equal(provisional.phase, "starting");
    assert.equal(provisional.turn, 0);
    assert.equal(provisional.deadline, null);
    assert.equal(provisional.yourTurn, false);
    assert.deepEqual(provisional.members.slice(1, 3).map((member) => member.session), created);
    assert.ok(created.every((id) => id.startsWith("ses_mybuddies_")));
    const replay = await second.invoke("mybuddies_start", "owner", { ...request, name: "main" });
    assert.equal(replay.room, provisional.room);
    assert.equal(replay.phase, "starting");
    const conflict = await second.invoke("mybuddies_start", "other-owner", { topic: "Another room", peers: [{ name: "Shared", session: "shared" }] });
    assert.equal(conflict.ok, true);
    assert.deepEqual(conflict.queued.map((entry) => entry.session), ["shared"]);
    assert.equal(bus.list().length, 1);
  } finally {
    release();
  }
  const live = await opened;
  assert.ok(live.ok);
  assert.equal(live.turn, 1);
  assert.equal(live.phase, "discussion");
  assert.equal((await second.invoke("mybuddies_start", "owner", request)).room, live.room);
  assert.equal(created.length, 2);
  assert.equal(bus.history(live.room).filter((event) => event.kind === "topic").length, 1);
});

test("restart adopts partially created V2 sessions and fences a stale startup acknowledgement", async (t) => {
  const fx = await fixture(t);
  const { bus } = fx;
  const members = [
    { session: "owner", name: "Main", auto: true, agent: null },
    { session: "ses_first", name: "First", auto: true, agent: null, needsCreation: true },
    { session: "ses_second", name: "Second", auto: true, agent: null, needsCreation: true },
  ];
  const location = { directory: "/workspace/reserved" };
  const { room } = bus.start({ members, topic: "Recovered", maxRounds: 2, turnMs: 10_000,
    request: { location, digest: "original" } });
  const claim = bus.claimStart(room);
  assert.equal(claim.attempt, 1);
  const existing = new Set(["ses_first"]);
  fx.close(bus);
  const restarted = await fx.open();
  const attempts = [];
  const runtime = createRuntime(restarted, {
    exists: async () => true,
    creationLocation: { directory: "/workspace/another-checkout" },
    async ensureCreated(member, actualLocation, planRoom) {
      assert.deepEqual(actualLocation, location);
      assert.equal(planRoom, room);
      attempts.push(member.session_id);
      existing.add(member.session_id);
    },
  });
  fx.advance(14_999);
  await runtime.tick();
  assert.equal(attempts.length, 0);
  fx.advance(1);
  await runtime.tick();
  assert.deepEqual(attempts, ["ses_first", "ses_second"]);
  assert.deepEqual([...existing], ["ses_first", "ses_second"]);
  assert.equal(restarted.finishStart(room, 1, "late result"), false);
  const roomStatus = restarted.status("owner");
  assert.equal(roomStatus.phase, "discussion");
  assert.equal(roomStatus.holder, "Main");
  assert.equal(roomStatus.turn, 1);
  assert.equal(roomStatus.deadline, restarted.now() + 10_000);
});

test("persistent startup failure stops automatic retries and manual resume keeps the original reservation", async (t) => {
  const { bus, advance } = await fixture(t);
  let fail = true;
  const ids = new Set();
  const runtime = createRuntime(bus, {
    exists: async () => true,
    creationLocation: { directory: "/workspace/test" },
    async ensureCreated(member) {
      ids.add(member.session_id);
      if (fail) throw new Error("Backend rejected creation");
    },
  });
  const args = { topic: "Retry safely", peers: [{ name: "New" }] };
  const status = await runtime.invoke("mybuddies_start", "owner", args);
  assert.equal(status.phase, "starting");
  assert.equal(status.creationAttempts, 1);
  assert.equal(status.reason, "creation_retry");
  for (const delay of [1000, 2000, 4000, 8000]) {
    advance(delay);
    await runtime.tick();
  }
  const failure = bus.status("owner");
  assert.equal(failure.phase, "start_failed");
  assert.equal(failure.creationAttempts, 5);
  assert.equal(failure.creationError, "Backend rejected creation");
  assert.deepEqual(bus.schedule(), []);
  advance(60_000);
  await runtime.tick();
  assert.equal(bus.status("owner").creationAttempts, 5);
  assert.equal((await runtime.invoke("mybuddies_start", "owner", args)).phase, "start_failed");
  fail = false;
  bus.control("owner", { room: status.room, action: "resume" });
  await runtime.tick();
  assert.equal(bus.status("owner").room, status.room);
  assert.equal(bus.status("owner").phase, "discussion");
  assert.equal(ids.size, 1);
});

test("closing a pending start releases reservations and cannot be undone by late create results", async (t) => {
  const { bus } = await fixture(t);
  let creation;
  const started = new Promise((resolve) => { creation = resolve; });
  let finish;
  const blocked = new Promise((resolve) => { finish = resolve; });
  const runtime = createRuntime(bus, {
    exists: async () => true,
    creationLocation: { directory: "/workspace/test" },
    async ensureCreated() { creation(); await blocked; },
  });
  const request = { topic: "Cancelable", peers: [{ name: "New" }, { name: "Existing", session: "shared" }] };
  const pending = runtime.invoke("mybuddies_start", "owner", request);
  await started;
  const id = bus.status("owner").room;
  try {
    assert.equal(bus.archive("owner", id).phase, "closed");
    assert.equal(bus.hasLiveMembership("shared"), false);
    assert.equal(bus.hasLiveMembership("owner"), false);
  } finally {
    finish();
  }
  assert.equal((await pending).phase, "closed");
  assert.equal(bus.inspect(id).phase, "closed");
});

test("a final crashed provisioning attempt does not restart automatically or accept a stale success", async (t) => {
  const { bus, advance } = await fixture(t);
  const { room } = bus.start({ members: roster(["A", "B"]), topic: "Activating", maxRounds: 2, turnMs: 10000,
    request: { location: { directory: "/test" }, digest: "request" } });
  for (const attempt of [1, 2, 3, 4, 5]) {
    assert.equal(bus.claimStart(room).attempt, attempt);
    advance(15000);
    assert.equal(bus.finishStart(room, attempt), false);
  }
  assert.equal(bus.claimStart(room), null);
  assert.equal(bus.inspect(room).phase, "start_failed");
  assert.equal(bus.inspect(room).creationAttempts, 5);
  assert.deepEqual(bus.schedule(), []);
  bus.control("A", { room, action: "resume" });
  assert.equal(bus.claimStart(room).attempt, 6);
  assert.equal(bus.finishStart(room, 5), false);
  assert.equal(bus.finishStart(room, 6), true);
  assert.equal(bus.inspect(room).phase, "discussion");
});

test("eight independent writers agree on one room, roster and provisioning lease", { timeout: 15000 }, async (t) => {
  const fx = await fixture(t);
  const worker = `
    import { setTimeout } from "node:timers/promises";
    const [source, path, startAt, index] = process.argv.slice(1);
    const { openBus } = await import(source);
    const bus = await openBus(path, { clock: () => 10000 });
    try {
      await setTimeout(Math.max(0, Number(startAt) - Date.now()));
      const members = [
        { session: "opening", name: "Main", auto: true, agent: null },
        { session: "shared", name: "Existing", auto: false, agent: null },
        { session: "ses_candidate_" + index, name: "New", auto: true, agent: null, needsCreation: true },
      ];
      const result = bus.start({ members, topic: "Durable start", maxRounds: 4, turnMs: 90000,
        request: { digest: "shared request", location: { directory: "/tests" } } });
      console.log(JSON.stringify({
        room: result.room, roster: result.members.map((member) => member.session),
        ownsLease: Boolean(bus.claimStart(result.room)),
      }));
    } finally { bus.close(); }
  `;
  const startAt = Date.now() + 400;
  const outcomes = await Promise.all(Array.from({ length: 8 }, async (_, index) => {
    const { stdout } = await runNode(process.execPath, ["--input-type=module", "-e", worker, "--",
      storeSource, fx.path, String(startAt), String(index)], { timeout: 10000 });
    return JSON.parse(stdout);
  }));
  assert.equal(new Set(outcomes.map(({ room }) => room)).size, 1);
  assert.equal(new Set(outcomes.map(({ roster: members }) => JSON.stringify(members))).size, 1);
  assert.equal(outcomes.filter(({ ownsLease }) => ownsLease).length, 1);
  assert.equal(fx.bus.list().length, 1);
  assert.equal(fx.bus.history(outcomes[0].room).length, 1);
  assert.deepEqual(fx.bus.all("PRAGMA foreign_key_check"), []);
});

test("revision votes survive two waits and skip a manual voter without a host request or turn charge", async (t) => {
  const { bus, advance } = await fixture(t);
  const { room } = start(bus, ["A", "B", "C"]);
  bus.availability("B", { room, busySeconds: 60 });
  advance(3000);
  bus.dispatch(room, 1, "busy");
  readAll(bus, "B");
  bus.pass("B", { room, turn: 2, outcome: "ignore_me" });
  bus.dispatch(room, 3, "busy");
  assert.deepEqual(bus.status("A").waitingFor, ["A", "C"]);
  assert.equal(bus.status("B").members[1].ignoredCurrentRevision, true);
  assert.equal(bus.recheckParked(room, 4, "C"), true);
  bus.dispatch(room, 5, "busy");
  bus.availability("B", { room, busySeconds: 30 });
  const before = bus.status("B", undefined, { internal: true });
  let statusRequests = 0;
  const runtime = createRuntime(bus, { state: async () => { statusRequests++; return "idle"; } });
  assert.equal(before.turn, 6);
  await runtime.tick();
  const after = bus.status("C", undefined, { internal: true });
  assert.equal(after.holder, "C");
  assert.equal(after.turnsLeft, before.turnsLeft);
  assert.equal(statusRequests, 0);
  assert.equal(bus.history(room).at(-1).kind, "already_ignored");
  readAll(bus, "C");
  bus.pass("C", { room, turn: 7, outcome: "ignore_me" });
  assert.deepEqual(bus.status("A").waitingFor, ["A"]);
  assert.equal(bus.recheckParked(room, 8, "A"), true);
  readAll(bus, "A");
  const summary = bus.pass("A", { room, turn: 9, outcome: "ignore_me" });
  assert.equal(summary.phase, "summary");
  assert.equal(summary.reason, "all_ignored");
  assert.equal(summary.members.filter((member) => member.ignoredCurrentRevision).length, 3);
});

test("new content invalidates every previous vote and cancels a stale scheduled vote skip", async (t) => {
  const { bus, advance } = await fixture(t);
  const { room } = start(bus, ["A", "B"]);
  readAll(bus, "A");
  bus.pass("A", { room, turn: 1, outcome: "ignore_me" });
  bus.dispatch(room, 2, "busy");
  assert.equal(bus.control("A", { room, action: "resume" }).holder, "A");
  const stale = bus.schedule()[0];
  assert.equal(stale.repeat_vote, 1);
  bus.post("A", { room, text: "Fresh topic" });
  bus.dispatch(room, stale.turn, "expire");
  assert.equal(bus.status("A").turn, stale.turn);
  assert.equal(bus.status("A").members[0].ignoredCurrentRevision, false);
  readAll(bus, "A");
  bus.pass("A", { room, turn: stale.turn, outcome: "ignore_me" });
  speak(bus, "B", "New speech");
  assert.deepEqual(bus.status("A").members.map((member) => member.ignoredCurrentRevision), [false, true]);
  advance(50);
  assert.equal(bus.schedule()[0].repeat_vote, 0);
});

test("withdrawing a vote in a paused wait reopens on resume and replay never restores the vote", async (t) => {
  const { bus } = await fixture(t);
  const { room } = start(bus, ["A", "B"]);
  const oldVote = { room, turn: 1, outcome: "ignore_me" };
  readAll(bus, "A");
  bus.pass("A", oldVote);
  bus.dispatch(room, 2, "busy");
  bus.control("A", { room, action: "pause" });
  const status = bus.availability("A", { room, reconsider: true });
  assert.equal(status.phase, "paused");
  assert.equal(status.pausedFrom, "discussion");
  assert.equal(status.members[0].ignoredCurrentRevision, false);
  assert.equal(bus.pass("A", oldVote).replayed, true);
  assert.equal(bus.status("A").members[0].ignoredCurrentRevision, false);
  assert.equal(bus.control("A", { room, action: "resume" }).phase, "discussion");
  assert.equal(speak(bus, "A", "Proposed revision").holder, "B");
});

test("schema 5 migration carries only the active sequence of current-revision votes", async (t) => {
  const fx = await fixture(t);
  const { bus } = fx;
  const { room } = start(bus);
  readAll(bus, "A");
  bus.pass("A", { room, turn: 1, outcome: "ignore_me" });
  speak(bus, "B", "This changes the revision");
  readAll(bus, "C");
  const vote = { room, turn: 3, outcome: "ignore_me" };
  bus.pass("C", vote);
  const paused = bus.control("A", { room, action: "pause" });
  fx.close(bus);
  const legacy = new DatabaseSync(fx.path);
  try {
    legacy.exec(`ALTER TABLE member DROP COLUMN ignored_revision;
      ALTER TABLE room ADD COLUMN quiet INTEGER NOT NULL DEFAULT 0;
      ALTER TABLE room DROP COLUMN host_spectates;
      DROP TABLE meta;
      PRAGMA user_version=5;`);
    legacy.prepare("UPDATE room SET quiet=1 WHERE id=?").run(room);
  } finally {
    legacy.close();
  }
  const migrated = await fx.open();
  const recovered = migrated.status("A");
  assert.equal(recovered.turn, paused.turn);
  assert.equal(recovered.revision, paused.revision);
  assert.deepEqual(recovered.members.map((member) => member.ignoredCurrentRevision), [false, false, true]);
  assert.equal(migrated.pass("C", vote).replayed, true);
  assert.deepEqual(migrated.all("PRAGMA foreign_key_check"), []);
  migrated.control("A", { room, action: "resume" });
  for (const actor of ["A", "B"]) {
    const { turn } = migrated.status(actor);
    readAll(migrated, actor);
    migrated.pass(actor, { room, turn, outcome: "ignore_me" });
  }
  assert.equal(migrated.status("A").reason, "all_ignored");
});

test("spectating host keeps the pair rotation between peers and summarizes", async (t) => {
  const { bus } = await fixture(t);
  const { room } = bus.start({
    members: roster(["host", "dev", "reviewer"]),
    topic: "Pair review", maxRounds: 4, turnMs: 10_000, spectate: true,
  });
  const opening = bus.status("host", undefined, { internal: true });
  assert.equal(opening.hostSpectates, true);
  assert.equal(opening.holder, "dev");
  assert.equal(opening.turnsLeft, 8);
  assert.equal(opening.yourTurn, false);

  assert.equal(speak(bus, "dev", "Implementation").holder, "reviewer");
  assert.equal(speak(bus, "reviewer", "Feedback").holder, "dev");
  assert.equal(speak(bus, "dev", "Addressed").holder, "reviewer");

  readAll(bus, "reviewer");
  bus.pass("reviewer", { room, turn: bus.status("reviewer").turn, outcome: "ignore_me" });
  const summary = bus.status("host");
  assert.equal(summary.phase, "summary");
  assert.equal(summary.holder, "host");
  readAll(bus, "host");
  assert.equal(bus.say("host", { room, turn: summary.turn, text: "Done summary" }).phase, "sleeping");
});

test("spectating host keeps its moderator tools and never holds the discussion token", async (t) => {
  const { bus } = await fixture(t);
  const { room } = bus.start({
    members: roster(["host", "dev", "reviewer"]),
    topic: "Pair review", maxRounds: 2, turnMs: 10_000, spectate: true,
  });
  assert.equal(speak(bus, "dev", "Work").holder, "reviewer");
  const scheduled = bus.schedule().filter((task) => task.phase === "discussion");
  assert.ok(scheduled.length > 0);
  assert.ok(scheduled.every((task) => task.session_id !== "host"));
  bus.post("host", { room, text: "Extra context" });
  assert.equal(bus.control("host", { room, action: "pause" }).phase, "paused");
  assert.equal(bus.control("host", { room, action: "resume" }).phase, "discussion");
  assert.equal(bus.archive("host", room).phase, "closed");
});

test("pair waiting skips the host and counts only the peers", async (t) => {
  const { bus } = await fixture(t);
  const { room } = bus.start({
    members: roster(["host", "dev", "reviewer"]),
    topic: "Pair review", maxRounds: 4, turnMs: 10_000, spectate: true,
  });
  readAll(bus, "dev");
  bus.pass("dev", { room, turn: 1, outcome: "ignore_me" });
  bus.availability("reviewer", { room, busySeconds: 60 });
  const waiting = bus.status("host");
  assert.equal(waiting.phase, "waiting");
  assert.deepEqual(waiting.waitingFor, ["reviewer"]);
  bus.control("host", { room, action: "resume" });
  assert.equal(bus.status("host").holder, "dev");
});

test("a sleeping pair room reopens for the peers, not the host", async (t) => {
  const { bus } = await fixture(t);
  const { room } = bus.start({
    members: roster(["host", "dev", "reviewer"]),
    topic: "Pair review", maxRounds: 4, turnMs: 10_000, spectate: true,
  });
  for (const actor of ["dev", "reviewer"]) {
    const { turn } = bus.status(actor);
    readAll(bus, actor);
    bus.pass(actor, { room, turn, outcome: "ignore_me" });
  }
  const { turn } = bus.status("host");
  readAll(bus, "host");
  bus.say("host", { room, turn, text: "Summary" });
  bus.post("host", { room, text: "Follow-up" });
  const reopened = bus.status("host", undefined, { internal: true });
  assert.equal(reopened.phase, "discussion");
  assert.equal(reopened.holder, "dev");
  assert.equal(reopened.turnsLeft, 8);
});

test("the owner's opening turn is not skipped while its starting execution is still busy", async (t) => {
  const fx = await fixture(t);
  const { bus } = fx;
  const { room } = start(bus, ["A", "B", "C"]);
  const created = bus.room(room).created_at;
  fx.advance(3_100);
  const waiting = bus.dispatch(room, 1, "busy", { busySince: created - 2000 });
  assert.ok(waiting && waiting.waitUntil > bus.now());
  assert.equal(bus.status("A").holder, "A");
  assert.deepEqual(bus.dispatch(room, 1, "idle"), { attempt: 1 });
  const second = start(bus, ["D", "E", "F"]);
  const secondCreated = bus.room(second.room).created_at;
  fx.advance(3_100);
  assert.equal(bus.dispatch(second.room, 1, "busy", { busySince: secondCreated + 2000 }), null);
  assert.equal(bus.status("D").holder, "E");
});

test("mybuddies_sessions annotates each listed session with its live state", async (t) => {
  const { bus } = await fixture(t);
  const runtime = createRuntime(bus, {
    list: async () => ({ sessions: [{ id: "A", title: "Alpha" }, { id: "B", title: "Beta" }] }),
    state: async (id) => ({ state: id === "A" ? "idle" : "busy" }),
  });
  const result = await runtime.invoke("mybuddies_sessions", "me", {});
  assert.equal(result.ok, true);
  assert.deepEqual(result.sessions, [
    { id: "A", title: "Alpha", state: "idle" },
    { id: "B", title: "Beta", state: "busy" },
  ]);
});

test("an OpenCode 1 host graces the owner's opening turn without a busy timestamp", async (t) => {
  const fx = await fixture(t);
  const { bus } = fx;
  const { room } = start(bus, ["A", "B"]);
  fx.advance(3_100);
  const waiting = bus.dispatch(room, 1, "busy", { openingGrace: true });
  assert.ok(waiting && waiting.waitUntil > bus.now());
  assert.equal(bus.status("A").holder, "A");
  assert.deepEqual(bus.dispatch(room, 1, "idle", { openingGrace: true }), { attempt: 1 });
});

test("prune removes only archived rooms and keeps live ones intact", async (t) => {
  const { bus } = await fixture(t);
  const { room } = start(bus, ["A", "B"]);
  assert.throws(() => bus.prune(room), /archived/);
  bus.archive("A", room);
  const pruned = bus.prune(room);
  assert.equal(pruned.room, room);
  assert.ok(pruned.events > 0);
  assert.throws(() => bus.room(room), /not found/);
  assert.equal(bus.membershipState("A"), "none");
  const live = start(bus, ["C", "D"]);
  assert.equal(bus.status("C").phase, "discussion");
  assert.equal(bus.history(live.room).length, 1);
});

test("a member still executing past its deadline parks instead of losing the round", async (t) => {
  const fx = await fixture(t);
  const { bus } = fx;
  const { room } = start(bus, ["A", "B", "C"], 2);
  const running = new Set();
  const runtime = createRuntime(bus, {
    state: async (id) => ({ state: running.has(id) ? "busy" : "idle" }),
    wake: async () => {},
    isRunning: (id) => running.has(id),
  });
  assert.equal(speak(bus, "A", "Opening").holder, "B");
  fx.advance(3_100);
  await runtime.tick();
  running.add("B");
  fx.advance(10_000);
  await runtime.tick();
  assert.equal(bus.history(room).at(-1).kind, "busy");
  const held = bus.status("A", undefined, { internal: true });
  assert.equal(held.holder, "C");
  assert.equal(held.turnsLeft, 5);
  for (const actor of ["C", "A"]) {
    const { turn } = bus.status(actor);
    readAll(bus, actor);
    bus.pass(actor, { room, turn, outcome: "ignore_me" });
  }
  const parked = bus.status("A", undefined, { internal: true });
  assert.equal(parked.phase, "waiting");
  assert.deepEqual(parked.waitingFor, ["B"]);
  assert.equal(parked.turnsLeft, 3);
  running.delete("B");
  runtime.sessionSettled("B");
  await runtime.tick();
  const resumed = bus.status("A");
  assert.equal(resumed.phase, "discussion");
  assert.equal(resumed.holder, "B");
});

test("turnSeconds accepts long-thinking budgets up to six hours", async (t) => {
  const { bus } = await fixture(t);
  let created = 0;
  const runtime = createRuntime(bus, { create: async () => `peer-${++created}` });
  const opened = await runtime.invoke("mybuddies_start", "me", { topic: "T", peers: [{ name: "p" }], turnSeconds: 21600 });
  assert.equal(opened.ok, true);
  const rejected = await runtime.invoke("mybuddies_start", "me", { topic: "T2", peers: [{ name: "p2" }], turnSeconds: 21601 });
  assert.equal(rejected.ok, false);
});

test("say without a turn speaks normally for the token holder and posts for the off-turn opener", async (t) => {
  const { bus } = await fixture(t);
  const { room } = start(bus, ["A", "B", "C"]);
  readAll(bus, "A");
  assert.equal(bus.say("A", { room, text: "Opening without a turn" }).kind, "speech");
  assert.equal(bus.status("A").holder, "B");
  assert.equal(speak(bus, "B", "Point B").holder, "C");
  const posted = bus.say("A", { room, text: "An update while others hold the token" });
  assert.equal(posted.holder, "C");
  assert.equal(bus.history(room).at(-1).kind, "topic");
  assert.throws(() => bus.say("B", { room, text: "No token, not the opener" }), /token/);
});

test("the opening session wakes a sleeping room by speaking without a turn", async (t) => {
  const { bus } = await fixture(t);
  const { room } = start(bus, ["A", "B"]);
  for (const actor of ["A", "B"]) {
    const { turn } = bus.status(actor);
    readAll(bus, actor);
    bus.pass(actor, { room, turn, outcome: "ignore_me" });
  }
  const { turn } = bus.status("A");
  readAll(bus, "A");
  bus.say("A", { room, turn, text: "Summary" });
  const awakened = bus.say("A", { room, text: "Follow-up topic" });
  assert.equal(awakened.phase, "discussion");
  assert.equal(awakened.holder, "A");
  assert.equal(bus.history(room).at(-1).kind, "topic");
});

test("wake notices render the discussion for people and carry the receipt", () => {
  const text = wakeText(
    { name: "dev", id: "room-1", turn: 3, phase: "discussion" },
    { receipt: "abc-123", through: 2, entries: [
      { seq: 1, kind: "topic", author: "main", text: "Review the cache." },
      { seq: 2, kind: "speech", author: "reviewer", text: "TTL wins." },
    ] },
  );
  assert.match(text, /MyBuddies speaking token for dev, room room-1, turn 3 \(discussion\)/);
  assert.match(text, /议题 · main：\nReview the cache\./);
  assert.match(text, /reviewer：\nTTL wins\./);
  assert.match(text, /Receipt: abc-123/);
});

test("wake notices without a delta still show the latest discussion", () => {
  const text = wakeText(
    { name: "dev", id: "room-1", turn: 3, phase: "discussion" },
    null,
    { seq: 2, kind: "speech", author: "reviewer", text: "TTL wins." },
  );
  assert.match(text, /Latest from the discussion:\nreviewer：TTL wins\./);
});

test("the bus records its project path and prunes all closed rooms in one pass", async (t) => {
  const fx = await fixture(t);
  const { bus } = fx;
  const opened = await fx.open(fx.path, { project: "C:\\workspace\\项目" });
  assert.equal(opened.projectPath(), "C:\\workspace\\项目");
  const { room } = start(bus, ["A", "B"]);
  bus.archive("A", room);
  const second = start(bus, ["C", "D"]);
  bus.archive("C", second.room);
  assert.equal(bus.closedRooms().length, 2);
  assert.equal(bus.list().length, 2);
  const cleaned = bus.pruneClosed();
  assert.equal(cleaned.rooms, 2);
  assert.ok(cleaned.events > 0);
  assert.deepEqual(bus.list(), []);
  assert.throws(() => bus.room(room), /not found/);
});

test("any live member can wake a sleeping room by speaking", async (t) => {
  const { bus } = await fixture(t);
  const { room } = start(bus, ["A", "B"]);
  for (const actor of ["A", "B"]) {
    const { turn } = bus.status(actor);
    readAll(bus, actor);
    bus.pass(actor, { room, turn, outcome: "ignore_me" });
  }
  const { turn } = bus.status("A");
  readAll(bus, "A");
  bus.say("A", { room, turn, text: "Summary" });
  const awakened = bus.say("B", { room, text: "New lead from B" });
  assert.equal(awakened.phase, "discussion");
  assert.equal(awakened.holder, "B");
  assert.equal(bus.history(room).at(-1).kind, "topic");
});



test("a member can leave a room, freeing its seat for a new discussion", async (t) => {
  const { bus } = await fixture(t);
  const { room } = start(bus, ["A", "B", "C"]);
  const left = bus.leave("B", room);
  assert.equal(left.members.find((member) => member.name === "B").left, true);
  assert.equal(bus.hasLiveMembership("B"), false);
  assert.equal(bus.hasLiveMembership("A"), true);
  const fresh = start(bus, ["B", "D"]);
  assert.equal(fresh.phase, "discussion");
});

test("a member leaving while holding the token hands it to the next live member", async (t) => {
  const { bus } = await fixture(t);
  const { room } = start(bus, ["A", "B", "C", "D"]);
  assert.equal(speak(bus, "A", "Opening").holder, "B");
  const left = bus.leave("B", room);
  assert.equal(left.holder, "C");
  assert.equal(bus.history(room).at(-1).kind, "left");
  assert.equal(speak(bus, "C", "Point C").holder, "D");
  assert.equal(speak(bus, "D", "Point D").holder, "A");
});

test("an automatic member with an unknown state backs off instead of being woken", async (t) => {
  const fx = await fixture(t);
  const { bus } = fx;
  const { room } = start(bus, ["A", "B"]);
  const delivered = [];
  const runtime = createRuntime(bus, {
    state: async () => ({ state: "unknown" }),
    wake: async (task) => { delivered.push(task.session_id); },
  });
  fx.advance(3_100);
  await runtime.tick();
  assert.equal(delivered.length, 0);
  assert.equal(bus.room(room).wake_attempts, 0);
});

test("an idle manual member is woken to handle its turn", async (t) => {
  const fx = await fixture(t);
  const { bus } = fx;
  const { room } = start(bus, ["A", "B"], 4, false);
  const delivered = [];
  const runtime = createRuntime(bus, {
    state: async () => ({ state: "idle" }),
    wake: async (task, text, options) => { delivered.push({ session: task.session_id, resume: options?.resume }); },
  });
  fx.advance(3_100);
  await runtime.tick();
  assert.equal(delivered.length, 1);
  assert.equal(delivered[0].resume, true);
});

test("wake notices carry a descriptive summary in the display description", async (t) => {
  const fx = await fixture(t);
  const { bus } = fx;
  const { room } = start(bus, ["A", "B"], 4, false);
  const delivered = [];
  const runtime = createRuntime(bus, {
    state: async () => ({ state: "idle" }),
    wake: async (task, text, options) => { delivered.push(options?.description); },
  });
  fx.advance(3_100);
  await runtime.tick();
  assert.equal(delivered.length, 1);
  assert.match(delivered[0], /MyBuddies · 议题 · A 说：Opening topic/);
});

test("the display description strips a leading self-marker from the snippet", async (t) => {
  const fx = await fixture(t);
  const { bus } = fx;
  const { room } = start(bus, ["A", "B"], 4, false);
  const delivered = [];
  const runtime = createRuntime(bus, {
    state: async () => ({ state: "idle" }),
    wake: async (task, text, options) => { delivered.push(options?.description); },
  });
  fx.advance(3_100);
  await runtime.tick();
  readAll(bus, "A");
  bus.say("A", { room, turn: 1, text: "Opening" });
  readAll(bus, "B");
  bus.say("B", { room, turn: 2, text: "【B】新的说法" });
  fx.advance(3_100);
  await runtime.tick();
  assert.match(delivered.at(-1), /MyBuddies · B 说：新的说法/u);
});

test("starting a room needs no turn budget from the model", async (t) => {
  const { bus } = await fixture(t);
  let created = 0;
  const runtime = createRuntime(bus, { create: async () => `peer-${++created}` });
  const opened = await runtime.invoke("mybuddies_start", "me", { topic: "T", peers: [{ name: "p" }] });
  assert.equal(opened.ok, true);
  assert.equal(bus.room(opened.room).max_rounds, 1000);
  const rejected = await runtime.invoke("mybuddies_start", "me", { topic: "T2", peers: [{ name: "p2" }], maxRounds: 1001 });
  assert.equal(rejected.ok, false);
  assert.match(rejected.error, /Unrecognized field/);
});

test("a blocked member leaving a waiting room resumes it at the next live seat", async (t) => {
  const fx = await fixture(t);
  const { bus } = fx;
  const { room } = start(bus, ["A", "B", "C"], 2);
  assert.equal(speak(bus, "A", "Opening").holder, "B");
  fx.advance(10_000);
  bus.dispatch(room, 2, "busy");
  for (const actor of ["C", "A"]) {
    const { turn } = bus.status(actor);
    readAll(bus, actor);
    bus.pass(actor, { room, turn, outcome: "ignore_me" });
  }
  assert.equal(bus.status("A").phase, "waiting");
  assert.deepEqual(bus.status("A").waitingFor, ["B"]);
  const left = bus.leave("B", room);
  assert.equal(left.phase, "discussion");
  assert.equal(left.holder, "C");
  assert.equal(bus.history(room).at(-1).kind, "left");
});

test("the opener leaving transfers the room to the next live member", async (t) => {
  const { bus } = await fixture(t);
  const { room } = start(bus, ["A", "B", "C"]);
  const left = bus.leave("A", room);
  assert.equal(left.phase, "discussion");
  assert.equal(left.members.find((member) => member.name === "A").left, true);
  assert.equal(left.members.find((member) => member.name === "B").left, false);
  assert.equal(bus.archive("B", room).phase, "closed");
});

test("the opener leaving while holding the token hands off and transfers", async (t) => {
  const { bus } = await fixture(t);
  const { room } = start(bus, ["A", "B", "C"]);
  const left = bus.leave("A", room);
  assert.equal(left.phase, "discussion");
  assert.equal(left.holder, "B");
  assert.equal(bus.archive("B", room).phase, "closed");
});

test("the last opener leaving closes the room", async (t) => {
  const { bus } = await fixture(t);
  const { room } = start(bus, ["A", "B"]);
  bus.leave("B", room);
  const left = bus.leave("A", room);
  assert.equal(left.phase, "closed");
});

test("closing a room notifies only the members who have not left", async (t) => {
  const fx = await fixture(t);
  const { bus } = fx;
  const { room } = start(bus, ["A", "B", "C", "D"]);
  bus.leave("D", room);
  const notified = [];
  const runtime = createRuntime(bus, {
    notify: async (id, text, description) => { notified.push({ id, description }); },
  });
  const result = await runtime.invoke("mybuddies_close", "A", { room });
  assert.equal(result.ok, true);
  assert.deepEqual(notified.map((entry) => entry.id).sort(), ["B", "C"]);
  assert.equal(notified[0].description, "MyBuddies · 房间已关闭");
});

test("a member busy right after being resumed waits instead of being skipped", async (t) => {
  const fx = await fixture(t);
  const { bus } = fx;
  const { room } = start(bus, ["A", "B"]);
  assert.equal(speak(bus, "A", "Opening").holder, "B");
  const seq = bus.append(room, 2, "resumed", "B", "participant_available");
  fx.advance(100);
  const waiting = bus.dispatch(room, 2, "busy", { busySince: bus.now() - 50 });
  assert.ok(waiting && waiting.waitUntil > bus.now());
  assert.equal(bus.status("A").holder, "B");
  assert.equal(bus.history(room).at(-1).kind, "resumed");
  assert.deepEqual(bus.dispatch(room, 2, "idle"), { attempt: 1 });
});

test("any member can speak while the room waits for a busy participant", async (t) => {
  const fx = await fixture(t);
  const { bus } = fx;
  const { room } = start(bus, ["A", "B", "C"], 2);
  assert.equal(speak(bus, "A", "Opening").holder, "B");
  fx.advance(10_000);
  bus.dispatch(room, 2, "busy");
  for (const actor of ["C", "A"]) {
    const { turn } = bus.status(actor);
    readAll(bus, actor);
    bus.pass(actor, { room, turn, outcome: "ignore_me" });
  }
  assert.equal(bus.status("A").phase, "waiting");
  const spoken = bus.say("C", { room, text: "C has new findings while waiting" });
  assert.equal(spoken.phase, "discussion");
  assert.equal(bus.history(room).at(-1).kind, "topic");
  assert.equal(bus.history(room).at(-1).author, "C");
});

test("starting with a busy peer leaves an invitation instead of failing", async (t) => {
  const fx = await fixture(t);
  const { bus } = fx;
  start(bus, ["A", "B"], 1);
  let created = 0;
  const runtime = createRuntime(bus, { create: async () => `peer-${++created}` });
  const opened = await runtime.invoke("mybuddies_start", "me", { topic: "私聊", peers: [{ name: "B", session: "B" }] });
  assert.equal(opened.ok, true);
  assert.deepEqual(opened.queued.map((entry) => entry.session), ["B"]);
  const pending = bus.pendingInvitations("B");
  assert.equal(pending.length, 1);
  assert.equal(pending[0].topic, "私聊");
  const busyOwner = await runtime.invoke("mybuddies_start", "A", { topic: "x", peers: [{ name: "C" }] });
  assert.equal(busyOwner.ok, false);
});

test("closing or leaving delivers pending invitations to the member", async (t) => {
  const fx = await fixture(t);
  const { bus } = fx;
  const { room } = start(bus, ["A", "B"], 1);
  bus.invite("outsider", "outsider", "B", "想聊私事");
  const notified = [];
  const runtime = createRuntime(bus, {
    notify: async (id, text, description) => { notified.push({ id, text }); },
  });
  await runtime.invoke("mybuddies_close", "A", { room });
  const delivery = notified.find((entry) => entry.id === "B" && /想聊私事/.test(entry.text));
  assert.ok(delivery, JSON.stringify(notified));
  assert.equal(bus.pendingInvitations("B").length, 0);
});

test("prune removes delivered invitations", async (t) => {
  const fx = await fixture(t);
  const { bus } = fx;
  const invited = bus.invite("X", "X", "Y", "已读留言");
  bus.claimInvitation(invited);
  bus.markInvitationDelivered(invited);
  assert.equal(bus.pendingInvitations("Y").length, 0);
  const { room } = start(bus, ["A", "B"], 1);
  bus.archive("A", room);
  bus.pruneClosed();
  assert.equal(bus.get("SELECT COUNT(*) AS count FROM invitation").count, 0);
});

test("leaving delivers pending invitations only to the members actually released", async (t) => {
  const fx = await fixture(t);
  const { bus } = fx;
  const { room } = start(bus, ["A", "B"], 1);
  bus.invite("outsider", "outsider", "B", "想聊私事");
  const notified = [];
  const runtime = createRuntime(bus, {
    notify: async (id, text, description) => { notified.push({ id, text }); },
  });
  await runtime.invoke("mybuddies_leave", "A", { room });
  assert.ok(!notified.some((entry) => /想聊私事/.test(entry.text)), JSON.stringify(notified));
  assert.equal(bus.pendingInvitations("B").length, 1);
  await runtime.invoke("mybuddies_leave", "B", { room });
  const delivery = notified.find((entry) => entry.id === "B" && /想聊私事/.test(entry.text));
  assert.ok(delivery, JSON.stringify(notified));
  assert.equal(bus.pendingInvitations("B").length, 0);
});

test("leaving notifies only the last member left behind", async (t) => {
  const fx = await fixture(t);
  const { bus } = fx;
  const { room } = start(bus, ["A", "B", "C"]);
  const notified = [];
  const runtime = createRuntime(bus, {
    notify: async (id, text, description) => { notified.push({ id, text, description }); },
  });
  await runtime.invoke("mybuddies_leave", "B", { room });
  assert.equal(notified.length, 0);
  await runtime.invoke("mybuddies_leave", "C", { room });
  const delivery = notified.find((entry) => entry.id === "A" && /只剩你/.test(entry.text));
  assert.ok(delivery, JSON.stringify(notified));
  assert.equal(delivery.description, "MyBuddies · 成员离场");
});

test("every status view carries guidance telling the caller what to do next", async (t) => {
  const fx = await fixture(t);
  const { bus } = fx;
  const { room } = start(bus, ["A", "B", "C"]);
  assert.match(bus.status("A").guidance, /Your turn/);
  assert.match(bus.status("B").guidance, /A's turn/);
  assert.equal(speak(bus, "A", "Opening").holder, "B");
  assert.match(bus.status("B").guidance, /Your turn/);
  assert.match(bus.status("C").guidance, /B's turn/);
});

test("guidance reflects waiting, sleeping and summary states", async (t) => {
  const fx = await fixture(t);
  const { bus } = fx;
  const { room } = start(bus, ["A", "B"], 1);
  readAll(bus, "A");
  bus.pass("A", { room, turn: 1, outcome: "ignore_me" });
  bus.availability("B", { room, busySeconds: 60 });
  const waiting = bus.status("A");
  assert.match(waiting.guidance, /waiting for B/);
  bus.archive("A", room);
  const second = start(bus, ["A", "B"], 1);
  for (const actor of ["A", "B"]) {
    const { turn } = bus.status(actor);
    readAll(bus, actor);
    bus.pass(actor, { room: second.room, turn, outcome: "ignore_me" });
  }
  const summary = bus.status("A");
  assert.match(summary.guidance, /summarize|summary/i);
  readAll(bus, "A");
  bus.say("A", { room: second.room, turn: summary.turn, text: "Done" });
  assert.match(bus.status("B").guidance, /asleep|reopen/i);
});

test("a deleted session leaves its room automatically", async (t) => {
  const fx = await fixture(t);
  const { bus } = fx;
  const { room } = start(bus, ["A", "B", "C"]);
  const runtime = createRuntime(bus, {});
  runtime.memberDeleted("B");
  assert.equal(bus.hasLiveMembership("B"), false);
  assert.equal(bus.status("A").members.find((member) => member.name === "B").left, true);
  runtime.memberDeleted("C");
  assert.equal(bus.room(room).phase, "discussion");
  runtime.memberDeleted("A");
  assert.equal(bus.room(room).phase, "closed");
});

test("starting a room never asks the model for a turn budget", async (t) => {
  const fx = await fixture(t);
  const { bus } = fx;
  let created = 0;
  const runtime = createRuntime(bus, { create: async () => `peer-${++created}` });
  const opened = await runtime.invoke("mybuddies_start", "me", { topic: "T", peers: [{ name: "p" }] });
  assert.equal(opened.ok, true);
  assert.equal(bus.room(opened.room).max_rounds, 1000);
});

test("the model status view hides the internal turn budget", async (t) => {
  const { bus } = await fixture(t);
  const { room } = start(bus, ["A", "B"], 2);
  const status = bus.status("A");
  assert.equal("turnsLeft" in status, false);
  const audit = bus.status("A", room, { internal: true });
  assert.equal(audit.turnsLeft, 4);
});

test("a member still thinking at its deadline is waited for, not skipped", async (t) => {
  const fx = await fixture(t);
  const { bus } = fx;
  const { room } = start(bus, ["A", "B"]);
  assert.equal(speak(bus, "A", "Opening").holder, "B");
  fx.advance(10_000);
  const waiting = bus.dispatch(room, 2, "busy", { busySince: bus.now() - 1000 });
  assert.ok(waiting && waiting.waitUntil > bus.now());
  assert.equal(bus.status("A").holder, "B");
  assert.equal(bus.status("A").turn, 2);
  const { turn } = bus.status("B");
  readAll(bus, "B");
  assert.equal(bus.say("B", { room, turn, text: "终于说完了" }).published, 3);
});

test("a member idle past its deadline is still skipped as a timeout", async (t) => {
  const fx = await fixture(t);
  const { bus } = fx;
  const { room } = start(bus, ["A", "B"]);
  assert.equal(speak(bus, "A", "Opening").holder, "B");
  fx.advance(10_000);
  assert.equal(bus.dispatch(room, 2, "idle"), null);
  assert.equal(bus.history(room).at(-1).kind, "timeout");
  assert.equal(bus.status("A").holder, "A");
});

test("a speaker counts as having voiced its stance and is not woken for a formality vote", async (t) => {
  const fx = await fixture(t);
  const { bus } = fx;
  const { room } = start(bus, ["A", "B", "C"], 2);
  assert.equal(speak(bus, "A", "Opening").holder, "B");
  assert.equal(bus.status("A").members[0].ignoredCurrentRevision, true);
  fx.advance(10_000);
  bus.dispatch(room, 2, "busy");
  readAll(bus, "C");
  bus.pass("C", { room, turn: 3, outcome: "ignore_me" });
  bus.dispatch(room, 4, "expire");
  const parked = bus.status("A");
  assert.equal(parked.phase, "waiting");
  assert.deepEqual(parked.waitingFor, ["B"]);
  assert.equal(bus.history(room).filter((entry) => entry.kind === "already_ignored").length, 1);
});

test("an off-turn interjection never advances the cursor past unread peers", async (t) => {
  const fx = await fixture(t);
  const { bus } = fx;
  const { room } = start(bus, ["A", "B", "C"], 2);
  assert.equal(speak(bus, "A", "Opening").holder, "B");
  assert.equal(speak(bus, "B", "B的证据").holder, "C");
  bus.say("A", { room, text: "A的插播" });
  const base = bus.membership("A").cursor;
  const delta = bus.discussionAfter(room, base, 10);
  assert.ok(delta.some((entry) => entry.author === "B" && entry.text === "B的证据"), JSON.stringify(delta));
});

test("a wake delta hides the reader's own earlier entries but keeps peer entries", async (t) => {
  const fx = await fixture(t);
  const { bus } = fx;
  const { room } = start(bus, ["A", "B"], 2);
  assert.equal(speak(bus, "A", "Opening").holder, "B");
  bus.say("A", { room, text: "A的插播" });
  assert.equal(speak(bus, "B", "B的回应").holder, "A");
  const member = bus.membership("A");
  const offer = bus.wakeOffer(bus.room(room), member);
  const texts = offer.entries.map((entry) => entry.text);
  assert.ok(!texts.includes("A的插播"), JSON.stringify(texts));
  assert.ok(texts.includes("B的回应"), JSON.stringify(texts));
});

test("prune --older-than filters by archive time, not creation time", async (t) => {
  const fx = await fixture(t);
  const { bus } = fx;
  const stale = bus.start({ members: roster(["E", "F"]), topic: "Stale", turnMs: 10_000 });
  fx.advance(40 * 86400_000);
  bus.archive("E", stale.room);
  const cleaned = bus.pruneClosed(bus.now() - 30 * 86400_000);
  assert.equal(cleaned.rooms, 0);
  assert.equal(bus.room(stale.room).phase, "closed");
  const older = bus.start({ members: roster(["G", "H"]), topic: "Older", turnMs: 10_000 });
  fx.advance(40 * 86400_000);
  bus.archive("G", older.room);
  const cleanedLater = bus.pruneClosed(bus.now() - 30 * 86400_000);
  assert.equal(cleanedLater.rooms, 1);
  assert.throws(() => bus.room(stale.room), /not found/);
  assert.equal(bus.room(older.room).phase, "closed");
});

test("leaving while paused moves the token off the departed holder", async (t) => {
  const fx = await fixture(t);
  const { bus } = fx;
  const { room } = start(bus, ["A", "B", "C"]);
  assert.equal(speak(bus, "A", "Opening").holder, "B");
  bus.control("A", { room, action: "pause" });
  bus.leave("B", room);
  const resumed = bus.control("A", { room, action: "resume" });
  assert.equal(resumed.phase, "discussion");
  assert.ok(resumed.holder !== "B", JSON.stringify(resumed));
  const task = bus.schedule().find((entry) => entry.phase === "discussion");
  assert.ok(task && task.session_id !== "B");
});

test("the sole blocked member leaving while paused clears the pending wait", async (t) => {
  const fx = await fixture(t);
  const { bus } = fx;
  const { room } = start(bus, ["A", "B"], 2);
  assert.equal(speak(bus, "A", "Opening").holder, "B");
  fx.advance(10_000);
  bus.dispatch(room, 2, "busy");
  readAll(bus, "A");
  bus.pass("A", { room, turn: 3, outcome: "ignore_me" });
  assert.equal(bus.status("A").phase, "waiting");
  bus.control("A", { room, action: "pause" });
  bus.leave("B", room);
  const resumed = bus.control("A", { room, action: "resume" });
  assert.equal(resumed.phase, "discussion");
});

test("repeating the same off-turn interjection replays instead of duplicating", async (t) => {
  const fx = await fixture(t);
  const { bus } = fx;
  const { room } = start(bus, ["A", "B"]);
  assert.equal(speak(bus, "A", "Opening").holder, "B");
  const first = bus.say("A", { room, text: "同一个插播" });
  assert.equal(bus.history(room).filter((entry) => entry.kind === "topic").length, 2);
  const again = bus.say("A", { room, text: "同一个插播" });
  assert.equal(again.replayed, first.revision);
  assert.equal(bus.history(room).filter((entry) => entry.kind === "topic").length, 2);
});

test("the scheduler grants long-thinking holders their busySince and honors waitUntil", async (t) => {
  const fx = await fixture(t);
  const { bus } = fx;
  const { room } = start(bus, ["A", "B"]);
  const since = [];
  const runtime = createRuntime(bus, {
    state: async () => ({ state: "busy", busySince: bus.now() - 500 }),
    isRunning: () => true,
    runningSince: (id) => { since.push(id); return bus.now() - 500; },
    wake: async () => {},
  });
  fx.advance(11_000);
  await runtime.tick();
  assert.equal(since.length > 0, true);
  assert.equal(bus.status("A").holder, "A");
  assert.equal(bus.history(room).at(-1).kind, "topic");
});

test("an expired holder leaving still hands the token off", async (t) => {
  const fx = await fixture(t);
  const { bus } = fx;
  const { room } = start(bus, ["A", "B", "C"]);
  assert.equal(speak(bus, "A", "Opening").holder, "B");
  fx.advance(10_000);
  const left = bus.leave("B", room);
  assert.equal(left.phase, "discussion");
  assert.equal(left.holder, "C");
});

test("a departed member cannot wake the sleeping room", async (t) => {
  const fx = await fixture(t);
  const { bus } = fx;
  const { room } = start(bus, ["A", "B"]);
  for (const actor of ["A", "B"]) {
    const { turn } = bus.status(actor);
    readAll(bus, actor);
    bus.pass(actor, { room, turn, outcome: "ignore_me" });
  }
  const { turn } = bus.status("A");
  readAll(bus, "A");
  bus.say("A", { room, turn, text: "Summary" });
  bus.leave("B", room);
  assert.throws(() => bus.say("B", { room, text: "晚来的唤醒" }), /left this room/);
});

test("the scheduler retries pending invitations when the target goes idle", async (t) => {
  const fx = await fixture(t);
  const { bus } = fx;
  start(bus, ["A", "B"], 1);
  bus.invite("outsider", "outsider", "C", "想聊私事");
  const notified = [];
  const runtime = createRuntime(bus, {
    state: async (id) => ({ state: id === "C" ? "idle" : "busy" }),
    notify: async (id, text, description, messageId) => { notified.push({ id, messageId }); },
  });
  await runtime.tick();
  assert.equal(notified.length, 1);
  assert.equal(notified[0].id, "C");
  assert.equal(bus.pendingInvitations("C").length, 0);
  await runtime.tick();
  assert.equal(notified.length, 1);
});

test("leaving a blocked member reseats the waiting room so the scheduler can find it", async (t) => {
  const fx = await fixture(t);
  const { bus } = fx;
  const { room } = start(bus, ["A", "B", "C"], 2);
  assert.equal(speak(bus, "A", "Opening").holder, "B");
  fx.advance(10_000);
  bus.dispatch(room, 2, "busy");
  bus.dispatch(room, 3, "busy");
  bus.dispatch(room, 4, "expire");
  assert.deepEqual(bus.status("A").waitingFor, ["B", "C"]);
  bus.leave("B", room);
  const status = bus.status("A");
  assert.equal(status.waitingFor.includes("B"), false);
  const task = bus.schedule()[0];
  assert.ok(task, "a schedulable task must exist");
  assert.ok(task.session_id !== "B");
});

test("the first participant leaving during a starting room is skipped by provisioning", async (t) => {
  const { bus } = await fixture(t);
  const members = [
    { session: "host", name: "Main", auto: true, agent: null },
    { session: "ses_first", name: "First", auto: true, agent: null, needsCreation: true },
    { session: "ses_second", name: "Second", auto: true, agent: null, needsCreation: true },
  ];
  const { room } = bus.start({ members, topic: "T", maxRounds: 2, turnMs: 10_000,
    request: { digest: "d", location: { directory: "/t" } } });
  bus.leave("ses_first", room);
  const claim = bus.claimStart(room);
  bus.finishStart(room, claim.attempt);
  const status = bus.status("host");
  assert.ok(status.holder !== "First", JSON.stringify(status));
  assert.ok(bus.schedule().length > 0);
});
