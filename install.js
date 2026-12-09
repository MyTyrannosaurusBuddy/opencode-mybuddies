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
  // Sweep stale release directories. Two guards keep a concurrent installer
  // from ever unlinking a release someone else just published:
  // - the release the entry currently points at is always kept (a concurrent
  //   installer may have finished its rename first);
  // - only directories untouched for a week are swept, so the read-then-delete
  //   race cannot hit a freshly staged release.
  // A running old process has already imported everything it needs from its
  // release (the entry only imports index/runtime/store at load time);
  // files still locked on Windows are simply retried on the next install.
  let pinned = id;
  try {
    const match = /mybuddies-releases\/([a-f0-9]{24})\//u.exec(readFileSync(entry, "utf8"));
    if (match) pinned = match[1];
  } catch {
    // The entry is mid-rename; keep the conservative default.
  }
  const cutoff = Date.now() - 7 * 86400_000;
  for (const candidate of readdirSync(releases)) {
    if (candidate === id || candidate === pinned || candidate.startsWith(".stage-")) continue;
    const stats = statSync(join(releases, candidate), { throwIfNoEntry: false });
    if (!stats || stats.mtimeMs > cutoff) continue;
    try {
      rmSync(join(releases, candidate), { recursive: true, force: true });
    } catch {
      // Locked by a live process: leave it for the next install.
    }
  }
}

const [directory, ...unexpected] = process.argv.slice(2);
if (unexpected.length || directory === "--help" || directory === "-h") {
  console.log("Usage: node /path/to/opencode-mybuddies/install.js [project-directory]");
  process.exitCode = unexpected.length ? 1 : 0;
} else {
  try {
    install(resolve(directory ?? "."));
  } catch (error) {
    console.error(error.message);
    process.exitCode = 1;
  }
}
