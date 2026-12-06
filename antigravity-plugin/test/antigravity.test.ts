import { afterAll, afterEach, beforeAll, describe, expect, test } from "bun:test";
import { spawn, type ChildProcess } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import net from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import { startHubServer, type HubServerHandle } from "../../hub/src/server";
import { createAntigravityHooks } from "../../hub/src/antigravity";

const tempDirs: string[] = [];
const activeHubs: HubServerHandle[] = [];
const activeProcs = new Map<ChildProcess, Promise<void>>();

let shimBuildDir = "";
let fakeAgentApiExe = "";

function makeTempHome(): string {
  const dir = mkdtempSync(path.join(tmpdir(), "live-push-ag-test-"));
  tempDirs.push(dir);
  return dir;
}

function waitForWsOpen(ws: WebSocket): Promise<void> {
  return new Promise((resolve, reject) => {
    if (ws.readyState === WebSocket.OPEN) {
      resolve();
      return;
    }
    const timer = setTimeout(() => reject(new Error("WS open timeout")), 2000);
    ws.addEventListener(
      "open",
      () => {
        clearTimeout(timer);
        resolve();
      },
      { once: true },
    );
    ws.addEventListener(
      "error",
      () => {
        clearTimeout(timer);
        reject(new Error("WS open error"));
      },
      { once: true },
    );
  });
}

async function getFreePort(): Promise<number> {
  const probe = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch: () => new Response("ok"),
  });
  const port = probe.port!;
  probe.stop(true);
  return port;
}

function trackProcess(child: ChildProcess) {
  const { promise, resolve } = Promise.withResolvers<void>();
  activeProcs.set(child, promise);
  child.once("close", () => {
    activeProcs.delete(child);
    resolve();
  });
}

async function stopProcess(child: ChildProcess) {
  const closed = activeProcs.get(child);
  if (!closed) return;
  if (child.exitCode === null && child.signalCode === null) child.kill();
  await closed;
}

const sidecarEntry = path.resolve(import.meta.dir, "../sidecars/bridge/main.mjs");

function startSidecar(homeDir: string, port: number, env: Record<string, string> = {}, nodeArgs: string[] = []) {
  const child = spawn("node", [...nodeArgs, sidecarEntry], {
    stdio: "ignore",
    windowsHide: true,
    env: {
      ...process.env,
      LIVE_PUSH_HOME: homeDir,
      LIVE_PUSH_PORT: String(port),
      LIVE_PUSH_BUN: path.join(homeDir, "unexpected-hub-launch"),
      LIVE_PUSH_HUB_ENTRY: path.join(homeDir, "unexpected-hub-entry"),
      LIVE_PUSH_RECONNECT_MIN_MS: "50",
      LIVE_PUSH_RECONNECT_MAX_MS: "150",
      ANTIGRAVITY_AGENTAPI_EXE: fakeAgentApiExe,
      FAKE_AGENTAPI_STATE: "",
      FAKE_AGENTAPI_LOG: "",
      ...env,
    },
  });
  trackProcess(child);
  return child;
}

async function observe<T>(read: () => T | Promise<T>, ready: (result: T) => boolean): Promise<T> {
  const deadline = Date.now() + 3000;
  while (Date.now() < deadline) {
    const result = await read();
    if (ready(result)) return result;
    await Bun.sleep(20);
  }
  throw new Error("Timed out waiting for Sidecar behavior");
}

beforeAll(async () => {
  shimBuildDir = mkdtempSync(path.join(tmpdir(), "live-push-fake-agentapi-"));
  const shimSourcePath = path.join(shimBuildDir, "fake-agentapi.ts");
  fakeAgentApiExe = path.join(
    shimBuildDir,
    process.platform === "win32" ? "fake-agentapi.exe" : "fake-agentapi",
  );

  const shimSource = `
import { appendFileSync, readFileSync } from "node:fs";

const args = Bun.argv.slice(2);
const statePath = process.env.FAKE_AGENTAPI_STATE || "";
const logPath = process.env.FAKE_AGENTAPI_LOG || "";

function loadState() {
  if (!statePath) return { conversations: {} };
  return JSON.parse(readFileSync(statePath, "utf8"));
}

function logEvent(entry: Record<string, unknown>) {
  if (logPath) {
    appendFileSync(logPath, JSON.stringify(entry) + "\\n", "utf8");
  }
}

if (args[0] !== "agentapi") {
  console.error("missing leading agentapi subcommand");
  process.exit(2);
}

const sub = args[1];
const rest = args.slice(2);

if (sub === "get-conversation-metadata") {
  const id = rest[0] || "";
  const state = loadState();
  const cfg = state.conversations?.[id];
  const startedAt = Date.now();
  if (cfg?.delayMs) await Bun.sleep(cfg.delayMs);
  logEvent({ cmd: sub, argv: args, id, startedAt, finishedAt: Date.now() });
  if (!cfg || cfg.missing) {
    console.log(JSON.stringify({ response: {}, error: "rpc error: code = NotFound desc = not_found: trajectory not found: " + id }));
    process.exit(1);
  }
  console.log(JSON.stringify({
    response: {
      conversationMetadata: {
        metadata: {
          parentConversationId: cfg.parentConversationId,
          nestingDepth: cfg.nestingDepth,
          workspaceUris: cfg.workspaceUris ?? [],
          workspaces: (cfg.workspaceUris ?? []).map((u: string) => ({ workspaceFolderAbsoluteUri: u })),
          projectId: cfg.projectId ?? "proj-test",
        },
      },
    },
  }));
  process.exit(0);
}

if (sub === "send-message") {
  let title = "";
  let offset = 0;
  // Match the installed Go parser: leading options only, or -- to begin operands.
  while (rest[offset]?.startsWith("-")) {
    const option = rest[offset++];
    if (option === "--") break;
    if (!option.startsWith("--title=")) {
      console.error("unsupported send-message option");
      process.exit(2);
    }
    title = option.slice("--title=".length);
  }
  const positional = rest.slice(offset);
  const recipientId = positional[0] || "";
  const content = positional[1] || "";
  const state = loadState();
  const cfg = state.conversations?.[recipientId];
  const startedAt = Date.now();
  if (cfg?.sendDelayMs) await Bun.sleep(cfg.sendDelayMs);
  const finishedAt = Date.now();
  logEvent({ cmd: sub, argv: args, title, recipientId, content, startedAt, finishedAt });
  if (!cfg || cfg.missing || cfg.sendMissing) {
    console.log(JSON.stringify({ response: {}, error: "rpc error: code = NotFound desc = not_found: trajectory not found: " + recipientId }));
    process.exit(1);
  }
  if (cfg.sendError) {
    console.error(cfg.sendError);
    process.exit(1);
  }
  console.log(JSON.stringify({ ok: true }));
  process.exit(0);
}

console.error("unknown subcommand: " + sub);
process.exit(2);
`;
  writeFileSync(shimSourcePath, shimSource, "utf8");
  const buildProc = Bun.spawnSync([process.execPath, "build", "--compile", shimSourcePath, "--outfile", fakeAgentApiExe], {
    stdout: "pipe",
    stderr: "pipe",
  });
  if (buildProc.exitCode !== 0) {
    throw new Error(`Failed to compile fake-agentapi shim: ${buildProc.stderr.toString()}`);
  }
});

afterAll(() => {
  if (shimBuildDir) {
    rmSync(shimBuildDir, { recursive: true, force: true });
  }
});

afterEach(async () => {
  await Promise.all(Array.from(activeProcs.keys(), stopProcess));
  while (activeHubs.length > 0) {
    const hub = activeHubs.pop()!;
    await hub.stop();
  }
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    rmSync(dir, { recursive: true, force: true });
  }
});

describe("Antigravity Hub & Plugin", () => {
  test("POST /internal/announce validates input, returns 202 immediately, hides pending, coalesces checks, admits top-level, and discards subagents/missing", async () => {
    const homeDir = makeTempHome();
    const hub = await startHubServer({ homeDir, port: 0 });
    activeHubs.push(hub);

    // 400 on malformed JSON or missing session_id
    const badJson = await fetch(`http://127.0.0.1:${hub.port}/internal/announce`, {
      method: "POST",
      headers: { Authorization: `Bearer ${hub.token}`, "content-type": "application/json" },
      body: "{oops",
    });
    expect(badJson.status).toBe(400);

    const missingId = await fetch(`http://127.0.0.1:${hub.port}/internal/announce`, {
      method: "POST",
      headers: { Authorization: `Bearer ${hub.token}`, "content-type": "application/json" },
      body: JSON.stringify({ session_id: "   " }),
    });
    expect(missingId.status).toBe(400);

    // Connect fake antigravity-worker WS
    const agWs = new WebSocket(`ws://127.0.0.1:${hub.port}/register`);
    await waitForWsOpen(agWs);
    agWs.send(JSON.stringify({ type: "auth", token: hub.token }));
    agWs.send(JSON.stringify({ type: "register", role: "antigravity-worker", pid: 9001 }));
    await Bun.sleep(25);

    const metadataRequests: Array<{ request_id: string; session_id: string }> = [];
    const deferredReplies = new Map<string, (reply: Record<string, unknown>) => void>();

    agWs.addEventListener("message", (ev) => {
      const msg = JSON.parse(String(ev.data)) as Record<string, unknown>;
      if (msg.type === "metadata") {
        const reqId = String(msg.request_id);
        const sessionId = String(msg.session_id);
        metadataRequests.push({ request_id: reqId, session_id: sessionId });
        deferredReplies.set(reqId, (reply) => {
          agWs.send(JSON.stringify({ type: "metadata_result", request_id: reqId, ...reply }));
        });
      }
    });

    // Coalesce concurrent announces for conv-top-1
    const [ann1, ann2] = await Promise.all([
      fetch(`http://127.0.0.1:${hub.port}/internal/announce`, {
        method: "POST",
        headers: { Authorization: `Bearer ${hub.token}`, "content-type": "application/json" },
        body: JSON.stringify({
          session_id: "conv-top-1",
          workspace_paths: ["file:///C:/Work/Alpha"],
          cwd: "C:\\Work\\Alpha",
        }),
      }),
      fetch(`http://127.0.0.1:${hub.port}/internal/announce`, {
        method: "POST",
        headers: { Authorization: `Bearer ${hub.token}`, "content-type": "application/json" },
        body: JSON.stringify({ session_id: "conv-top-1", cwd: "C:\\Work\\Alpha" }),
      }),
    ]);

    expect(ann1.status).toBe(202);
    expect(await ann1.json()).toEqual({ ok: true, status: "pending" });
    expect(ann2.status).toBe(202);
    expect(await ann2.json()).toEqual({ ok: true, status: "pending" });

    await Bun.sleep(25);
    // Only 1 metadata check should have been sent (coalesced!)
    expect(metadataRequests.filter((r) => r.session_id === "conv-top-1")).toHaveLength(1);

    // Pending session must be hidden from GET /sessions
    const whilePending = (await (
      await fetch(`http://127.0.0.1:${hub.port}/sessions`, {
        headers: { Authorization: `Bearer ${hub.token}` },
      })
    ).json()) as { sessions: unknown[] };
    expect(whilePending.sessions).toEqual([]);

    // Complete verification as top-level
    const reqTop = metadataRequests.find((r) => r.session_id === "conv-top-1")!;
    deferredReplies.get(reqTop.request_id)!({
      ok: true,
      is_top_level: true,
      workspace_paths: ["file:///c%3A/Work/Alpha"],
      project_id: "proj-1",
    });
    await Bun.sleep(25);

    const afterVerified = (await (
      await fetch(`http://127.0.0.1:${hub.port}/sessions?workspace=c:\\work\\alpha`, {
        headers: { Authorization: `Bearer ${hub.token}` },
      })
    ).json()) as { sessions: Array<Record<string, unknown>> };
    expect(afterVerified.sessions).toHaveLength(1);
    expect(afterVerified.sessions[0].harness).toBe("antigravity");
    expect(afterVerified.sessions[0].session_id).toBe("conv-top-1");
    expect(afterVerified.sessions[0].workspace_paths).toEqual(["c:/Work/Alpha"]);

    // Re-announce already-verified session returns status: "verified"
    const ann3 = await fetch(`http://127.0.0.1:${hub.port}/internal/announce`, {
      method: "POST",
      headers: { Authorization: `Bearer ${hub.token}`, "content-type": "application/json" },
      body: JSON.stringify({ session_id: "conv-top-1" }),
    });
    expect(ann3.status).toBe(202);
    expect(await ann3.json()).toEqual({ ok: true, status: "verified" });
    await Bun.sleep(20);
    const reqTopRefresh = metadataRequests.filter((r) => r.session_id === "conv-top-1")[1];
    expect(reqTopRefresh).toBeDefined();
    deferredReplies.get(reqTopRefresh.request_id)!({
      ok: true,
      is_top_level: true,
      workspace_paths: ["file:///c:/Work/Alpha"],
    });
    await Bun.sleep(20);

    // Announce subagent -> discarded
    const annSub = await fetch(`http://127.0.0.1:${hub.port}/internal/announce`, {
      method: "POST",
      headers: { Authorization: `Bearer ${hub.token}`, "content-type": "application/json" },
      body: JSON.stringify({ session_id: "conv-sub-1" }),
    });
    expect(annSub.status).toBe(202);
    await Bun.sleep(20);
    const reqSub = metadataRequests.find((r) => r.session_id === "conv-sub-1")!;
    deferredReplies.get(reqSub.request_id)!({
      ok: true,
      is_top_level: false,
      workspace_paths: ["c:/Work/Alpha"],
    });
    await Bun.sleep(20);

    // Announce missing conversation -> discarded
    const annMissing = await fetch(`http://127.0.0.1:${hub.port}/internal/announce`, {
      method: "POST",
      headers: { Authorization: `Bearer ${hub.token}`, "content-type": "application/json" },
      body: JSON.stringify({ session_id: "conv-missing-1" }),
    });
    expect(annMissing.status).toBe(202);
    await Bun.sleep(20);
    const reqMissing = metadataRequests.find((r) => r.session_id === "conv-missing-1")!;
    deferredReplies.get(reqMissing.request_id)!({
      ok: false,
      is_top_level: false,
      error: "not_found: trajectory not found",
    });
    await Bun.sleep(20);

    const finalList = (await (
      await fetch(`http://127.0.0.1:${hub.port}/sessions`, {
        headers: { Authorization: `Bearer ${hub.token}` },
      })
    ).json()) as { sessions: Array<{ session_id: string }> };
    expect(finalList.sessions.map((s) => s.session_id)).toEqual(["conv-top-1"]);

    agWs.close();
  });

  test("POST /send awaits pending verify, performs On-Demand Verification cold-start, enforces 404 vs 409 offline semantics, and verifies queued pending announces on worker connect", async () => {
    const homeDir = makeTempHome();
    const hub = await startHubServer({ homeDir, port: 0 });
    activeHubs.push(hub);

    const postSend = (body: Record<string, unknown>) =>
      fetch(`http://127.0.0.1:${hub.port}/send`, {
        method: "POST",
        headers: { Authorization: `Bearer ${hub.token}`, "content-type": "application/json" },
        body: JSON.stringify(body),
      });

    // Offline worker: omitted harness -> 404; explicit antigravity -> 409
    expect((await postSend({ session_id: "cold-1", message: "hi" })).status).toBe(404);
    expect((await postSend({ session_id: "cold-1", harness: "antigravity", message: "hi" })).status).toBe(409);

    // Announce while worker is offline -> stays pending, hidden from /sessions
    const annOffline = await fetch(`http://127.0.0.1:${hub.port}/internal/announce`, {
      method: "POST",
      headers: { Authorization: `Bearer ${hub.token}`, "content-type": "application/json" },
      body: JSON.stringify({ session_id: "queued-while-offline", cwd: "C:\\Work\\Queued" }),
    });
    expect(annOffline.status).toBe(202);
    expect((await postSend({ session_id: "queued-while-offline", message: "hi" })).status).toBe(404);

    // Connect antigravity-worker
    const agWs = new WebSocket(`ws://127.0.0.1:${hub.port}/register`);
    await waitForWsOpen(agWs);
    agWs.send(JSON.stringify({ type: "auth", token: hub.token }));

    const sendFrames: Array<Record<string, unknown>> = [];
    const deferredMeta = new Map<string, (reply: Record<string, unknown>) => void>();

    agWs.addEventListener("message", (ev) => {
      const msg = JSON.parse(String(ev.data)) as Record<string, unknown>;
      if (msg.type === "metadata") {
        const sid = String(msg.session_id);
        const reqId = String(msg.request_id);
        if (sid === "queued-while-offline" || sid === "cold-top-1") {
          agWs.send(
            JSON.stringify({
              type: "metadata_result",
              request_id: reqId,
              ok: true,
              is_top_level: true,
              workspace_paths: ["file:///c:/Work/Queued"],
            }),
          );
        } else if (sid === "cold-sub-1") {
          agWs.send(
            JSON.stringify({
              type: "metadata_result",
              request_id: reqId,
              ok: true,
              is_top_level: false,
            }),
          );
        } else {
          deferredMeta.set(reqId, (reply) => {
            agWs.send(JSON.stringify({ type: "metadata_result", request_id: reqId, ...reply }));
          });
        }
      } else if (msg.type === "send") {
        sendFrames.push(msg);
        agWs.send(
          JSON.stringify({
            type: "ack",
            request_id: msg.request_id,
            ok: true,
            delivery: "agentapi",
          }),
        );
      }
    });

    agWs.send(JSON.stringify({ type: "register", role: "antigravity-worker", pid: 9002 }));
    await Bun.sleep(40);

    // Queued offline announce should now be verified and visible!
    const sessionsAfterConnect = (await (
      await fetch(`http://127.0.0.1:${hub.port}/sessions`, {
        headers: { Authorization: `Bearer ${hub.token}` },
      })
    ).json()) as { sessions: Array<{ session_id: string }> };
    expect(sessionsAfterConnect.sessions.map((s) => s.session_id)).toEqual(["queued-while-offline"]);

    // On-Demand Verification cold-start (harness omitted)
    const coldOk = await postSend({ session_id: "cold-top-1", message: "wake cold", title: "Ping" });
    expect(coldOk.status).toBe(200);
    const coldBody = (await coldOk.json()) as Record<string, unknown>;
    expect(coldBody.harness).toBe("antigravity");
    expect(coldBody.delivery).toBe("agentapi");
    expect(sendFrames.some((f) => f.session_id === "cold-top-1" && f.title === "Ping")).toBe(true);

    // Cold-start subagent rejected -> 404
    const coldSub = await postSend({ session_id: "cold-sub-1", message: "wake sub" });
    expect(coldSub.status).toBe(404);

    // Pending race: announce slow-top-1, immediately POST /send while pending
    await fetch(`http://127.0.0.1:${hub.port}/internal/announce`, {
      method: "POST",
      headers: { Authorization: `Bearer ${hub.token}`, "content-type": "application/json" },
      body: JSON.stringify({ session_id: "slow-top-1" }),
    });
    await Bun.sleep(15);
    expect(deferredMeta.size).toBe(1);

    const pendingSendPromise = postSend({
      session_id: "slow-top-1",
      message: "race wake",
      timeout_ms: 1000,
    });
    await Bun.sleep(20);
    const slowReqId = [...deferredMeta.keys()][0]!;
    deferredMeta.get(slowReqId)!({
      ok: true,
      is_top_level: true,
      workspace_paths: ["c:/Work/Slow"],
    });
    deferredMeta.clear();
    const pendingSendRes = await pendingSendPromise;
    expect(pendingSendRes.status).toBe(200);

    // Pending race timeout -> 504
    await fetch(`http://127.0.0.1:${hub.port}/internal/announce`, {
      method: "POST",
      headers: { Authorization: `Bearer ${hub.token}`, "content-type": "application/json" },
      body: JSON.stringify({ session_id: "hang-verify-1" }),
    });
    await Bun.sleep(15);
    const hangRes = await postSend({
      session_id: "hang-verify-1",
      message: "timeout wake",
      timeout_ms: 50,
    });
    expect(hangRes.status).toBe(504);

    // Disconnect worker: cached antigravity sessions must now return 409 even when harness is omitted!
    agWs.close();
    await Bun.sleep(30);
    const cachedWhileOffline = await postSend({ session_id: "cold-top-1", message: "offline check" });
    expect(cachedWhileOffline.status).toBe(409);
  });

  test("enforces 24h TTL expiration, LRU eviction cap, and immediate eviction on missing conversation failure", async () => {
    const homeDir = makeTempHome();
    let fakeNow = 1_000_000;
    const hub = await startHubServer({
      homeDir,
      port: 0,
      hooks: createAntigravityHooks({
        ttlMs: 1000,
        maxSessions: 2,
        now: () => fakeNow,
      }),
    });
    activeHubs.push(hub);

    const agWs = new WebSocket(`ws://127.0.0.1:${hub.port}/register`);
    await waitForWsOpen(agWs);
    agWs.send(JSON.stringify({ type: "auth", token: hub.token }));
    agWs.send(JSON.stringify({ type: "register", role: "antigravity-worker", pid: 9003 }));
    await Bun.sleep(20);

    let failNextSendAsMissing = false;
    agWs.addEventListener("message", (ev) => {
      const msg = JSON.parse(String(ev.data)) as Record<string, unknown>;
      if (msg.type === "metadata") {
        agWs.send(
          JSON.stringify({
            type: "metadata_result",
            request_id: msg.request_id,
            ok: true,
            is_top_level: true,
            workspace_paths: ["c:/Work/Cache"],
          }),
        );
      } else if (msg.type === "send") {
        if (failNextSendAsMissing) {
          failNextSendAsMissing = false;
          agWs.send(
            JSON.stringify({
              type: "ack",
              request_id: msg.request_id,
              ok: false,
              delivery: "agentapi",
              error: "not_found: trajectory not found",
            }),
          );
        } else {
          agWs.send(
            JSON.stringify({
              type: "ack",
              request_id: msg.request_id,
              ok: true,
              delivery: "agentapi",
            }),
          );
        }
      }
    });

    const announce = async (id: string) => {
      await fetch(`http://127.0.0.1:${hub.port}/internal/announce`, {
        method: "POST",
        headers: { Authorization: `Bearer ${hub.token}`, "content-type": "application/json" },
        body: JSON.stringify({ session_id: id }),
      });
      await Bun.sleep(20);
    };

    const listIds = async () => {
      const body = (await (
        await fetch(`http://127.0.0.1:${hub.port}/sessions`, {
          headers: { Authorization: `Bearer ${hub.token}` },
        })
      ).json()) as { sessions: Array<{ session_id: string }> };
      return body.sessions.map((s) => s.session_id);
    };

    await announce("s1");
    fakeNow += 10;
    await announce("s2");
    expect(await listIds()).toEqual(["s1", "s2"]);

    // Touch s1 via POST /send so s2 becomes least-recently-active
    fakeNow += 10;
    const touchRes = await fetch(`http://127.0.0.1:${hub.port}/send`, {
      method: "POST",
      headers: { Authorization: `Bearer ${hub.token}`, "content-type": "application/json" },
      body: JSON.stringify({ session_id: "s1", message: "bump lru" }),
    });
    expect(touchRes.status).toBe(200);

    // Adding s3 exceeds maxSessions=2, evicting s2
    fakeNow += 10;
    await announce("s3");
    expect(await listIds()).toEqual(["s1", "s3"]);

    // Stale eviction on failed send-message reporting missing conversation
    failNextSendAsMissing = true;
    const staleRes = await fetch(`http://127.0.0.1:${hub.port}/send`, {
      method: "POST",
      headers: { Authorization: `Bearer ${hub.token}`, "content-type": "application/json" },
      body: JSON.stringify({ session_id: "s1", message: "gone" }),
    });
    expect(staleRes.status).toBe(502);
    expect(await listIds()).toEqual(["s3"]);

    // TTL expiration after ttlMs (1000ms)
    fakeNow += 1001;
    expect(await listIds()).toEqual([]);

    agWs.close();
  });

  test("a preempted Sidecar stays dormant and leaves the replacement worker registered", async () => {
    const homeDir = makeTempHome();
    const hub = await startHubServer({ homeDir, port: 0 });
    activeHubs.push(hub);
    const postSend = () => fetch(`http://127.0.0.1:${hub.port}/send`, {
      method: "POST",
      headers: { Authorization: `Bearer ${hub.token}`, "content-type": "application/json" },
      body: JSON.stringify({ session_id: "missing-test-conversation", harness: "antigravity", message: "test" }),
    });

    const child = startSidecar(homeDir, hub.port);
    await observe(async () => (await postSend()).status, (status) => status === 404);

    const replacement = new WebSocket(`ws://127.0.0.1:${hub.port}/register`);
    let preempted = false;
    let metadataRequests = 0;
    replacement.addEventListener("close", (event) => { preempted = event.code === 4000; });
    replacement.addEventListener("message", (event) => {
      const request = JSON.parse(String(event.data));
      if (request.type !== "metadata") return;
      metadataRequests++;
      replacement.send(JSON.stringify({
        type: "metadata_result", request_id: request.request_id, ok: false, is_top_level: false,
        error: "not_found",
      }));
    });
    await waitForWsOpen(replacement);
    replacement.send(JSON.stringify({ type: "auth", token: hub.token }));
    replacement.send(JSON.stringify({ type: "register", role: "antigravity-worker" }));
    await observe(async () => {
      await postSend();
      return metadataRequests;
    }, (count) => count > 0);

    // The reconnect timer lives in a separate Node process, so observe it against the platform clock.
    await Bun.sleep(400);
    expect(preempted).toBe(false);
    expect(child.exitCode).toBeNull(); // An exit would cause the supervisor to restart it.
    expect((await postSend()).status).toBe(404);
    expect(metadataRequests).toBe(2);
  });

  test("Sidecar backs off consecutive authorization failures and recovers after token repair", async () => {
    const homeDir = makeTempHome();
    const hub = await startHubServer({ homeDir, port: 0 });
    activeHubs.push(hub);
    const tokenPath = path.join(homeDir, "token");
    writeFileSync(tokenPath, `${"0".repeat(64)}\n`);
    startSidecar(homeDir, hub.port, {
      LIVE_PUSH_RECONNECT_MIN_MS: "120",
      LIVE_PUSH_RECONNECT_MAX_MS: "480",
    });

    const hubEvents = () => readFileSync(path.join(homeDir, "hub.log"), "utf8")
      .trim().split("\n").map((line) => JSON.parse(line) as { ts: string; event: string });
    const failures = await observe(
      () => hubEvents().filter((entry) => entry.event === "ws_auth_failed").map((entry) => Date.parse(entry.ts)),
      (times) => times.length >= 4,
    );
    expect(failures[2]! - failures[1]!).toBeGreaterThanOrEqual(210);
    expect(failures[3]! - failures[2]!).toBeGreaterThanOrEqual(440);
    writeFileSync(tokenPath, `${hub.token}\n`);
    await observe(hubEvents, (events) => events.some((entry) => entry.event === "antigravity_worker_connected"));
  });

  test("Sidecar rejects explicit client port zero without probing the default Hub", async () => {
    const homeDir = makeTempHome();
    // Prevent any contact with a user Hub even when exercising the broken default-port fallback.
    const networkGuard = encodeURIComponent("globalThis.fetch = () => process.exit(97);");
    const child = startSidecar(homeDir, 0, {}, [`--import=data:text/javascript,${networkGuard}`]);
    const exitCode = await observe(() => child.exitCode, (code) => code !== null);
    expect(exitCode).toBe(1);
  });

  test("Sidecar refuses metadata that does not verify both top-level guard fields", async () => {
    const homeDir = makeTempHome();
    const hub = await startHubServer({ homeDir, port: 0 });
    activeHubs.push(hub);
    const statePath = path.join(homeDir, "agentapi-state.json");
    writeFileSync(statePath, JSON.stringify({ conversations: {
      verified: { parentConversationId: "", nestingDepth: 0 },
      "missing-parent": { nestingDepth: 0 },
      "invalid-depth": { parentConversationId: "", nestingDepth: "0" },
    } }));
    startSidecar(homeDir, hub.port, { FAKE_AGENTAPI_STATE: statePath });
    const send = (session_id: string) => fetch(`http://127.0.0.1:${hub.port}/send`, {
      method: "POST",
      headers: { Authorization: `Bearer ${hub.token}`, "content-type": "application/json" },
      body: JSON.stringify({ session_id, harness: "antigravity", message: "test" }),
    });
    await observe(async () => (await send("verified")).status, (status) => status === 200);
    expect((await send("missing-parent")).status).toBe(404);
    expect((await send("invalid-depth")).status).toBe(404);
  });

  test("Sidecar boots Hub via ensureHub, authenticates WS, filters subagents, serializes FIFO send-message with images, evicts stale sessions, and reconnects", async () => {
    const homeDir = makeTempHome();
    const assetDir = makeTempHome();
    const imgPath = path.join(assetDir, "screen.png");
    writeFileSync(imgPath, Buffer.from([0x89, 0x50, 0x4e, 0x47]));

    const statePath = path.join(assetDir, "agentapi-state.json");
    const logPath = path.join(assetDir, "agentapi-log.jsonl");
    const writeState = (conversations: Record<string, unknown>) => {
      writeFileSync(statePath, JSON.stringify({ conversations }), "utf8");
    };
    writeState({
      "ag-top-1": {
        parentConversationId: "",
        nestingDepth: 0,
        workspaceUris: ["file:///c%3A/Work/SidecarProj"],
        sendDelayMs: 60,
      },
      "--ag-cold-1": {
        parentConversationId: "",
        nestingDepth: 0,
        workspaceUris: ["file:///c:/Work/ColdProj"],
      },
      "ag-sub-1": {
        parentConversationId: "ag-top-1",
        nestingDepth: 1,
        workspaceUris: ["file:///c:/Work/SidecarProj"],
      },
    });

    const port = await getFreePort();
    const hubEntry = path.resolve(import.meta.dir, "../../hub/src/server.ts");
    const sidecarProc = startSidecar(homeDir, port, {
      LIVE_PUSH_BUN: process.execPath,
      LIVE_PUSH_HUB_ENTRY: hubEntry,
      FAKE_AGENTAPI_STATE: statePath,
      FAKE_AGENTAPI_LOG: logPath,
    });

    const baseUrl = `http://127.0.0.1:${port}`;
    const tokenPath = path.join(homeDir, "token");
    const hubStatePath = path.join(homeDir, "hub.json");

    try {
      // Wait for the Sidecar to auto-start the Hub and register as antigravity-worker.
      const token = await observe(async () => {
        if (!existsSync(tokenPath)) return "";
        const candidate = readFileSync(tokenPath, "utf8").trim();
        const probe = await fetch(`${baseUrl}/send`, {
          method: "POST",
          headers: { Authorization: `Bearer ${candidate}`, "content-type": "application/json" },
          body: JSON.stringify({ session_id: "probe-absent", harness: "antigravity", message: "ping" }),
          signal: AbortSignal.timeout(500),
        }).catch(() => null);
        return probe?.status === 404 ? candidate : "";
      }, Boolean);

      // Announce top-level + subagent
      await fetch(`http://127.0.0.1:${port}/internal/announce`, {
        method: "POST",
        headers: { Authorization: `Bearer ${token}`, "content-type": "application/json" },
        body: JSON.stringify({ session_id: "ag-top-1", cwd: "C:\\Work\\SidecarProj" }),
      });
      await fetch(`http://127.0.0.1:${port}/internal/announce`, {
        method: "POST",
        headers: { Authorization: `Bearer ${token}`, "content-type": "application/json" },
        body: JSON.stringify({ session_id: "ag-sub-1", cwd: "C:\\Work\\SidecarProj" }),
      });
      await Bun.sleep(250);

      const sessionsBody = (await (
        await fetch(`http://127.0.0.1:${port}/sessions`, {
          headers: { Authorization: `Bearer ${token}` },
        })
      ).json()) as { sessions: Array<{ session_id: string }> };
      expect(sessionsBody.sessions.map((s) => s.session_id)).toEqual(["ag-top-1"]);

      // Concurrent sends for ag-top-1 must serialize in FIFO order + include images[] read_file prompt
      const [sendA, sendB] = await Promise.all([
        fetch(`http://127.0.0.1:${port}/send`, {
          method: "POST",
          headers: { Authorization: `Bearer ${token}`, "content-type": "application/json" },
          body: JSON.stringify({
            session_id: "ag-top-1",
            title: "First Wake",
            message: "--title=literal",
            images: [imgPath],
          }),
        }),
        fetch(`http://127.0.0.1:${port}/send`, {
          method: "POST",
          headers: { Authorization: `Bearer ${token}`, "content-type": "application/json" },
          body: JSON.stringify({
            session_id: "ag-top-1",
            message: "msg-2",
          }),
        }),
      ]);
      expect(sendA.status).toBe(200);
      expect(sendB.status).toBe(200);

      // Cold-start On-Demand Verification, with an operand that needs the option separator.
      const coldSend = await fetch(`http://127.0.0.1:${port}/send`, {
        method: "POST",
        headers: { Authorization: `Bearer ${token}`, "content-type": "application/json" },
        body: JSON.stringify({ session_id: "--ag-cold-1", message: "cold-msg" }),
      });
      expect(coldSend.status).toBe(200);

      const logEntries = readFileSync(logPath, "utf8")
        .trim()
        .split("\n")
        .map((line) => JSON.parse(line) as Record<string, unknown>);
      const topSends = logEntries.filter(
        (e) => e.cmd === "send-message" && e.recipientId === "ag-top-1",
      );
      expect(topSends).toHaveLength(2);
      expect(topSends[0].title).toBe("First Wake");
      expect(topSends[0].content).toBe(`--title=literal\n\nAttached image files (inspect via read_file):\n- ${imgPath}`);
      expect(topSends[0].argv).toEqual([
        "agentapi", "send-message", "--title=First Wake", "--", "ag-top-1", topSends[0].content,
      ]);
      expect(String(topSends[1].content)).toContain("msg-2");
      // FIFO guarantee: second call starts at or after first finished
      expect(Number(topSends[1].startedAt)).toBeGreaterThanOrEqual(Number(topSends[0].finishedAt));

      // Verify leading 'agentapi' arg was always passed
      for (const entry of logEntries) {
        expect((entry.argv as string[])[0]).toBe("agentapi");
      }

      // Stale eviction: the fake agentapi reports the previously verified conversation missing.
      writeState({
        "ag-top-1": { parentConversationId: "", nestingDepth: 0, workspaceUris: ["file:///c:/Work/SidecarProj"] },
        "--ag-cold-1": { parentConversationId: "", nestingDepth: 0, sendMissing: true },
      });
      const staleRes = await fetch(`http://127.0.0.1:${port}/send`, {
        method: "POST",
        headers: { Authorization: `Bearer ${token}`, "content-type": "application/json" },
        body: JSON.stringify({ session_id: "--ag-cold-1", message: "after close" }),
      });
      expect(staleRes.status).toBe(502);

      const afterEvict = (await (
        await fetch(`http://127.0.0.1:${port}/sessions`, {
          headers: { Authorization: `Bearer ${token}` },
        })
      ).json()) as { sessions: Array<{ session_id: string }> };
      expect(afterEvict.sessions.map((s) => s.session_id)).toEqual(["ag-top-1"]);

      // Hub restart -> Sidecar restarts/reconnects automatically
      await fetch(`http://127.0.0.1:${port}/internal/shutdown`, {
        method: "POST",
        headers: { Authorization: `Bearer ${token}` },
      });
      await Bun.sleep(400);

      // Re-wait for Sidecar's ensureHub + reconnect
      let reconnected = false;
      const reconDeadline = Date.now() + 5000;
      while (Date.now() < reconDeadline) {
        try {
          const res = await fetch(`http://127.0.0.1:${port}/send`, {
            method: "POST",
            headers: { Authorization: `Bearer ${token}`, "content-type": "application/json" },
            body: JSON.stringify({ session_id: "ag-top-1", message: "after hub restart" }),
          });
          if (res.status === 200) {
            reconnected = true;
            break;
          }
        } catch {
          // restarting
        }
        await Bun.sleep(80);
      }
      expect(reconnected).toBe(true);
    } finally {
      // Stop the reconnecting parent before shutting down its detached Hub.
      await stopProcess(sidecarProc);
      if (existsSync(hubStatePath) && existsSync(tokenPath)) {
        const token = readFileSync(tokenPath, "utf8").trim();
        await fetch(`${baseUrl}/internal/shutdown`, {
          method: "POST",
          headers: { Authorization: `Bearer ${token}` },
          signal: AbortSignal.timeout(500),
        }).catch(() => null);
        await observe(() => existsSync(hubStatePath), (exists) => !exists);
      }
    }
  }, 15_000);

  test("hooks/announce.mjs posts SessionStart, throttles PreInvocation per (conversationId, hub_pid) for 60s, re-announces when hub_pid changes, and always exits 0 with {}", async () => {
    const homeDir = makeTempHome();
    const hookEntry = path.resolve(import.meta.dir, "../hooks/announce.mjs");

    const runHook = (stdinText: string, extraEnv: Record<string, string> = {}) =>
      new Promise<{ code: number | null; stdout: string; durationMs: number }>((resolve, reject) => {
        const start = Date.now();
        const child = spawn("node", [hookEntry], {
          stdio: ["pipe", "pipe", "pipe"],
          windowsHide: true,
          env: {
            ...process.env,
            LIVE_PUSH_HOME: homeDir,
            ...extraEnv,
          },
        });
        trackProcess(child);
        let stdout = "";
        child.stdout.on("data", (chunk) => {
          stdout += String(chunk);
        });
        child.on("error", reject);
        child.on("close", (code) => {
          resolve({ code, stdout: stdout.trim(), durationMs: Date.now() - start });
        });
        child.stdin.write(stdinText);
        child.stdin.end();
      });

    // 1. Offline / missing token / malformed stdin -> always exits 0 with {}
    const rMissingToken = await runHook(
      JSON.stringify({ conversationId: "c-off", hookEventName: "SessionStart" }),
      { LIVE_PUSH_PORT: String(await getFreePort()) },
    );
    expect(rMissingToken.code).toBe(0);
    expect(rMissingToken.stdout).toBe("{}");

    const rBadStdin = await runHook("{not-json", { LIVE_PUSH_PORT: String(await getFreePort()) });
    expect(rBadStdin.code).toBe(0);
    expect(rBadStdin.stdout).toBe("{}");

    // 2. Real Hub #1 (in-process) + worker counting metadata requests
    const hub1 = await startHubServer({ homeDir, port: 0 });
    activeHubs.push(hub1);

    const agWs1 = new WebSocket(`ws://127.0.0.1:${hub1.port}/register`);
    await waitForWsOpen(agWs1);
    agWs1.send(JSON.stringify({ type: "auth", token: hub1.token }));
    agWs1.send(JSON.stringify({ type: "register", role: "antigravity-worker", pid: 7001 }));
    await Bun.sleep(20);

    let metaCallsHub1 = 0;
    agWs1.addEventListener("message", (ev) => {
      const msg = JSON.parse(String(ev.data)) as Record<string, unknown>;
      if (msg.type === "metadata") {
        metaCallsHub1++;
        agWs1.send(
          JSON.stringify({
            type: "metadata_result",
            request_id: msg.request_id,
            ok: true,
            is_top_level: true,
            workspace_paths: ["file:///c:/Work/HookProj"],
          }),
        );
      }
    });

    // SessionStart always announces
    const rStart1 = await runHook(
      JSON.stringify({
        conversationId: "hook-conv-1",
        workspacePaths: ["C:\\Work\\HookProj"],
        cwd: "C:\\Work\\HookProj",
        hookEventName: "SessionStart",
      }),
      { LIVE_PUSH_PORT: String(hub1.port) },
    );
    expect(rStart1.code).toBe(0);
    expect(rStart1.stdout).toBe("{}");
    await Bun.sleep(40);
    expect(metaCallsHub1).toBe(1);

    // PreInvocation within 60s for same (conversationId, hub_pid) is throttled!
    const rPreThrottled = await runHook(
      JSON.stringify({
        conversationId: "hook-conv-1",
        workspacePaths: ["C:\\Work\\HookProj"],
        cwd: "C:\\Work\\HookProj",
        hookEventName: "PreInvocation",
      }),
      { LIVE_PUSH_PORT: String(hub1.port) },
    );
    expect(rPreThrottled.code).toBe(0);
    expect(rPreThrottled.stdout).toBe("{}");
    await Bun.sleep(40);
    expect(metaCallsHub1).toBe(1);

    // SessionStart again bypasses PreInvocation throttle
    const rStart2 = await runHook(
      JSON.stringify({
        conversationId: "hook-conv-1",
        workspacePaths: ["C:\\Work\\HookProj"],
        cwd: "C:\\Work\\HookProj",
        hookEventName: "SessionStart",
      }),
      { LIVE_PUSH_PORT: String(hub1.port) },
    );
    expect(rStart2.code).toBe(0);
    expect(rStart2.stdout).toBe("{}");
    await Bun.sleep(40);
    expect(metaCallsHub1).toBe(2);

    const invalidPort = await runHook(
      JSON.stringify({ conversationId: "c-invalid-port", hookEventName: "SessionStart" }),
      { LIVE_PUSH_PORT: "0" },
    );
    expect(invalidPort.code).toBe(0);
    expect(invalidPort.stdout).toBe("{}");
    expect(metaCallsHub1).toBe(2);

    agWs1.close();
    await hub1.stop();
    activeHubs.pop();

    // 3. Real Hub #2 in a separate child process (different hub_pid!) -> PreInvocation re-announces!
    const port2 = await getFreePort();
    const hubEntry = path.resolve(import.meta.dir, "../../hub/src/server.ts");
    const hub2Proc = spawn(process.execPath, [hubEntry], {
      stdio: "ignore",
      windowsHide: true,
      env: {
        ...process.env,
        LIVE_PUSH_HOME: homeDir,
        LIVE_PUSH_PORT: String(port2),
      },
    });
    trackProcess(hub2Proc);

    let hub2Ready = false;
    const waitDeadline = Date.now() + 3000;
    while (Date.now() < waitDeadline) {
      try {
        const res = await fetch(`http://127.0.0.1:${port2}/healthz`);
        if (res.ok) {
          hub2Ready = true;
          break;
        }
      } catch {
        // booting
      }
      await Bun.sleep(40);
    }
    expect(hub2Ready).toBe(true);

    const token2 = readFileSync(path.join(homeDir, "token"), "utf8").trim();
    const agWs2 = new WebSocket(`ws://127.0.0.1:${port2}/register`);
    await waitForWsOpen(agWs2);
    agWs2.send(JSON.stringify({ type: "auth", token: token2 }));
    agWs2.send(JSON.stringify({ type: "register", role: "antigravity-worker", pid: 7002 }));
    await Bun.sleep(20);

    let metaCallsHub2 = 0;
    agWs2.addEventListener("message", (ev) => {
      const msg = JSON.parse(String(ev.data)) as Record<string, unknown>;
      if (msg.type === "metadata") {
        metaCallsHub2++;
        agWs2.send(
          JSON.stringify({
            type: "metadata_result",
            request_id: msg.request_id,
            ok: true,
            is_top_level: true,
            workspace_paths: ["file:///c:/Work/HookProj"],
          }),
        );
      }
    });

    const rPreNewPid = await runHook(
      JSON.stringify({
        conversationId: "hook-conv-1",
        workspacePaths: ["C:\\Work\\HookProj"],
        cwd: "C:\\Work\\HookProj",
        hookEventName: "PreInvocation",
      }),
      { LIVE_PUSH_PORT: String(port2) },
    );
    expect(rPreNewPid.code).toBe(0);
    expect(rPreNewPid.stdout).toBe("{}");
    await Bun.sleep(40);
    expect(metaCallsHub2).toBe(1);

    agWs2.close();
    await fetch(`http://127.0.0.1:${port2}/internal/shutdown`, {
      method: "POST",
      headers: { Authorization: `Bearer ${token2}` },
    }).catch(() => {});

    // 4. Slow/hanging server bounded by <100ms HTTP timeout still exits 0 with {} promptly
    const hangServer = net.createServer(() => {
      // accept socket and never respond
    });
    await new Promise<void>((resolve) => hangServer.listen(0, "127.0.0.1", () => resolve()));
    const hangPort = (hangServer.address() as net.AddressInfo).port;
    try {
      const rHang = await runHook(
        JSON.stringify({ conversationId: "c-hang", hookEventName: "SessionStart" }),
        { LIVE_PUSH_PORT: String(hangPort) },
      );
      expect(rHang.code).toBe(0);
      expect(rHang.stdout).toBe("{}");
      expect(rHang.durationMs).toBeLessThan(1500);
    } finally {
      hangServer.close();
    }
  }, 15_000);
});
