import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";

const marker = "// Managed by opencode-mybuddies install.js";
const paths = ["package.json", "src/index.js", "src/runtime.js", "src/store.js"];

function stageRelease(releases, files, id) {
  const release = join(releases, id);
  if (!existsSync(release)) {
    const pending = mkdtempSync(join(releases, ".stage-"));
    try {
      mkdirSync(join(pending, "src"));
      for (const { path, content } of files) writeFileSync(join(pending, path), content);
      try {
        renameSync(pending, release);
      } catch (error) {
        // An identical installer may have published this release first.
        if (!existsSync(release)) throw error;
      }
    } finally {
      rmSync(pending, { recursive: true, force: true });
    }
  }
  if (!files.every(({ path, content }) => readFileSync(join(release, path)).equals(content))) {
    throw new Error(`The stored MyBuddies release is damaged: ${release}`);
  }
}

function install(project) {
  if (!statSync(project, { throwIfNoEntry: false })?.isDirectory()) {
    throw new Error(`Project directory does not exist: ${project}`);
  }
  const opencode = join(project, ".opencode");
  const entry = join(opencode, "plugins", "mybuddies.js");
  const previous = existsSync(entry) ? readFileSync(entry, "utf8") : null;
  if ((previous !== null && previous.split(/\r?\n/u, 1)[0] !== marker)
    || (previous === null && existsSync(join(opencode, "mybuddies")))) {
    throw new Error("An existing MyBuddies installation path is already in use. Choose another project or move that installation.");
  }

  const files = paths.map((path) => ({ path, content: readFileSync(new URL(path, import.meta.url)) }));
  const digest = createHash("sha256");
  for (const { path, content } of files) digest.update(`${path}\0${content.length}\0`).update(content);
  const id = digest.digest("hex").slice(0, 24);
  const releases = join(opencode, "mybuddies-releases");
  mkdirSync(releases, { recursive: true });
  stageRelease(releases, files, id);

  const source = `${marker}\nexport { default } from "../mybuddies-releases/${id}/src/index.js";\n`;
  if (previous !== source) {
    const plugins = dirname(entry);
    mkdirSync(plugins, { recursive: true });
    const pending = mkdtempSync(join(plugins, ".mybuddies-"));
    try {
      const next = join(pending, "entry.tmp");
      writeFileSync(next, source);
      let installed = false;
      const sleeper = new Int32Array(new SharedArrayBuffer(4));
      for (let attempt = 0; attempt < 15 && !installed; attempt++) {
        try {
          renameSync(next, entry);
          installed = true;
        } catch (error) {
          // A concurrent installer may have won the rename; accept the same content.
          let current = null;
          try { current = readFileSync(entry, "utf8"); } catch { /* the winner is mid-rename */ }
          if (current === source) break;
          if (attempt === 14) throw error;
          Atomics.wait(sleeper, 0, 0, 2);
        }
      }
    } finally {
      rmSync(pending, { recursive: true, force: true });
    }
  }
  console.log(`MyBuddies installed for ${project}. Reload OpenCode to activate it.`);
}

// Explicit release cleanup: only directories the installer can positively
// identify as managed versions (24-hex release ids containing src/index.js),
// untouched for a week, and not the one the entry currently points at. It is
// never run automatically — a concurrent installer switching to a reused
// cached version would otherwise race a sweep into unlinking it.
function pruneReleases(project) {
  const opencode = join(project, ".opencode");
  const entry = join(opencode, "plugins", "mybuddies.js");
  const releases = join(opencode, "mybuddies-releases");
  if (!existsSync(releases)) {
    console.log("No MyBuddies releases to prune.");
    return;
  }
  let pinned = null;
  try {
    const match = /mybuddies-releases\/([a-f0-9]{24})\//u.exec(readFileSync(entry, "utf8"));
    pinned = match?.[1] ?? null;
  } catch {
    // Keep everything when the entry is unreadable.
  }
  const cutoff = Date.now() - 7 * 86400_000;
  let pruned = 0;
  for (const candidate of readdirSync(releases)) {
    if (!/^[a-f0-9]{24}$/u.test(candidate) || candidate === pinned) continue;
    const directory = join(releases, candidate);
    if (!existsSync(join(directory, "src", "index.js"))) continue;
    const stats = statSync(directory, { throwIfNoEntry: false });
    if (!stats || stats.mtimeMs > cutoff) continue;
    try {
      rmSync(directory, { recursive: true, force: true });
      pruned += 1;
    } catch {
      // Locked by a live process: leave it for the next run.
    }
  }
  console.log(`MyBuddies pruned ${pruned} stale release(s) for ${project}.`);
}

const [directory, flag, ...unexpected] = process.argv.slice(2);
const prune = flag === "--prune-releases";
if ((flag !== undefined && flag !== "--prune-releases") || unexpected.length || directory === "--help" || directory === "-h") {
  console.log("Usage: node /path/to/opencode-mybuddies/install.js [project-directory] [--prune-releases]");
  process.exitCode = unexpected.length ? 1 : 0;
} else {
  try {
    if (prune) pruneReleases(resolve(directory ?? "."));
    else install(resolve(directory ?? "."));
  } catch (error) {
    console.error(error.message);
    process.exitCode = 1;
  }
}
