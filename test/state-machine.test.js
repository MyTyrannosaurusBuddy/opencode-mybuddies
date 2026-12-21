import { strict as assert } from "node:assert";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { openBus } from "../src/store.js";

const disposed = new Set([
  "speech", "summary", "ignore_me", "already_ignored", "busy", "pass", "timeout", "unavailable", "operator_skip",
]);
const seeds = [1, 0xa32e85, 0x5aa55aa5, 314159265, 0xfa70, 0x8135ecb3, 0x9abd10d3, 327193];

function random(seed) {
  return (limit) => {
    seed ^= seed << 13;
    seed ^= seed >>> 17;
    seed ^= seed << 5;
    return (seed >>> 0) % limit;
  };
}

function verify(bus, status, counts) {
  const events = bus.history(status.room, 0, 500);
  const voters = new Set();
  const completed = new Set();
  const contributions = new Map();
  let revision = 0;
  let inWait = false;
  let inPaused = false;
  let pausedFromWaiting = false;
  for (const [index, event] of events.entries()) {
    assert.equal(event.seq, index + 1, "the durable log must be contiguous");
    if (event.kind === "paused") {
      inPaused = true;
      pausedFromWaiting = inWait;
    }
    if (event.kind === "resumed") {
      inPaused = false;
      // A resume straight from a pause returns to the paused phase; anything
      // else (a released wait) returns to a discussion.
      if (index > 0 && events[index - 1].kind === "paused") inWait = pausedFromWaiting;
      else inWait = false;
    }
    if (event.kind === "waiting") inWait = true;
    if (event.kind === "converged" || event.kind === "sleep"
      || event.kind === "vote_retracted") inWait = false;
    if (disposed.has(event.kind)) {
      assert.ok(!completed.has(event.turn), `multiple outcomes for turn ${event.turn}`);
      completed.add(event.turn);
    }
    if (event.kind === "topic" || event.kind === "speech") {
      revision = event.seq;
      voters.clear();
      // lastSpeech reports the member's real last contribution, on-turn or
      // off-turn; the read cursor is a separate thing.
      contributions.set(event.author, event.seq);
    }
    if (event.kind === "speech") voters.add(event.author);
    // A wake topic is the waker's stance on the new revision it just opened:
    // the bus marks it voiced and advances its cursor, so the model must too.
    // The spectating host never votes even when it wakes the room.
    if (event.kind === "topic" && index > 0 && events[index - 1].kind === "sleep") {
      const hostName = status.hostSpectates ? status.members[0]?.name : null;
      if (event.author !== hostName) voters.add(event.author);
    }
    // An interjection from within a wait voices the revision without advancing
    // the speaker's cursor, and an unpaused interjection releases the wait.
    if (event.kind === "topic" && inWait) {
      const hostName = status.hostSpectates ? status.members[0]?.name : null;
      if (event.author !== hostName) voters.add(event.author);
      if (!inPaused) inWait = false;
    }
    if (event.kind === "ignore_me") voters.add(event.author);
    if (event.kind === "vote_retracted") voters.delete(event.author);
    if (event.kind === "already_ignored") assert.ok(voters.has(event.author), "a skip needs a valid vote");
    if (event.kind === "converged" && event.text === "all_ignored") {
      assert.equal(voters.size, status.members.length - Number(status.hostSpectates ?? false), "all members must vote on the current revision");
    }
    counts.add(event.kind);
  }
  assert.equal(status.revision, revision);
  assert.ok(bus.room(status.room).turns_left >= 0);
  for (const member of status.members) {
    if (member.ignoredCurrentRevision !== voters.has(member.name)) {
      throw new Error(`member ${member.name} ignored=${member.ignoredCurrentRevision} inVoters=${voters.has(member.name)} events=${JSON.stringify(events.map((e) => `${e.kind}(${e.author})`))}`);
    }
    if (member.lastSpeech !== (contributions.get(member.name) ?? 0)) {
      throw new Error(`member ${member.name} lastSpeech=${member.lastSpeech} inContributions=${contributions.get(member.name) ?? 0} events=${JSON.stringify(events.map((e) => `${e.kind}(${e.author})`))}`);
    }
  }
  const active = status.phase === "discussion" || status.phase === "summary";
  assert.equal(status.holder !== null, active);
  assert.equal(status.deadline !== null, active);
  if (status.phase === "waiting") assert.ok(status.waitingFor.length > 0);
}

function pageIn(bus, actor, status) {
  let page = bus.read(actor, { room: status.room, turn: status.turn });
  while (page.more) page = bus.read(actor, { room: status.room, turn: status.turn, after: page.nextAfter });
}

function move(bus, owner, status, step, pick, clock, replays) {
  const actor = status.members.find((member) => member.name === status.holder)?.session;
  const room = status.room;
  const turn = status.turn;
  const issue = pick(100);
  if (status.phase === "paused") {
    if (issue < 17 && status.pausedFrom !== "summary") {
      const prior = status.members.find((member) => member.ignoredCurrentRevision);
      if (prior) bus.availability(prior.session, { room, reconsider: true });
    } else if (issue < 30 && status.pausedFrom === "waiting") {
      bus.post(owner, { room, text: `Topic while paused ${step}` });
    } else bus.control(owner, { room, action: "resume" });
    return;
  }
  if (status.phase === "waiting") {
    const blocked = bus.parkedMembers(room, turn);
    const prior = status.members.find((member) => member.ignoredCurrentRevision);
    if (issue < 12 && prior) bus.availability(prior.session, { room, reconsider: true });
    else if (issue < 26) bus.control(owner, { room, action: "pause" });
    else if (issue < 40) bus.post(owner, { room, text: `Topic from wait ${step}` });
    else {
      clock.now += 2500;
      bus.recheckParked(room, turn, blocked[pick(blocked.length)].session_id);
    }
    return;
  }
  if (status.phase === "sleeping") {
    bus.post(owner, { room, text: `Reopen ${step}` });
    return;
  }
  if (issue < 8 && replays.length) {
    const previous = replays[pick(replays.length)];
    assert.equal(bus[previous.action](previous.actor, previous.payload).replayed, true);
    return;
  }
  if (status.deadline <= clock.now) {
    bus.dispatch(room, turn, "expire");
    return;
  }
  if (bus.schedule()[0].repeat_vote) {
    if (issue < 15) bus.availability(actor, { room, reconsider: true });
    else {
      if (issue < 30) bus.availability(actor, { room, busySeconds: 1 });
      bus.dispatch(room, turn, "expire");
    }
    return;
  }
  if (issue < 8) bus.control(owner, { room, action: "pause" });
  else if (issue < 16 && status.phase === "discussion") bus.post(owner, { room, text: `Update ${step}` });
  else if (issue < 19) bus.control(owner, { room, action: "skip", turn });
  else if (issue < 22) {
    assert.throws(() => bus.control(owner, { room, action: "skip", turn: turn + 1 }), /different turn/);
  } else if (issue < 32) bus.pass(actor, { room, turn, outcome: "busy" });
  else if (issue < 39) bus.availability(actor, { room, busySeconds: 1 });
  else if (issue < 43) bus.pass(actor, { room, turn, outcome: "pass" });
  else if (issue < 48) {
    clock.now = status.deadline;
    bus.dispatch(room, turn, "expire");
  } else {
    pageIn(bus, actor, status);
    const action = issue < 89 && status.phase === "discussion" ? "pass" : "say";
    const payload = action === "pass" ? { room, turn, outcome: "ignore_me" } : { room, turn, text: `Finding ${step}` };
    bus[action](actor, payload);
    replays.push({ actor, action, payload });
  }
}

// The walk is a fixed workload (256 rooms, ~14k operations, ~190 reopenings):
// about a minute on a normal machine and several times that on a slow ARM
// runner, so the timeout is a hang guard rather than a performance budget.
test("seeded lifecycle simulation validates the durable log and current-revision consensus", { timeout: 600000 }, async (t) => {
  const directory = await mkdtemp(join(tmpdir(), "mb-state-machine-"));
  const path = join(directory, "bus.sqlite");
  const clock = { now: 10000 };
  const open = () => openBus(path, { clock: () => clock.now });
  let bus = await open();
  let operations = 0;
  let reopenings = 0;
  const seen = new Set();
  try {
    for (const seed of seeds) {
      const pick = random(seed);
      for (let index = 0; index < 32; index++) {
        const members = Array.from({ length: 2 + pick(7) }, (_, seat) => ({
          session: `session-${seat}`, name: `Seat ${seat}`, agent: null, auto: true,
        }));
        const owner = members[0].session;
        const spectate = members.length >= 3 && pick(4) === 0;
        const { room } = bus.start({ members, topic: "Opening", maxRounds: 1 + pick(5), turnMs: 10000, spectate });
        const replays = [];
        const steps = 45 + pick(20);
        for (let step = 0; step < steps; step++) {
          try {
            clock.now += pick(130);
            const previous = bus.status(owner, room);
            move(bus, owner, previous, step, pick, clock, replays);
            const status = bus.status(owner, room);
            assert.ok(status.turn >= previous.turn);
            verify(bus, status, seen);
            operations++;
            if (operations % 73 === 0) {
              bus.close();
              bus = null;
              bus = await open();
              reopenings++;
              assert.deepEqual(bus.status(owner, room), status);
            }
          } catch (error) {
            throw new Error(`seed ${seed} room ${index} step ${step}: ${error.message}`, { cause: error });
          }
        }
        verify(bus, bus.archive(owner, room), seen);
      }
    }
    for (const event of ["waiting", "resumed", "paused", "already_ignored", "vote_retracted", "timeout", "operator_skip"]) {
      assert.ok(seen.has(event), `coverage missing for ${event}`);
    }
    assert.equal(bus.get("PRAGMA integrity_check").integrity_check, "ok");
    assert.deepEqual(bus.all("PRAGMA foreign_key_check"), []);
    t.diagnostic(`${seeds.length * 32} rooms, ${operations} operations, ${reopenings} database reopenings`);
  } finally {
    bus?.close();
    await rm(directory, { recursive: true, force: true });
  }
});
