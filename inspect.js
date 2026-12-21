import { chmodSync, existsSync, linkSync, mkdtempSync, readdirSync, rmSync, statSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { parseArgs } from "node:util";
import { databasePath, openBus, schemaVersion, stateRoot } from "./src/store.js";

function examine(database) {
  const schema = database.prepare("PRAGMA user_version").get().user_version;
  const integrity = database.prepare("PRAGMA quick_check").all().map((row) => row.quick_check);
  const foreignKeyViolations = database.prepare("PRAGMA foreign_key_check").all().length;
  // Only released schemas (16+) count as supported: the plugin refuses to
  // upgrade anything older, and doctor must say so instead of claiming a
  // pre-1.0 database is fine. Backups only need the file to be sound, so the
  // integrity verdict is exposed separately from support.
  const supported = schema >= 16 && schema <= schemaVersion;
  const integrityOk = integrity.length === 1 && integrity[0] === "ok" && foreignKeyViolations === 0;
  const ok = supported && integrityOk;
  return { ok, schema, supported, integrity, foreignKeyViolations, integrityOk };
}

function openReadOnly(path) {
  const database = new DatabaseSync(path, { readOnly: true });
  database.exec("PRAGMA busy_timeout=2500");
  return database;
}

function doctor(path) {
  const database = openReadOnly(path);
  try {
    const report = examine(database);
    const phases = report.ok
      ? database.prepare("SELECT phase, COUNT(*) AS count FROM room GROUP BY phase ORDER BY phase").all()
      : [];
    const rooms = report.ok ? database.prepare("SELECT COUNT(*) AS count FROM room").get().count : null;
    const events = report.ok ? database.prepare("SELECT COUNT(*) AS count FROM event").get().count : null;
    return { ...report, database: resolve(path), bytes: statSync(path).size, rooms, events, phases };
  } finally {
    database.close();
  }
}

// The shared bus, plus every per-project database written by earlier builds:
// those are no longer read, so this is the list to move or delete by hand.
function orphans() {
  const root = stateRoot();
  if (!existsSync(root)) return [];
  const describe = (file) => {
    let project = null;
    let rooms = null;
    const database = openReadOnly(file);
    try {
      try {
        project = database.prepare("SELECT value FROM meta WHERE key='project'").get()?.value ?? null;
      } catch {
        // Databases created before schema 8 carry no project path.
      }
      try {
        rooms = database.prepare("SELECT COUNT(*) AS count FROM room").get().count;
      } catch {
        // Unexpected schema; report what we can.
      }
    } finally {
      database.close();
    }
    return { project, rooms, bytes: statSync(file).size };
  };
  const results = [];
  const shared = join(root, "bus.sqlite");
  if (existsSync(shared) && statSync(shared).isFile()) {
    results.push({ bus: "shared", ...describe(shared) });
  }
  for (const dir of readdirSync(root)) {
    const file = join(root, dir, "bus.sqlite");
    if (!existsSync(file) || !statSync(file).isFile()) continue;
    const entry = describe(file);
    results.push({
      directory: dir, legacy: true,
      exists: entry.project !== null ? existsSync(entry.project) : null,
      ...entry,
    });
  }
  return results;
}

function backup(path, destination) {
  const target = resolve(destination);
  if (existsSync(target)) throw new Error("The backup destination already exists.");
  const temporary = mkdtempSync(join(dirname(target), ".mybuddies-backup-"));
  try {
    const snapshot = join(temporary, "snapshot.sqlite");
    const source = openReadOnly(path);
    try {
      source.exec("PRAGMA synchronous=FULL");
      source.prepare("VACUUM INTO ?").run(snapshot);
    } finally {
      source.close();
    }
    const copy = openReadOnly(snapshot);
    let report;
    try {
      report = examine(copy);
    } finally {
      copy.close();
    }
    // A pre-1.0 database is exactly the one a user wants to back up before
    // archiving it: verify the copy's soundness, not its schema support.
    if (!report.integrityOk) throw new Error("The database snapshot did not pass verification.");
    chmodSync(snapshot, 0o600);
    // Linking from the same directory publishes a complete snapshot and never overwrites a racing destination.
    linkSync(snapshot, target);
    return { ok: true, file: target, schema: report.schema };
  } finally {
    rmSync(temporary, { recursive: true, force: true });
  }
}

async function main() {
  const { values, positionals } = parseArgs({
    allowPositionals: true,
    options: {
      project: { type: "string" }, after: { type: "string", default: "0" },
      turn: { type: "string" }, help: { type: "boolean" }, "older-than": { type: "string" },
      "dry-run": { type: "boolean" }, all: { type: "boolean" },
    },
  });
  const [command, target] = positionals;
  if (values.help || !command) {
    console.log("Usage: node inspect.js list | doctor | backup PATH | orphans | migrate | status ROOM | log ROOM [--after SEQ] | pause ROOM | resume ROOM | skip ROOM --turn TURN | close ROOM | prune ROOM | prune --all [--older-than DAYS] [--dry-run]  (the bus is machine-wide: bulk prune needs --all, and --project no longer scopes anything)");
    return;
  }
  const after = Number(values.after);
  const turn = Number(values.turn);
  const validTurn = /^\d+$/.test(values.turn ?? "") && Number.isSafeInteger(turn) && turn > 0;
  const validDays = values["older-than"] === undefined || (/^\d+$/.test(values["older-than"]) && Number.isSafeInteger(Number(values["older-than"])));
  const bare = ["list", "doctor", "orphans", "migrate"];
  if (!["list", "doctor", "backup", "orphans", "migrate", "status", "log", "pause", "resume", "skip", "close", "prune"].includes(command)
      || (bare.includes(command) ? positionals.length !== 1
        : command === "prune" ? ![1, 2].includes(positionals.length) : positionals.length !== 2)
      || (command === "skip" ? !validTurn : values.turn !== undefined)
      || (values["dry-run"] === true && command !== "prune")
      || (values.all === true && command !== "prune")
      || (command === "prune" && target !== undefined && values["older-than"] !== undefined)
      || (values["older-than"] !== undefined && command !== "prune")
      || (values.after !== "0" && command !== "log")
      || !validDays
      || !/^\d+$/.test(values.after) || !Number.isSafeInteger(after)) {
    throw new Error("Invalid command or arguments. Run with --help.");
  }
  if (command === "orphans") {
    console.log(JSON.stringify(orphans(), null, 2));
    return;
  }
  // Bulk deletion is machine-wide now, so an old project-scoped invocation must
  // never remove another project's archives: it fails closed, and a bulk prune
  // needs an explicit --all.
  if (command === "prune" && target === undefined) {
    if (values.project !== undefined) {
      throw new Error("Pruning is machine-wide now: --project no longer scopes it. Use --all to prune every closed discussion, or name a room to prune just that one.");
    }
    if (values.all !== true) {
      throw new Error("Bulk prune needs --all: it removes every closed discussion on this machine. Name a room to prune just that one.");
    }
  }
  // The bus is machine-wide: one database per state root, whatever project
  // the command was run from.
  const database = databasePath();
  if (!existsSync(database)) {
    if (command !== "list") throw new Error("This machine does not have a MyBuddies bus yet.");
    console.log("[]");
    return;
  }
  if (command === "migrate") {
    const bus = await openBus(database);
    const schema = bus.get("PRAGMA user_version").user_version;
    bus.close();
    console.log(JSON.stringify({ ok: true, schema }, null, 2));
    return;
  }
  if (command === "doctor" || command === "backup") {
    const report = command === "doctor" ? doctor(database) : backup(database, target);
    console.log(JSON.stringify(report, null, 2));
    if (!report.ok) process.exitCode = 1;
    return;
  }
  // Management commands never migrate implicitly: an older schema would be
  // destroyed for older plugin builds. Ask for an explicit migrate instead.
  const bus = await openBus(database, {
    readOnly: ["list", "status", "log"].includes(command),
    migrate: ["list", "status", "log"].includes(command),
  });
  try {
    if (command === "list") console.log(JSON.stringify(bus.list(), null, 2));
    else if (command === "status") console.log(JSON.stringify(bus.inspect(target, undefined, { internal: true }), null, 2));
    else if (command === "log") console.log(JSON.stringify(bus.history(target, after, 100), null, 2));
    else if (command === "prune") {
      const before = values["older-than"] === undefined ? undefined : Date.now() - Number(values["older-than"]) * 86400_000;
      console.log(JSON.stringify(target === undefined
        ? bus.pruneClosed(before, { dryRun: values["dry-run"] === true })
        : bus.prune(target, { dryRun: values["dry-run"] === true }), null, 2));
    } else {
      bus.room(target);
      const owner = bus.members(target)[0];
      const result = command === "close" ? bus.archive(owner.session_id, target)
        : bus.control(owner.session_id, { room: target, action: command, turn: command === "skip" ? turn : undefined });
      console.log(JSON.stringify(result, null, 2));
    }
  } finally {
    bus.close();
  }
}

main().catch((error) => {
  console.error(error.message);
  process.exitCode = 1;
});
