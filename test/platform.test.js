import { strict as assert } from "node:assert";
import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import { cp, mkdir, mkdtemp, readFile, readdir, rm, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { test } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import { promisify } from "node:util";
import { openBus, projectDirectory } from "../src/store.js";

const run = promisify(execFile);
const install = fileURLToPath(new URL("../install.js", import.meta.url));
const inspect = fileURLToPath(new URL("../inspect.js", import.meta.url));
const marker = "// Managed by opencode-mybuddies install.js";

async function sandbox(t) {
  const directory = await mkdtemp(join(tmpdir(), "mybuddies-platform-"));
  t.after(() => rm(directory, { recursive: true, force: true, maxRetries: 5 }));
  return directory;
}

test("concurrent installs publish a complete release and preserve the previous Windows-style entry target", async (t) => {
  const project = join(await sandbox(t), "原 项目 & 测试");
  const root = join(project, ".opencode");
  const entry = join(root, "plugins", "mybuddies.js");
  const legacy = join(root, "mybuddies", "src", "index.js");
  await mkdir(dirname(entry), { recursive: true });
  await mkdir(dirname(legacy), { recursive: true });
  const oldEntry = `${marker}\r\nexport { default } from "../mybuddies/src/index.js";\r\n`;
  const oldCode = "export default 'loaded legacy release';\r\n";
  await writeFile(entry, oldEntry);
  await writeFile(legacy, oldCode);

  await Promise.all([run(process.execPath, [install, project]), run(process.execPath, [install, project])]);
  const current = await readFile(entry, "utf8");
  const relative = current.match(/from "([^"]+)"/u)[1];
  const release = resolve(dirname(entry), relative);
  assert.match(relative, /^\.\.\/mybuddies-releases\/[a-f0-9]{24}\/src\/index\.js$/u);
  assert.equal((await import(pathToFileURL(release).href)).default.id, "opencode-mybuddies");
  assert.equal(await readFile(legacy, "utf8"), oldCode);
  assert.equal((await readdir(join(root, "mybuddies-releases"))).length, 1);
  assert.deepEqual(await readdir(dirname(entry)), ["mybuddies.js"]);
  await run(process.execPath, [install, project]);
  assert.equal(await readFile(entry, "utf8"), current);

  const store = join(dirname(release), "store.js");
  await writeFile(store, "corrupt stage");
  await assert.rejects(run(process.execPath, [install, project]), /stored MyBuddies release is damaged/u);
  assert.equal(await readFile(entry, "utf8"), current);
});

test("install leaves an existing unmanaged plugin untouched", async (t) => {
  const project = await sandbox(t);
  const original = "export default { id: 'another-plugin' };\n";
  const entry = join(project, ".opencode", "plugins", "mybuddies.js");
  await mkdir(dirname(entry), { recursive: true });
  await writeFile(entry, original);
  await assert.rejects(run(process.execPath, [install, project]), /already in use/u);
  assert.equal(await readFile(entry, "utf8"), original);
  assert.deepEqual(await readdir(join(project, ".opencode")), ["plugins"]);
});

test("inspect resolves the same database from a non-ASCII linked Git worktree", async (t) => {
  const directory = await sandbox(t);
  const main = join(directory, process.platform === "win32" ? "主 仓库" : "主 仓库\n换行");
  const linked = join(directory, "分支 工作区");
  const nested = join(linked, "子目录");
  await mkdir(main);
  const git = (...args) => run("git", ["-C", main, ...args]);
  await git("init", "-q");
  await git("-c", "user.name=MyBuddies Test", "-c", "user.email=mybuddies@example.invalid",
    "-c", "commit.gpgsign=false", "commit", "-qm", "Initial commit", "--allow-empty");
  await git("worktree", "add", "--detach", linked);
  await mkdir(nested);

  const canonical = projectDirectory(undefined, main);
  const identity = process.platform === "win32" ? canonical.toLowerCase() : canonical;
  const state = join(directory, "状态 文件");
  const path = join(state, createHash("sha256").update(identity).digest("hex"), "bus.sqlite");
  const bus = await openBus(path);
  try {
    const { room } = bus.start({
      members: ["A", "B"].map((name) => ({ session: name, name, agent: null, auto: false })),
      topic: "跨平台项目路径", maxRounds: 1, turnMs: 10000,
    });
    for (const directory of [main, linked, nested]) {
      const options = { env: { ...process.env, MYBUDDIES_STATE_DIR: state } };
      const { stdout } = await run(process.execPath, [inspect, "--project", directory, "doctor"], options);
      const report = JSON.parse(stdout);
      assert.equal(report.database, path);
      assert.equal(report.ok, true);
      const status = await run(process.execPath, [inspect, "--project", directory, "status", room], options);
      assert.equal(JSON.parse(status.stdout).holder, "A");
    }
  } finally {
    bus.close();
  }
});

test("orphans reports every database directory with its recorded project path", async (t) => {
  const directory = await sandbox(t);
  const state = join(directory, "状态");
  const options = { env: { ...process.env, MYBUDDIES_STATE_DIR: state } };
  const known = join(directory, "存在的项目");
  const first = await openBus(join(state, "aaa", "bus.sqlite"), { project: known });
  try {
    first.start({ members: ["A", "B"].map((name) => ({ session: name, name, agent: null, auto: false })), topic: "t", maxRounds: 1, turnMs: 10000 });
  } finally {
    first.close();
  }
  const bare = await openBus(join(state, "bbb", "bus.sqlite"));
  bare.close();
  const { stdout } = await run(process.execPath, [inspect, "orphans"], options);
  const report = JSON.parse(stdout);
  assert.equal(report.length, 2);
  const recorded = report.find((entry) => entry.project === known);
  assert.equal(recorded.exists, false);
  assert.equal(recorded.rooms, 1);
  assert.equal(report.find((entry) => entry.project === null).directory, "bbb");
});

test("concurrent installs never fail under repeated entry contention", async (t) => {
  const project = join(await sandbox(t), "压力 测试");
  const entry = join(project, ".opencode", "plugins", "mybuddies.js");
  await mkdir(dirname(entry), { recursive: true });
  for (let round = 0; round < 10; round++) {
    // Make the entry stale so every process races the rename path.
    await writeFile(entry, `${marker}\r\nexport { default } from "../mybuddies-releases/000000000000000000000000/src/index.js";\r\n`);
    await Promise.all(Array.from({ length: 4 }, () => run(process.execPath, [install, project])));
  }
  const current = await readFile(entry, "utf8");
  assert.match(current, /mybuddies-releases\/[a-f0-9]{24}\/src\/index\.js/u);
});

test("prune rejects a room combined with --older-than", async (t) => {
  const directory = await sandbox(t);
  const state = join(directory, "状态");
  const options = { env: { ...process.env, MYBUDDIES_STATE_DIR: state } };
  const bus = await openBus(join(state, "db", "bus.sqlite"), { project: directory });
  try {
    const { room } = bus.start({
      members: ["A", "B"].map((name) => ({ session: name, name, agent: null, auto: false })),
      topic: "t", maxRounds: 1, turnMs: 10000,
    });
    bus.archive("A", room);
    await assert.rejects(
      run(process.execPath, [inspect, "--project", directory, "prune", room, "--older-than", "30"], options),
      /Invalid command|--help/,
    );
    assert.equal(bus.get("SELECT COUNT(*) AS c FROM room").c, 1);
  } finally {
    bus.close();
  }
});

test("stray flags are rejected instead of silently ignored", async (t) => {
  const directory = await sandbox(t);
  const state = join(directory, "状态");
  const options = { env: { ...process.env, MYBUDDIES_STATE_DIR: state } };
  const bus = await openBus(join(state, "db", "bus.sqlite"), { project: directory });
  try {
    const { room } = bus.start({
      members: ["A", "B"].map((name) => ({ session: name, name, agent: null, auto: false })),
      topic: "t", maxRounds: 1, turnMs: 10000,
    });
    await assert.rejects(run(process.execPath, [inspect, "--project", directory, "close", room, "--older-than", "30"], options), /Invalid command/);
    await assert.rejects(run(process.execPath, [inspect, "--project", directory, "status", room, "--after", "5"], options), /Invalid command/);
    await assert.rejects(run(process.execPath, [inspect, "--project", directory, "doctor", "--older-than", "30"], options), /Invalid command/);
    await assert.rejects(run(process.execPath, [inspect, "--project", directory, "list", "--after", "5"], options), /Invalid command/);
    assert.equal(bus.get("SELECT COUNT(*) AS c FROM room").c, 1);
  } finally {
    bus.close();
  }
});

test("doctor flags a pre-1.0 database as unsupported", async (t) => {
  const sandboxDir = await sandbox(t);
  const project = join(sandboxDir, "doctor 旧库");
  await mkdir(project, { recursive: true });
  await run(process.execPath, [install, project]);
  // Isolate the state directory so the fixture never touches the real one.
  const stateDir = join(sandboxDir, "state");
  const key = process.platform === "win32"
    ? projectDirectory(undefined, project).toLowerCase()
    : projectDirectory(undefined, project);
  const isolated = join(stateDir, createHash("sha256").update(key).digest("hex"), "bus.sqlite");
  // Build a current database, then pin it to the pre-release schema 15.
  const bus = await openBus(isolated, { project });
  bus.start({ members: [{ session: "A", name: "A", auto: true, agent: null }, { session: "B", name: "B", auto: true, agent: null }], topic: "T", maxRounds: 4, turnMs: 10_000 });
  bus.close();
  const { DatabaseSync } = await import("node:sqlite");
  const legacy = new DatabaseSync(isolated);
  legacy.exec("ALTER TABLE member DROP COLUMN round_since; ALTER TABLE member DROP COLUMN steer_attempt; ALTER TABLE member DROP COLUMN last_execution; ALTER TABLE member DROP COLUMN interrupted_execution; PRAGMA user_version=15;");
  legacy.close();
  const result = await new Promise((resolve) => {
    execFile(process.execPath, [inspect, "--project", project, "doctor"], { env: { ...process.env, MYBUDDIES_STATE_DIR: stateDir } }, (error, stdout) => resolve({ error, stdout }));
  });
  const report = JSON.parse(result.stdout);
  assert.equal(report.schema, 15);
  assert.equal(report.supported, false);
  assert.equal(report.ok, false);
});

test("--prune-releases removes only managed stale versions", async (t) => {
  const project = join(await sandbox(t), "清理 项目");
  await mkdir(project, { recursive: true });
  await run(process.execPath, [install, project]);
  const releases = join(project, ".opencode", "mybuddies-releases");
  const entry = join(project, ".opencode", "plugins", "mybuddies.js");
  const pinned = (await readFile(entry, "utf8")).match(/mybuddies-releases\/([a-f0-9]{24})\//u)[1];
  const stale = "a".repeat(24);
  await mkdir(join(releases, stale, "src"), { recursive: true });
  await writeFile(join(releases, stale, "src", "index.js"), "old");
  const weekAgo = new Date(Date.now() - 8 * 86400_000);
  await utimes(join(releases, stale), weekAgo, weekAgo);
  // An unmanaged manual backup must survive the prune.
  const backup = join(releases, "manual-backup");
  await mkdir(join(backup, "src"), { recursive: true });
  await writeFile(join(backup, "src", "index.js"), "precious");
  await utimes(backup, weekAgo, weekAgo);
  await run(process.execPath, [install, project, "--prune-releases"]);
  const names = await readdir(releases);
  assert.ok(names.includes(pinned), names.join(","));
  assert.ok(!names.includes(stale), names.join(","));
  assert.ok(names.includes("manual-backup"), names.join(","));
});

test("concurrent installs of different versions never unlink the entry target", async (t) => {
  const project = join(await sandbox(t), "并发 版本");
  await mkdir(project, { recursive: true });
  await run(process.execPath, [install, project]);
  // A second installer with different contents (hence a different release id)
  // runs from a scratch copy of the plugin, exactly like a real hot upgrade.
  const scratch = join(await sandbox(t), "scratch");
  await mkdir(join(scratch, "src"), { recursive: true });
  for (const file of ["install.js", "src/index.js", "src/runtime.js", "src/store.js", "package.json"]) {
    await cp(join(dirname(install), file), join(scratch, file));
  }
  const scratchInstall = join(scratch, "install.js");
  await writeFile(join(scratch, "src", "index.js"), "export default { id: 'scratch-version' };\n");
  const entry = join(project, ".opencode", "plugins", "mybuddies.js");
  for (let round = 0; round < 5; round++) {
    await Promise.all([
      run(process.execPath, [install, project]),
      run(process.execPath, [scratchInstall, project]),
    ]);
    const source = await readFile(entry, "utf8");
    const target = source.match(/mybuddies-releases\/([a-f0-9]{24})\/src\/index\.js/u)[1];
    const release = join(project, ".opencode", "mybuddies-releases", target);
    assert.ok(existsSync(release), `round ${round}: entry target missing: ${target}`);
    // The entry must actually load, not just exist on disk.
    const loaded = await import(pathToFileURL(join(project, ".opencode", "mybuddies-releases", target, "src", "index.js")).href);
    assert.ok(["opencode-mybuddies", "scratch-version"].includes(loaded.default.id), loaded.default.id);
  }
});

test("a concurrent switch to an aged cached version still loads", async (t) => {
  const project = join(await sandbox(t), "旧缓存 并发");
  await mkdir(project, { recursive: true });
  await run(process.execPath, [install, project]);
  // Age every cached release beyond the prune threshold, then race installs
  // of both versions against each other.
  const releases = join(project, ".opencode", "mybuddies-releases");
  const scratch = join(await sandbox(t), "scratch");
  await mkdir(join(scratch, "src"), { recursive: true });
  for (const file of ["install.js", "src/index.js", "src/runtime.js", "src/store.js", "package.json"]) {
    await cp(join(dirname(install), file), join(scratch, file));
  }
  const scratchInstall = join(scratch, "install.js");
  await writeFile(join(scratch, "src", "index.js"), "export default { id: 'scratch-version' };\n");
  const weekAgo = new Date(Date.now() - 8 * 86400_000);
  for (const name of await readdir(releases)) {
    await utimes(join(releases, name), weekAgo, weekAgo);
  }
  const entry = join(project, ".opencode", "plugins", "mybuddies.js");
  for (let round = 0; round < 5; round++) {
    await Promise.all([
      run(process.execPath, [install, project]),
      run(process.execPath, [scratchInstall, project]),
    ]);
    const source = await readFile(entry, "utf8");
    const target = source.match(/mybuddies-releases\/([a-f0-9]{24})\/src\/index\.js/u)[1];
    const loaded = await import(pathToFileURL(join(releases, target, "src", "index.js")).href);
    assert.ok(["opencode-mybuddies", "scratch-version"].includes(loaded.default.id), loaded.default.id);
  }
});

test("backup still works on a pre-1.0 database", async (t) => {
  const sandboxDir = await sandbox(t);
  const project = join(sandboxDir, "backup 旧库");
  await mkdir(project, { recursive: true });
  await run(process.execPath, [install, project]);
  const stateDir = join(sandboxDir, "state");
  const key = process.platform === "win32"
    ? projectDirectory(undefined, project).toLowerCase()
    : projectDirectory(undefined, project);
  const path = join(stateDir, createHash("sha256").update(key).digest("hex"), "bus.sqlite");
  const bus = await openBus(path, { project });
  bus.start({ members: [{ session: "A", name: "A", auto: true, agent: null }, { session: "B", name: "B", auto: true, agent: null }], topic: "T", maxRounds: 4, turnMs: 10_000 });
  bus.close();
  const { DatabaseSync } = await import("node:sqlite");
  const legacy = new DatabaseSync(path);
  legacy.exec("ALTER TABLE member DROP COLUMN round_since; ALTER TABLE member DROP COLUMN steer_attempt; ALTER TABLE member DROP COLUMN last_execution; ALTER TABLE member DROP COLUMN interrupted_execution; PRAGMA user_version=15;");
  legacy.close();
  const destination = join(sandboxDir, "archive.sqlite");
  const { stdout } = await run(process.execPath, [inspect, "--project", project, "backup", destination], {
    env: { ...process.env, MYBUDDIES_STATE_DIR: stateDir },
  });
  assert.equal(JSON.parse(stdout).ok, true);
});
