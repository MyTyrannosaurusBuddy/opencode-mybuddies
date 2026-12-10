import { parse, resolve } from "node:path";
import { createHash, randomUUID } from "node:crypto";
import { BusError, databasePath, openBus, projectDirectory, requireBus } from "./store.js";
import { createRuntime, tools } from "./runtime.js";

const id = "opencode-mybuddies";
const apiOptions = () => ({ signal: AbortSignal.timeout(10000) });
const roomLocation = (location) => projectDirectory(location.project.canonical, location.directory);
const millis = (value) => typeof value === "number" ? value : value?.epochMilliseconds ?? (value instanceof Date ? value.getTime() : 0);
const entryTools = new Set(["mybuddies_start", "mybuddies_sessions"]);
const archiveTools = new Set(["mybuddies_read", "mybuddies_status", "mybuddies_log"]);
const executionStarted = "session.execution.started";
const terminalEvents = new Set([
  "session.execution.succeeded", "session.execution.failed", "session.execution.interrupted", "session.deleted",
]);

function wakeId(task) {
  const digest = createHash("sha256").update(`opencode-mybuddies:wake:${task.id}:${task.turn}`).digest("hex");
  return `msg_${digest.slice(0, 32)}`;
}

function isNotFound(error) {
  const kinds = ["NotFound", "SessionNotFound", "SessionNotFoundError"];
  return error?.status === 404 || error?.response?.status === 404
    || kinds.includes(error?._tag) || kinds.includes(error?.name);
}

function matchesProject(location, projectID, sessionDirectory) {
  if (projectID !== undefined && projectID !== location.project.id) {
    // OpenCode occasionally registers duplicate project records for the same
    // directory (git init/moves rebuild the record). Two ids can share one
    // canonical directory: judge by the directory before declaring the
    // session unavailable, otherwise every token round would skip it.
    return projectDirectory(undefined, sessionDirectory) === projectDirectory(undefined, location.directory);
  }
  if (location.project.canonical !== parse(location.project.canonical).root) {
    return projectID === location.project.id;
  }
  return projectDirectory(undefined, sessionDirectory) === projectDirectory(undefined, location.directory);
}

function v2Host(ctx) {
  const { session, location } = ctx;
  // OpenCode before 2.3 does not expose an execution start time on session.get.
  const legacyActivity = /^v?2\.[012]\./u.test(ctx.app.version);
  const running = new Map();
  let epoch = 0;
  const eventEpoch = new Map();
  const idleProbes = new Map();

  function probeIdle(id) {
    if (idleProbes.has(id)) return idleProbes.get(id);
    let timer;
    const idle = session.wait({ sessionID: id }).then(
      () => ({ state: "idle" }),
      () => ({ state: "unknown" }),
    ).finally(() => {
      clearTimeout(timer);
      idleProbes.delete(id);
    });
    // Reuse the probe while an execution already in flight at plugin load runs.
    const probe = Promise.race([idle, new Promise((resolve) => {
      timer = setTimeout(() => resolve({ state: "busy" }), 75);
    })]);
    idleProbes.set(id, probe);
    return probe;
  }

  async function get(id) {
    try {
      const record = await session.get({ sessionID: id }, apiOptions());
      return matchesProject(location, record.projectID, record.location.directory) && !record.time.archived ? record : null;
    } catch (error) {
      if (isNotFound(error)) return null;
      throw error;
    }
  }
  return {
    retryWake: true,
    includeWakeDelta: true,
    // Bodyless notices land in the inbox without resuming the session, so the
    // convergence notice is safe to deliver on this host.
    resumelessNotify: true,
    eventTypes: [executionStarted, ...terminalEvents],
    observe(event) {
      // Older hosts can deliver events outside the requested types.
      if (event.type === executionStarted) {
        running.set(event.data.sessionID, millis(event.created));
        eventEpoch.set(event.data.sessionID, ++epoch);
        return { id: event.data.sessionID, started: true, since: millis(event.created) };
      }
      if (event.type === "session.deleted") {
        running.delete(event.data.sessionID);
        eventEpoch.set(event.data.sessionID, ++epoch);
        return { id: event.data.sessionID, reason: "deleted" };
      }
      if (terminalEvents.has(event.type)) {
        const since = running.get(event.data.sessionID);
        const at = millis(event.created);
        // A terminal event emitted before the recorded execution started is a
        // delayed leftover from an older execution: ignore it entirely. The
        // cache and the epoch stay untouched, so a later genuine event for the
        // current execution still carries its identity.
        if (since !== undefined && at < since) return null;
        running.delete(event.data.sessionID);
        eventEpoch.set(event.data.sessionID, ++epoch);
        return {
          id: event.data.sessionID,
          reason: event.type.slice("session.execution.".length),
          busySince: since,
        };
      }
      return null;
    },
    isRunning: (id) => running.has(id),
    runningSince: (id) => running.get(id),
    // Plugin reloads lose the execution events observed before the reload. Rebuild
    // the running set from the sessions' busy timestamps so long-thinking holders
    // keep their token across a reload. Any event observed for a session while its
    // query was in flight is newer truth, so the stale snapshot is dropped.
    async refreshRunning(ids) {
      const stamp = epoch;
      for (const id of ids ?? []) {
        try {
          const record = await get(id);
          if (!record || millis(record.time.busy) <= millis(record.time.idle)) continue;
          if ((eventEpoch.get(id) ?? 0) > stamp) continue;
          running.set(id, millis(record.time.busy));
        } catch {
          // Keep whatever the event stream already knows.
        }
      }
    },
    creationLocation: { directory: location.directory, workspaceID: location.workspaceID },
    exists: async (id) => Boolean(await get(id)),
    async state(id) {
      try {
        const record = await session.get({ sessionID: id }, apiOptions());
        if (!matchesProject(location, record.projectID, record.location.directory)) {
          return { state: "unavailable" };
        }
        if (record.time.archived) return { state: "archived" };
        const busySince = millis(record.time.busy);
        const idleSince = millis(record.time.idle);
        // lastExecution is the real latest execution start (absent on legacy
        // hosts): it alone feeds the stop reconciliation and the snapshot
        // staleness checks. Legacy idle transitions never lift a stop — the
        // started event is their only resume path.
        if (busySince || !legacyActivity) {
          return busySince > idleSince
            ? { state: "busy", busySince, lastExecution: busySince }
            : { state: "idle", lastExecution: busySince };
        }
        const started = running.get(id);
        if (started > idleSince) {
          return { state: "busy", busySince: started, lastExecution: started };
        }
        // OpenCode before 2.3 exposes no busy timestamp: the idle probe only
        // feeds scheduling.
        return await probeIdle(id);
      } catch (error) {
        if (isNotFound(error)) return { state: "deleted" };
        return { state: "unknown" };
      }
    },
    async list(self) {
      // Walk the pages with the SDK's cursor shape (page.cursor.next), capped
      // at 200 sessions so the per-session probes below stay bounded.
      const entries = [];
      let next;
      do {
        const page = await session.list({
          directory: location.directory, limit: 100, archived: false, ...(next ? { cursor: next } : {}),
        }, apiOptions());
        entries.push(...page.data);
        next = page.cursor?.next ?? null;
      } while (next && entries.length < 200);
      return { sessions: entries.filter((item) => item.id !== self).map(({ id, title }) => ({ id, title })) };
    },
    async validateAgents(ids) {
      if (ids.length === 0) return;
      const listed = await ctx.agent.list();
      const entries = Array.isArray(listed) ? listed : (listed.data ?? []);
      const available = new Set(entries.map((agent) => agent.id));
      for (const id of ids) requireBus(available.has(id), `Unknown OpenCode agent ${id}.`);
    },
    async ensureCreated(member, target, room) {
      const record = await session.create({
        id: member.session_id,
        location: target,
        title: `MyBuddies · ${member.name}`,
        metadata: { mybuddiesRoom: room },
        ...(member.agent ? { agent: member.agent } : {}),
      }, apiOptions());
      requireBus(record.id === member.session_id && record.metadata?.mybuddiesRoom === room
        && !record.time.archived && matchesProject(location, record.projectID, record.location.directory),
      `The reserved OpenCode session for ${member.name} does not belong to this room.`);
    },
    remove: (id) => session.remove({ sessionID: id }, apiOptions()),
    notify: (id, text, description, { messageId, notice = "closed" } = {}) => session.synthetic({
      id: messageId ?? `msg_${createHash("sha256").update(`opencode-mybuddies:notify:${id}:${randomUUID()}`).digest("hex").slice(0, 28)}`,
      sessionID: id, delivery: "queue", resume: false, text, description,
      metadata: { mybuddies: { notice } },
    }, apiOptions()),
    // Feedback rides a steer delivery: it enters the recipient's inbox right
    // away, so a running execution sees the submitted comment at its next
    // model call instead of waiting for a queue flush.
    feedback: (id, text, messageId) => session.synthetic({
      id: messageId, sessionID: id, delivery: "steer", resume: false, text,
      description: "MyBuddies · Feedback",
      metadata: { mybuddies: { notice: "feedback" } },
    }, apiOptions()),
    wake: (task, text, { resume = true, description = "MyBuddies speaking token" } = {}) => session.synthetic({
      id: wakeId(task), sessionID: task.session_id, delivery: "queue", resume, text,
      description, metadata: { mybuddies: { room: task.id, turn: task.turn } },
    }, apiOptions()),
  };
}

async function setup(ctx) {
  const location = roomLocation(ctx.location);
  const bus = await openBus(databasePath(location), { project: location });
  const host = v2Host(ctx);
  const runtime = createRuntime(bus, host);
  const events = new AbortController();
  try {
    await ctx.tool.transform((editor) => {
      for (const [name, tool] of Object.entries(tools)) {
        editor.add({
          name, description: tool.description, input: tool.input, options: { codemode: false },
          execute: async (input, context) => ({ content: JSON.stringify(await runtime.invoke(name, context.sessionID, input)) }),
        });
      }
    });
    await ctx.session.hook("context", (event) => {
      // System notices stay visible in the transcript but never reach the model.
      if (event.messages) {
        event.messages = event.messages.filter((message) =>
          !(message.metadata?.mybuddies?.systemNotice === true));
      }
      const membership = bus.membershipState(event.sessionID);
      if (membership === "live") return;
      for (const name of Object.keys(tools)) {
        if (entryTools.has(name) || (membership === "archived" && archiveTools.has(name))) continue;
        delete event.tools[name];
      }
    });
    await ctx.command.transform((editor) => {
      editor.add({
        name: "mybuddies-start",
        description: "Start a discussion. Usage: /mybuddies-start alice,bob | your topic",
        async execute({ sessionID, prompt }) {
          const text = prompt.text ?? "";
          const divider = text.indexOf("|");
          requireBus(divider >= 0, "Usage: /mybuddies-start alice,bob | your topic");
          const peers = text.slice(0, divider).split(",").map((name) => ({ name }));
          const result = await runtime.invoke("mybuddies_start", sessionID, { peers, topic: text.slice(divider + 1) });
          if (!result.ok) throw new BusError(result.error);
        },
      });
      editor.add({
        name: "mybuddies-control",
        description: "Manage this room. Usage: /mybuddies-control pause | resume | skip TURN | close",
        async execute({ sessionID, prompt }) {
          const [action, turn, ...extra] = (prompt.text ?? "").trim().split(/\s+/u);
          requireBus(!extra.length && ((action === "skip" && /^\d+$/u.test(turn ?? ""))
            || (["pause", "resume", "close"].includes(action) && turn === undefined)),
          "Usage: /mybuddies-control pause | resume | skip TURN | close");
          const result = action === "close"
            ? await runtime.invoke("mybuddies_close", sessionID, {})
            : await runtime.invoke("mybuddies_control", sessionID, action === "skip" ? { action, turn: Number(turn) } : { action });
          if (!result.ok) throw new BusError(result.error);
        },
      });
      editor.add({
        name: "mybuddies-prune",
        description: "Prune every closed discussion in this project. Usage: /mybuddies-prune",
        async execute({ sessionID }) {
          const result = runtime.bus.pruneClosed();
          // Idempotent notice: the same ID reuses the one existing message, so the
          // transcript never accumulates prune banners.
          await ctx.session.synthetic({
            id: `msg_${createHash("sha256").update(`opencode-mybuddies:prune-notice:${sessionID}`).digest("hex").slice(0, 32)}`,
            sessionID, delivery: "queue", resume: false,
            text: `MyBuddies cleanup complete: ${result.rooms} archived room(s), ${result.events} event(s)${result.invitations ? `, ${result.invitations} delivered note(s)` : ""}.`,
            description: "MyBuddies · Cleanup complete",
            metadata: { mybuddies: { systemNotice: true } },
          }, apiOptions());
        },
      });
    });
    const watch = (async () => {
      for await (const event of ctx.event.subscribe({ types: host.eventTypes, signal: events.signal })) {
        const settled = host.observe(event);
        if (!settled) continue;
        if (settled.started) {
          runtime.executionStarted(settled.id, settled.since);
          continue;
        }
        runtime.sessionSettled(settled.id, settled.reason, settled.busySince);
        if (settled.reason === "deleted") runtime.memberDeleted(settled.id);
      }
    })().catch((error) => {
      if (!events.signal.aborted) console.warn("MyBuddies session events:", error);
    });
    await host.refreshRunning?.(bus.liveSessions());
    // Reconcile durable stops against host truth once at startup: an execution
    // the plugin missed while it was unloaded lifts the stop immediately.
    for (const sessionId of bus.liveSessions()) {
      const observed = await host.state?.(sessionId).catch(() => null);
      if (observed?.lastExecution) bus.reconcileStop(sessionId, observed.lastExecution);
    }
    runtime.run();
    return async () => {
      events.abort();
      await Promise.all([watch, runtime.stop()]);
    };
  } catch (error) {
    events.abort();
    await runtime.stop();
    throw error;
  }
}

function v1Host(input) {
  const { client, directory, project } = input;
  const canonical = project.worktree ?? input.worktree;
  const location = { directory, project: { id: project.id, canonical: resolve(canonical || directory) } };
  const options = () => ({ query: { directory }, ...apiOptions() });
  const value = (result) => {
    if (result.error || !result.response?.ok) throw new Error(result.error?.data?.message ?? `OpenCode HTTP ${result.response?.status ?? "unavailable"}`);
    return result.data;
  };
  async function get(id) {
    const result = await client.session.get({ path: { id }, ...options() });
    if (result.response?.status === 404) return null;
    const record = value(result);
    return matchesProject(location, record.projectID, record.directory) && !record.time.archived ? record : null;
  }
  return {
    exists: async (id) => Boolean(await get(id)),
    openingGrace: true,
    async state(id) {
      try {
        const result = await client.session.get({ path: { id }, ...options() });
        if (result.response?.status === 404) return { state: "deleted" };
        const record = value(result);
        if (!matchesProject(location, record.projectID, record.directory)) return { state: "unavailable" };
        if (record.time.archived) return { state: "archived" };
        const states = value(await client.session.status(options()));
        return { state: !states[id] || states[id].type === "idle" ? "idle" : "busy" };
      } catch {
        return { state: "unknown" };
      }
    },
    async list(self) {
      const list = value(await client.session.list(options()));
      return { sessions: list.filter((item) => item.id !== self && !item.time.archived).slice(0, 30).map(({ id, title }) => ({ id, title })) };
    },
    async validateAgents(ids) {
      if (ids.length === 0) return;
      const available = new Set(value(await client.app.agents(options())).map((agent) => agent.name));
      for (const id of ids) requireBus(available.has(id), `Unknown OpenCode agent ${id}.`);
    },
    async create({ name }) {
      return value(await client.session.create({ body: { title: `MyBuddies · ${name}` }, ...options() })).id;
    },
    async remove(id) {
      value(await client.session.delete({ path: { id }, ...options() }));
    },
    // OpenCode 1's promptAsync has no idempotency key: notices cannot be
    // deduplicated on that host, so the caller's messageId is accepted but
    // unused. V1 delivery stays one-shot by design.
    async notify(id, text) {
      value(await client.session.promptAsync({
        path: { id }, ...options(),
        body: { parts: [{ type: "text", text }] },
      }));
    },
    async wake(task, text) {
      value(await client.session.promptAsync({
        path: { id: task.session_id }, ...options(),
        body: { ...(task.agent ? { agent: task.agent } : {}), parts: [{ type: "text", text }] },
      }));
    },
  };
}

function v1Schema(definition, z) {
  let result;
  if (definition.type === "object") {
    result = z.object(Object.fromEntries(Object.entries(definition.properties).map(([key, field]) => {
      const schema = v1Schema(field, z);
      return [key, definition.required.includes(key) ? schema : schema.optional()];
    }))).strict();
  } else if (definition.type === "array") {
    result = z.array(v1Schema(definition.items, z)).min(definition.minItems).max(definition.maxItems);
  } else if (definition.type === "integer") {
    result = z.number().int().min(definition.minimum).max(definition.maximum);
  } else if (definition.type === "boolean") {
    result = z.boolean();
  } else {
    result = definition.enum ? z.enum(definition.enum) : z.string().min(definition.minLength).max(definition.maxLength);
  }
  return definition.description ? result.describe(definition.description) : result;
}

async function server(input) {
  const { tool } = await import("@opencode-ai/plugin/tool");
  const project = projectDirectory(input.project.worktree ?? input.worktree, input.directory);
  const bus = await openBus(databasePath(project), { project });
  const runtime = createRuntime(bus, v1Host(input));
  const hooks = {
    tool: Object.fromEntries(Object.entries(tools).map(([name, definition]) => [
      name, tool({
        description: definition.description,
        args: v1Schema(definition.input, tool.schema).shape,
        execute: async (args, { sessionID }) => JSON.stringify(await runtime.invoke(name, sessionID, args)),
      }),
    ])),
    event: async ({ event }) => {
      if (event.type === "session.idle") runtime.sessionSettled(event.properties.sessionID);
      if (event.type === "session.deleted") {
        runtime.sessionSettled(event.properties.info.id);
        runtime.memberDeleted(event.properties.info.id);
      }
      if (event.type === "server.instance.disposed" || event.type === "global.disposed") await runtime.stop();
    },
  };
  runtime.run();
  return hooks;
}

export default { id, setup, server };
export { v2Host };
