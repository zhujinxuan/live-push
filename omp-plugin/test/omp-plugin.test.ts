import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { probeHealthz, type EnsureHubOptions, type EnsureHubResult } from "../../hub/src/ensure-hub";
import { startHubServer, type HubServerHandle } from "../../hub/src/server";
import {
  createLivePushExtension,
  type LivePushExtensionOptions,
  type OmpExtensionAPI,
  type OmpExtensionContext,
  type OmpRootOwner,
} from "../src/live-push";

const tempDirs: string[] = [];
const activeHubs: HubServerHandle[] = [];
const cleanups: Array<() => Promise<void> | void> = [];

function makeTempDir(prefix = "live-push-omp-test-"): string {
  const dir = mkdtempSync(path.join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

class FakeSessionManager {
  constructor(
    private id: string,
    private file?: string,
    private parentSession?: string,
  ) {}

  getSessionId(): string {
    return this.id;
  }

  getSessionFile(): string | undefined {
    return this.file;
  }

  getHeader(): { parentSession?: string } | undefined {
    return this.parentSession !== undefined ? { parentSession: this.parentSession } : {};
  }

  setSession(id: string, file?: string): void {
    this.id = id;
    if (file !== undefined) {
      this.file = file;
    }
  }
}

interface SentMessageRecord {
  blocks: unknown;
  options: unknown;
}

function createFakeOmpHarness(initialName?: string) {
  const handlers = new Map<string, Array<(event: any, ctx: OmpExtensionContext) => any>>();
  const commands = new Map<string, { description: string; handler: (args: string, ctx: OmpExtensionContext) => Promise<void> | void }>();
  const sentMessages: SentMessageRecord[] = [];
  let sessionName = initialName;

  const pi: OmpExtensionAPI = {
    on(eventName, handler) {
      const list = handlers.get(eventName) ?? [];
      list.push(handler);
      handlers.set(eventName, list);
    },
    registerCommand(name, spec) {
      commands.set(name, spec);
    },
    sendUserMessage(blocks, options) {
      sentMessages.push({ blocks, options });
    },
    getSessionName() {
      return sessionName;
    },
  };

  async function emit(eventName: string, event: any, ctx: OmpExtensionContext): Promise<void> {
    for (const handler of handlers.get(eventName) ?? []) {
      await handler(event, ctx);
    }
  }

  async function runCommand(name: string, args: string, ctx: OmpExtensionContext): Promise<void> {
    const cmd = commands.get(name);
    if (!cmd) {
      throw new Error(`Command not registered: ${name}`);
    }
    await cmd.handler(args, ctx);
  }

  function setSessionName(name: string | undefined): void {
    sessionName = name;
  }

  return { pi, emit, runCommand, sentMessages, commands, setSessionName };
}

function createFakeContext(opts: {
  sessionManager: FakeSessionManager;
  cwd?: string;
  idle?: boolean;
  agentKind?: string;
  agent?: { kind?: string };
  timeoutDelays?: number[];
}): {
  ctx: OmpExtensionContext;
  notifications: Array<{ message: string; level?: string }>;
  setIdle: (idle: boolean) => void;
} {
  let isIdleFlag = opts.idle ?? true;
  const notifications: Array<{ message: string; level?: string }> = [];

  const ctx: OmpExtensionContext = {
    cwd: opts.cwd ?? "C:/Users/dev/workspace/demo",
    sessionManager: opts.sessionManager,
    ...(opts.agentKind !== undefined ? { agentKind: opts.agentKind } : {}),
    ...(opts.agent !== undefined ? { agent: opts.agent } : {}),
    isIdle: () => isIdleFlag,
    setTimeout: (fn, ms) => {
      opts.timeoutDelays?.push(ms);
      return setTimeout(fn, ms);
    },
    setInterval: (fn, ms) => setInterval(fn, ms),
    ui: {
      notify(message: string, level?: string) {
        notifications.push({ message, level });
      },
    },
  };

  return {
    ctx,
    notifications,
    setIdle: (idle: boolean) => {
      isIdleFlag = idle;
    },
  };
}

async function waitFor<T>(fn: () => Promise<T | null | false>, timeoutMs = 3000): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const value = await fn();
    if (value) {
      return value;
    }
    await Bun.sleep(20);
  }
  throw new Error(`Timed out waiting after ${timeoutMs}ms`);
}

async function listSessionIds(hub: HubServerHandle): Promise<string[]> {
  const response = await fetch(`http://127.0.0.1:${hub.port}/sessions?harness=omp`, {
    headers: { Authorization: `Bearer ${hub.token}` },
  });
  const data = (await response.json()) as { sessions: Array<{ session_id: string }> };
  return data.sessions.map(({ session_id }) => session_id);
}

// A test worker may lose its Hub during teardown. Never let it start a detached
// Hub that would outlive the fixture and hold its Windows state directory open.
async function probeOnlyEnsureHub({ port }: EnsureHubOptions = {}): Promise<EnsureHubResult> {
  const health = port ? await probeHealthz(port) : null;
  if (!health) throw new Error("Fixture Hub unavailable");
  return { ok: true, started: false, health };
}

async function setupLifecycle(options: LivePushExtensionOptions = {}) {
  const homeDir = makeTempDir();
  const hub = await startHubServer({ homeDir, port: 0 });
  activeHubs.push(hub);
  const harness = createFakeOmpHarness();
  createLivePushExtension({
    homeDir,
    port: hub.port,
    ownerRegistry: new Map<string, OmpRootOwner>(),
    ensureHubFn: probeOnlyEnsureHub,
    ...options,
  })(harness.pi);
  return { homeDir, hub, harness };
}

afterEach(async () => {
  while (cleanups.length > 0) {
    await cleanups.pop()!();
  }
  while (activeHubs.length > 0) {
    await activeHubs.pop()!.stop();
  }
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe("omp-plugin extension", () => {
  test("registers a Top-Level Session via first-frame auth and disconnects cleanly on session_shutdown", async () => {
    const homeDir = makeTempDir();
    const hub = await startHubServer({ homeDir, port: 0 });
    activeHubs.push(hub);

    const harness = createFakeOmpHarness("root-chat");
    const ownerRegistry = new Map<string, OmpRootOwner>();
    const ext = createLivePushExtension({
      homeDir,
      port: hub.port,
      ownerRegistry,
      ensureHubFn: probeOnlyEnsureHub,
      reconnectBaseMs: 50,
      reconnectMaxMs: 200,
    });
    ext(harness.pi);

    const sm = new FakeSessionManager("omp-root-1", "C:/sessions/omp-root-1.jsonl");
    const { ctx } = createFakeContext({ sessionManager: sm, cwd: "C:\\Users\\Dev\\Proj" });
    cleanups.push(() => harness.emit("session_shutdown", {}, ctx));

    await harness.emit("session_start", {}, ctx);

    const sessions = await waitFor(async () => {
      const res = await fetch(`http://127.0.0.1:${hub.port}/sessions?harness=omp`, {
        headers: { Authorization: `Bearer ${hub.token}` },
      });
      const data = (await res.json()) as { sessions: Array<Record<string, unknown>> };
      return data.sessions.length > 0 ? data.sessions : null;
    });

    expect(sessions).toHaveLength(1);
    expect(sessions[0].harness).toBe("omp");
    expect(sessions[0].session_id).toBe("omp-root-1");
    expect(sessions[0].cwd).toBe("c:/Users/Dev/Proj");
    expect(sessions[0].title).toBe("root-chat");

    await harness.emit("session_shutdown", {}, ctx);

    await waitFor(async () => {
      const res = await fetch(`http://127.0.0.1:${hub.port}/sessions?harness=omp`, {
        headers: { Authorization: `Bearer ${hub.token}` },
      });
      const data = (await res.json()) as { sessions: Array<Record<string, unknown>> };
      return data.sessions.length === 0 ? true : null;
    });
  });

  test("excludes subagents across all five guard signals before ensureHub or WS /register", async () => {
    const homeDir = makeTempDir();
    const hub = await startHubServer({ homeDir, port: 0 });
    activeHubs.push(hub);

    let ensureCalls = 0;
    const trackingEnsureHub: typeof probeOnlyEnsureHub = async (opts) => {
      ensureCalls++;
      return probeOnlyEnsureHub(opts);
    };

    const ownerRegistry = new Map<string, OmpRootOwner>();
    const harness = createFakeOmpHarness("root");
    const ext = createLivePushExtension({
      homeDir,
      port: hub.port,
      ownerRegistry,
      ensureHubFn: trackingEnsureHub,
    });
    ext(harness.pi);

    // 1. ctx.agentKind === "sub"
    const sub1 = createFakeContext({
      sessionManager: new FakeSessionManager("sub-agent-kind", "C:/sessions/sub1.jsonl"),
      agentKind: "sub",
    });
    await harness.emit("session_start", {}, sub1.ctx);

    // 2. ctx.agent.kind === "sub"
    const sub2 = createFakeContext({
      sessionManager: new FakeSessionManager("sub-nested-kind", "C:/sessions/sub2.jsonl"),
      agent: { kind: "sub" },
    });
    await harness.emit("session_start", {}, sub2.ctx);

    // 3. header.parentSession truthy
    const sub3 = createFakeContext({
      sessionManager: new FakeSessionManager("sub-parent-hdr", "C:/sessions/sub3.jsonl", "root-1"),
    });
    await harness.emit("session_start", {}, sub3.ctx);

    expect(ensureCalls).toBe(0);

    // Now register the real Top-Level Session
    const rootSm = new FakeSessionManager("root-1", "C:\\sessions\\root-1.jsonl");
    const root = createFakeContext({ sessionManager: rootSm });
    cleanups.push(() => harness.emit("session_shutdown", {}, root.ctx));
    await harness.emit("session_start", {}, root.ctx);

    await waitFor(async () => {
      const res = await fetch(`http://127.0.0.1:${hub.port}/sessions?harness=omp`, {
        headers: { Authorization: `Bearer ${hub.token}` },
      });
      const data = (await res.json()) as { sessions: Array<Record<string, unknown>> };
      return data.sessions.length === 1 ? data.sessions : null;
    });
    expect(ensureCalls).toBe(1);

    // 4. Nested task transcript path (<parentRoot>/<child>.jsonl) even if same SessionManager or another
    const nestedSameSm = createFakeContext({
      sessionManager: new FakeSessionManager("sub-nested-path", "c:/sessions/root-1/task-99.jsonl"),
    });
    await harness.emit("session_start", {}, nestedSameSm.ctx);

    // 5. Non-root SessionManager instance in the same pane/process
    const otherSm = createFakeContext({
      sessionManager: new FakeSessionManager("sub-other-sm", "C:/sessions/unrelated-child.jsonl"),
    });
    await harness.emit("session_start", {}, otherSm.ctx);

    // Subagent session_shutdown must NOT disconnect the root session
    await harness.emit("session_shutdown", {}, otherSm.ctx);
    await harness.emit("session_shutdown", {}, sub1.ctx);

    await Bun.sleep(60);
    expect(ensureCalls).toBe(1);

    const res = await fetch(`http://127.0.0.1:${hub.port}/sessions?harness=omp`, {
      headers: { Authorization: `Bearer ${hub.token}` },
    });
    const data = (await res.json()) as { sessions: Array<{ session_id: string }> };
    expect(data.sessions.map((s) => s.session_id)).toEqual(["root-1"]);
  });

  test("atomically replaces session_id in Hub on session_switch and session_clear while ignoring subagent switches", async () => {
    const homeDir = makeTempDir();
    const hub = await startHubServer({ homeDir, port: 0 });
    activeHubs.push(hub);

    const harness = createFakeOmpHarness("initial-session");
    const ext = createLivePushExtension({
      homeDir,
      port: hub.port,
      ownerRegistry: new Map<string, OmpRootOwner>(),
      ensureHubFn: probeOnlyEnsureHub,
    });
    ext(harness.pi);

    const rootSm = new FakeSessionManager("omp-s1", "C:/sessions/omp-s1.jsonl");
    const { ctx } = createFakeContext({ sessionManager: rootSm, cwd: "C:/workspace/alpha" });
    cleanups.push(() => harness.emit("session_shutdown", {}, ctx));

    await harness.emit("session_start", {}, ctx);
    await waitFor(async () => {
      const res = await fetch(`http://127.0.0.1:${hub.port}/sessions?harness=omp`, {
        headers: { Authorization: `Bearer ${hub.token}` },
      });
      const data = (await res.json()) as { sessions: Array<{ session_id: string }> };
      return data.sessions.some((s) => s.session_id === "omp-s1") ? true : null;
    });

    // Subagent session_switch must NOT alter the root session
    const subCtx = createFakeContext({
      sessionManager: new FakeSessionManager("sub-switch", "C:/sessions/omp-s1/sub.jsonl"),
      agentKind: "sub",
    }).ctx;
    await harness.emit("session_switch", {}, subCtx);

    // Switch root session -> session_update
    rootSm.setSession("omp-s2", "C:/sessions/omp-s2.jsonl");
    harness.setSessionName("switched-session");
    await harness.emit("session_switch", {}, ctx);

    const afterSwitch = await waitFor(async () => {
      const res = await fetch(`http://127.0.0.1:${hub.port}/sessions?harness=omp`, {
        headers: { Authorization: `Bearer ${hub.token}` },
      });
      const data = (await res.json()) as { sessions: Array<Record<string, unknown>> };
      return data.sessions.some((s) => s.session_id === "omp-s2") ? data.sessions : null;
    });
    expect(afterSwitch).toHaveLength(1);
    expect(afterSwitch[0].session_id).toBe("omp-s2");
    expect(afterSwitch[0].title).toBe("switched-session");

    // Clear root session -> session_update
    rootSm.setSession("omp-s3", "C:/sessions/omp-s3.jsonl");
    harness.setSessionName("cleared-session");
    await harness.emit("session_clear", {}, { ...ctx, cwd: "C:/workspace/beta" });

    const afterClear = await waitFor(async () => {
      const res = await fetch(`http://127.0.0.1:${hub.port}/sessions?harness=omp`, {
        headers: { Authorization: `Bearer ${hub.token}` },
      });
      const data = (await res.json()) as { sessions: Array<Record<string, unknown>> };
      return data.sessions.some((s) => s.session_id === "omp-s3") ? data.sessions : null;
    });
    expect(afterClear).toHaveLength(1);
    expect(afterClear[0].session_id).toBe("omp-s3");
    expect(afterClear[0].cwd).toBe("c:/workspace/beta");
    expect(afterClear[0].title).toBe("cleared-session");
  });

  test("delivers POST /send frames with idle/busy auto semantics, explicit deliver_as passthrough, inline base64 images, and error acks", async () => {
    const homeDir = makeTempDir();
    const hub = await startHubServer({ homeDir, port: 0 });
    activeHubs.push(hub);

    const imgDir = makeTempDir();
    const pngPath = path.join(imgDir, "crop.PNG");
    const jpgPath = path.join(imgDir, "photo.jpeg");
    const webpPath = path.join(imgDir, "shot.webp");
    const pngBytes = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x01, 0x02]);
    const jpgBytes = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x03]);
    const webpBytes = Buffer.from("RIFF1234WEBP");
    writeFileSync(pngPath, pngBytes);
    writeFileSync(jpgPath, jpgBytes);
    writeFileSync(webpPath, webpBytes);

    const harness = createFakeOmpHarness("wake-chat");
    const ext = createLivePushExtension({
      homeDir,
      port: hub.port,
      ownerRegistry: new Map<string, OmpRootOwner>(),
      ensureHubFn: probeOnlyEnsureHub,
    });
    ext(harness.pi);

    const sm = new FakeSessionManager("omp-wake-1", "C:/sessions/omp-wake-1.jsonl");
    const { ctx, setIdle } = createFakeContext({ sessionManager: sm, idle: true });
    cleanups.push(() => harness.emit("session_shutdown", {}, ctx));

    await harness.emit("session_start", {}, ctx);
    await waitFor(async () => {
      const res = await fetch(`http://127.0.0.1:${hub.port}/sessions?harness=omp`, {
        headers: { Authorization: `Bearer ${hub.token}` },
      });
      const data = (await res.json()) as { sessions: Array<unknown> };
      return data.sessions.length === 1 ? true : null;
    });

    async function send(body: Record<string, unknown>) {
      const res = await fetch(`http://127.0.0.1:${hub.port}/send`, {
        method: "POST",
        headers: {
          Authorization: `Bearer ${hub.token}`,
          "content-type": "application/json",
        },
        body: JSON.stringify(body),
      });
      return { status: res.status, json: (await res.json()) as Record<string, unknown> };
    }

    // 1. auto + idle => omit deliverAs, attribution: "agent", delivery: "prompt", images attached
    setIdle(true);
    const r1 = await send({
      session_id: "omp-wake-1",
      message: "Inspect screenshots",
      images: [pngPath, jpgPath, webpPath],
      deliver_as: "auto",
    });
    expect(r1.status).toBe(200);
    expect(r1.json.delivery).toBe("prompt");
    expect(harness.sentMessages[0]).toEqual({
      blocks: [
        { type: "text", text: "Inspect screenshots" },
        { type: "image", data: pngBytes.toString("base64"), mimeType: "image/png" },
        { type: "image", data: jpgBytes.toString("base64"), mimeType: "image/jpeg" },
        { type: "image", data: webpBytes.toString("base64"), mimeType: "image/webp" },
      ],
      options: { attribution: "agent" },
    });
    expect("deliverAs" in (harness.sentMessages[0].options as Record<string, unknown>)).toBe(false);

    // 2. auto + busy => deliverAs: "followUp", attribution: "agent"
    setIdle(false);
    const r2 = await send({
      session_id: "omp-wake-1",
      message: "Queue behind current turn",
      deliver_as: "auto",
    });
    expect(r2.status).toBe(200);
    expect(r2.json.delivery).toBe("followUp");
    expect(harness.sentMessages[1]).toEqual({
      blocks: [{ type: "text", text: "Queue behind current turn" }],
      options: { deliverAs: "followUp", attribution: "agent" },
    });

    // 3. Explicit followUp / steer / aside while idle => forwarded verbatim
    setIdle(true);
    for (const mode of ["followUp", "steer", "aside"] as const) {
      const idx = harness.sentMessages.length;
      const r = await send({
        session_id: "omp-wake-1",
        message: `Mode ${mode}`,
        deliver_as: mode,
      });
      expect(r.status).toBe(200);
      expect(r.json.delivery).toBe(mode);
      expect(harness.sentMessages[idx].options).toEqual({
        deliverAs: mode,
        attribution: "agent",
      });
    }

    // 4. sendUserMessage throws => ack ok: false => Hub 502 delivery_failed
    const origSend = harness.pi.sendUserMessage;
    harness.pi.sendUserMessage = () => {
      throw new Error("TUI disposed");
    };
    const rFail = await send({
      session_id: "omp-wake-1",
      message: "Should fail cleanly",
    });
    harness.pi.sendUserMessage = origSend;
    expect(rFail.status).toBe(502);
    expect(rFail.json.error).toBe("delivery_failed");
    expect(String(rFail.json.detail)).toContain("TUI disposed");
  });

  test("registers /live-push-id command displaying session_id, Hub connection state, and 127.0.0.1:<port>", async () => {
    const homeDir = makeTempDir();
    const hub = await startHubServer({ homeDir, port: 0 });
    activeHubs.push(hub);

    const harness = createFakeOmpHarness("cmd-chat");
    const ext = createLivePushExtension({
      homeDir,
      port: hub.port,
      ownerRegistry: new Map<string, OmpRootOwner>(),
      ensureHubFn: probeOnlyEnsureHub,
    });
    ext(harness.pi);

    expect(harness.commands.has("live-push-id")).toBe(true);

    const sm = new FakeSessionManager("omp-cmd-1", "C:/sessions/omp-cmd-1.jsonl");
    const { ctx, notifications } = createFakeContext({ sessionManager: sm });
    cleanups.push(() => harness.emit("session_shutdown", {}, ctx));

    await harness.emit("session_start", {}, ctx);
    await waitFor(async () => {
      const res = await fetch(`http://127.0.0.1:${hub.port}/sessions?harness=omp`, {
        headers: { Authorization: `Bearer ${hub.token}` },
      });
      const data = (await res.json()) as { sessions: Array<unknown> };
      return data.sessions.length === 1 ? true : null;
    });

    await harness.runCommand("live-push-id", "", ctx);
    expect(notifications).toHaveLength(1);
    expect(notifications[0].message).toContain("omp-cmd-1");
    expect(notifications[0].message).toContain("connected");
    expect(notifications[0].message).toContain(`127.0.0.1:${hub.port}`);

    // Subagent invocation should show excluded state
    const sub = createFakeContext({
      sessionManager: new FakeSessionManager("sub-cmd-2", "C:/sessions/omp-cmd-1/sub.jsonl"),
      agentKind: "sub",
    });
    await harness.runCommand("live-push-id", "", sub.ctx);
    expect(sub.notifications).toHaveLength(1);
    expect(sub.notifications[0].message).toContain("sub-cmd-2");
    expect(sub.notifications[0].message).toContain("excluded");
    expect(sub.notifications[0].message).toContain(`127.0.0.1:${hub.port}`);

    // After session_shutdown should show disconnected
    await harness.emit("session_shutdown", {}, ctx);
    await harness.runCommand("live-push-id", "", ctx);
    expect(notifications).toHaveLength(2);
    expect(notifications[1].message).toContain("disconnected");
    expect(notifications[1].message).toContain(`127.0.0.1:${hub.port}`);
  });

  test("backs off after rejected first-frame auth and recovers when the token is repaired", async () => {
    const { homeDir, hub, harness } = await setupLifecycle({ reconnectBaseMs: 20, reconnectMaxMs: 60 });
    const tokenPath = path.join(homeDir, "token");
    writeFileSync(tokenPath, `${"0".repeat(64)}\n`);
    const timeoutDelays: number[] = [];
    const { ctx } = createFakeContext({ sessionManager: new FakeSessionManager("auth-recovery"), timeoutDelays });
    cleanups.push(() => harness.emit("session_shutdown", {}, ctx));

    await harness.emit("session_start", {}, ctx);
    await waitFor(async () => timeoutDelays.length >= 3);
    expect(timeoutDelays.slice(0, 3)).toEqual([20, 40, 60]);
    expect(await listSessionIds(hub)).toEqual([]);

    writeFileSync(tokenPath, `${hub.token}\n`);
    await waitFor(async () => (await listSessionIds(hub)).includes("auth-recovery"));
  });

  test("shuts down the owning manager even if its transcript is gone, then admits a fresh root", async () => {
    const { hub, harness } = await setupLifecycle();
    const manager = new FakeSessionManager("outgoing-root");
    const { ctx } = createFakeContext({ sessionManager: manager });
    const { ctx: freshCtx } = createFakeContext({ sessionManager: new FakeSessionManager("fresh-root") });
    cleanups.push(() => harness.emit("session_shutdown", {}, freshCtx));
    cleanups.push(() => {
      manager.getSessionId = () => "outgoing-root";
      return harness.emit("session_shutdown", {}, ctx);
    });

    await harness.emit("session_start", {}, ctx);
    await waitFor(async () => (await listSessionIds(hub)).includes("outgoing-root"));
    manager.getSessionId = () => {
      throw new Error("transcript disposed");
    };
    await harness.emit("session_shutdown", {}, ctx);
    await waitFor(async () => (await listSessionIds(hub)).length === 0);

    await harness.emit("session_start", {}, freshCtx);
    await waitFor(async () => (await listSessionIds(hub)).includes("fresh-root"));
  });

  test("cancels a pending retry through the host scheduler without restarting on session switch", async () => {
    let ensureCalls = 0;
    const { harness } = await setupLifecycle({
      ensureHubFn: async () => {
        ensureCalls++;
        throw new Error("Hub unavailable");
      },
    });
    const manager = new FakeSessionManager("retry-root");
    const { ctx } = createFakeContext({ sessionManager: manager });
    const pending = new Set<NodeJS.Timeout>();
    const host = {
      ...ctx,
      setTimeout(fn: () => void) {
        // Use a real host handle without waiting on it; shutdown must deregister it.
        const timer = setTimeout(fn, 60_000);
        pending.add(timer);
        return timer;
      },
      clearTimer(timer: NodeJS.Timeout) {
        pending.delete(timer);
        clearTimeout(timer);
      },
    };
    cleanups.push(() => {
      for (const timer of pending) clearTimeout(timer);
    });
    cleanups.push(() => harness.emit("session_shutdown", {}, host));

    await harness.emit("session_start", {}, host);
    await waitFor(async () => pending.size === 1);
    manager.setSession("switched-during-retry");
    await harness.emit("session_switch", { type: "session_switch", reason: "new" }, host);
    const attemptsBeforeShutdown = ensureCalls;

    await harness.emit("session_shutdown", {}, host);
    expect(pending.size).toBe(0);
    expect(attemptsBeforeShutdown).toBe(1);
  });

  test("excludes a nested transcript even when it is observed before any root lifecycle event", async () => {
    const { homeDir, hub, harness } = await setupLifecycle();
    const rootFile = path.join(homeDir, "parent.jsonl");
    writeFileSync(rootFile, "");
    const { ctx: childCtx } = createFakeContext({
      sessionManager: new FakeSessionManager("nested-first", path.join(homeDir, "parent", "child.jsonl")),
    });
    const { ctx: rootCtx } = createFakeContext({
      sessionManager: new FakeSessionManager("real-root", rootFile),
    });
    cleanups.push(() => harness.emit("session_shutdown", {}, childCtx));
    cleanups.push(() => harness.emit("session_shutdown", {}, rootCtx));

    await harness.emit("session_start", {}, childCtx);
    await harness.emit("session_start", {}, rootCtx);
    await waitFor(async () => (await listSessionIds(hub)).includes("real-root"));
    expect(await listSessionIds(hub)).toEqual(["real-root"]);
  });

  test("withdraws the old route when an owning transcript branches into excluded provenance", async () => {
    const { hub, harness } = await setupLifecycle();
    const manager = new FakeSessionManager("eligible-root", "C:/sessions/root.jsonl");
    const { ctx } = createFakeContext({ sessionManager: manager });
    cleanups.push(() => {
      manager.getHeader = () => ({});
      return harness.emit("session_shutdown", {}, ctx);
    });
    await harness.emit("session_start", {}, ctx);
    await waitFor(async () => (await listSessionIds(hub)).includes("eligible-root"));

    manager.setSession("branched", "C:/sessions/branched.jsonl");
    manager.getHeader = () => ({ parentSession: "eligible-root" });
    await harness.emit("session_branch", { type: "session_branch", reason: "branch" }, ctx);
    await waitFor(async () => (await listSessionIds(hub)).length === 0);

    manager.setSession("new-root", "C:/sessions/new.jsonl");
    manager.getHeader = () => ({});
    await harness.emit("session_switch", { type: "session_switch", reason: "new" }, ctx);
    await waitFor(async () => (await listSessionIds(hub)).includes("new-root"));
  });

  test("reports an invalid client port in-session without trying to start the Hub", async () => {
    let ensureCalls = 0;
    const { harness } = await setupLifecycle({
      port: 0,
      ensureHubFn: async () => {
        ensureCalls++;
        throw new Error("must not be called");
      },
    });
    const { ctx, notifications } = createFakeContext({ sessionManager: new FakeSessionManager("invalid-port") });
    cleanups.push(() => harness.emit("session_shutdown", {}, ctx));

    await harness.emit("session_start", {}, ctx);
    await harness.runCommand("live-push-id", "", ctx);
    expect(ensureCalls).toBe(0);
    expect(notifications[0]?.message).toContain("invalid");
    expect(notifications[0]?.message).toContain("invalid-port");
  });

  test("acknowledges delivery on the native message start instead of waiting for the turn to finish", async () => {
    const { hub, harness } = await setupLifecycle();
    const { ctx } = createFakeContext({ sessionManager: new FakeSessionManager("slow-turn") });
    cleanups.push(() => harness.emit("session_shutdown", {}, ctx));
    await harness.emit("session_start", {}, ctx);
    await waitFor(async () => (await listSessionIds(hub)).includes("slow-turn"));

    const turn = Promise.withResolvers<void>();
    const submitted = Promise.withResolvers<void>();
    const startMessage = Promise.withResolvers<void>();
    harness.pi.sendUserMessage = async (content) => {
      submitted.resolve();
      await startMessage.promise;
      await harness.emit("message_start", {
        type: "message_start",
        message: { role: "user", attribution: "agent", content },
      }, ctx);
      await turn.promise;
    };
    const response = fetch(`http://127.0.0.1:${hub.port}/send`, {
      method: "POST",
      headers: { Authorization: `Bearer ${hub.token}`, "Content-Type": "application/json" },
      body: JSON.stringify({ session_id: "slow-turn", message: "Hold the turn", timeout_ms: 700 }),
    });
    try {
      await submitted.promise;
      startMessage.resolve();
      expect((await response).status).toBe(200);
    } finally {
      startMessage.resolve();
      turn.resolve();
    }
  });

  test("reconnects with exponential backoff via ctx.setTimeout after Hub restart and recovers POST /send", async () => {
    const homeDir = makeTempDir();
    const hub1 = await startHubServer({ homeDir, port: 0 });
    const port = hub1.port;
    activeHubs.push(hub1);

    let failCount = 2;
    const flakyEnsureHub: typeof probeOnlyEnsureHub = async (opts) => {
      if (failCount > 0) {
        failCount--;
        throw new Error("simulated hub startup failure");
      }
      return probeOnlyEnsureHub(opts);
    };

    const timeoutDelays: number[] = [];
    const harness = createFakeOmpHarness("reconnect-chat");
    const ext = createLivePushExtension({
      homeDir,
      port,
      ownerRegistry: new Map<string, OmpRootOwner>(),
      ensureHubFn: flakyEnsureHub,
      reconnectBaseMs: 40,
      reconnectMaxMs: 100,
    });
    ext(harness.pi);

    const sm = new FakeSessionManager("omp-reconn-1", "C:/sessions/omp-reconn-1.jsonl");
    const { ctx } = createFakeContext({ sessionManager: sm, timeoutDelays });
    cleanups.push(() => harness.emit("session_shutdown", {}, ctx));

    await harness.emit("session_start", {}, ctx);

    // Fails twice (delays 40ms, 80ms) before connecting on 3rd attempt
    await waitFor(async () => {
      const res = await fetch(`http://127.0.0.1:${port}/sessions?harness=omp`, {
        headers: { Authorization: `Bearer ${hub1.token}` },
      });
      const data = (await res.json()) as { sessions: Array<{ session_id: string }> };
      return data.sessions.some((s) => s.session_id === "omp-reconn-1") ? true : null;
    });
    expect(timeoutDelays).toEqual([40, 80]);

    // Stop hub1 and start hub2 on the same port
    await hub1.stop();
    const hub2 = await startHubServer({ homeDir, port });
    activeHubs.push(hub2);

    // Backoff must have reset to 40ms on reconnect
    await waitFor(async () => {
      const res = await fetch(`http://127.0.0.1:${port}/sessions?harness=omp`, {
        headers: { Authorization: `Bearer ${hub2.token}` },
      });
      const data = (await res.json()) as { sessions: Array<{ session_id: string }> };
      return data.sessions.some((s) => s.session_id === "omp-reconn-1") ? true : null;
    });
    expect(timeoutDelays[2]).toBe(40);

    const sendRes = await fetch(`http://127.0.0.1:${port}/send`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${hub2.token}`,
        "content-type": "application/json",
      },
      body: JSON.stringify({
        session_id: "omp-reconn-1",
        message: "Woke after hub restart",
      }),
    });
    expect(sendRes.status).toBe(200);
    expect(harness.sentMessages).toHaveLength(1);
    expect(harness.sentMessages[0].blocks).toEqual([
      { type: "text", text: "Woke after hub restart" },
    ]);
  });
});
