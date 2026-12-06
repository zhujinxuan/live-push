import { afterEach, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { createAntigravityHooks, type AntigravityHooksOptions } from "../src/antigravity";
import { startHubServer, type HubServerHandle } from "../src/server";

import type { SessionSummary } from "../src/types";

interface Fixture {
  hub: HubServerHandle;
  announce(sessionId: string, fields?: Record<string, unknown>): Promise<Response>;
  wake(sessionId: string, message?: string): Promise<Response>;
  list(workspace?: string): Promise<SessionSummary[]>;
}

interface Worker {
  ws: WebSocket;
  request(type: "metadata" | "send", sessionId: string): Promise<string>;
  metadata(requestId: string, fields?: Record<string, unknown>): void;
  ack(requestId: string, fields?: Record<string, unknown>): void;
}
const homes: string[] = [];
const hubs: HubServerHandle[] = [];

afterEach(async () => {
  for (const hub of hubs.splice(0)) await hub.stop();
  for (const home of homes.splice(0)) rmSync(home, { recursive: true, force: true });
});

async function start(options: AntigravityHooksOptions = {}): Promise<Fixture> {
  const homeDir = mkdtempSync(path.join(tmpdir(), "live-push-antigravity-routing-"));
  homes.push(homeDir);
  const hub = await startHubServer({ homeDir, port: 0, hooks: createAntigravityHooks(options) });
  hubs.push(hub);

  const request = (pathname: string, body?: Record<string, unknown>) => {
    const response = fetch(`http://127.0.0.1:${hub.port}${pathname}`, {
      method: body ? "POST" : "GET",
      headers: { Authorization: `Bearer ${hub.token}`, "Content-Type": "application/json" },
      body: body ? JSON.stringify(body) : undefined,
      signal: AbortSignal.timeout(3000),
    });
    // A test may fail on the WS side before it awaits the parallel HTTP response.
    void response.catch(() => {});
    return response;
  };
  return {
    hub,
    announce: (session_id: string, fields = {}) => request("/internal/announce", { session_id, ...fields }),
    wake: (session_id: string, message = "test wake") => request("/send", { session_id, message }),
    async list(workspace?: string) {
      const query = new URLSearchParams({ harness: "antigravity" });
      if (workspace) query.set("workspace", workspace);
      const res = await request(`/sessions?${query}`);
      expect(res.status).toBe(200);
      const body = await res.json() as { sessions: SessionSummary[] };
      return body.sessions;
    },
  };
}

type WorkerRequest = {
  type: "metadata" | "send";
  request_id: string;
  session_id: string;
};

async function withinDeadline<T>(pending: Promise<T>, operation: string): Promise<T> {
  const { promise, reject } = Promise.withResolvers<never>();
  const timer = setTimeout(() => reject(new Error(`Timed out waiting for ${operation}`)), 1500);
  try {
    return await Promise.race([pending, promise]);
  } finally {
    clearTimeout(timer);
  }
}

async function connectWorker(hub: HubServerHandle): Promise<Worker> {
  const ws = new WebSocket(`ws://127.0.0.1:${hub.port}/register`);
  const requests = new ReadableStream<WorkerRequest>({
    start(controller) {
      ws.addEventListener("message", (event) => controller.enqueue(JSON.parse(String(event.data))));
      ws.addEventListener("close", () => controller.close(), { once: true });
    },
  }).getReader();
  const send = (frame: Record<string, unknown>) => ws.send(JSON.stringify(frame));
  const opened = Promise.withResolvers<void>();
  ws.addEventListener("open", () => opened.resolve(), { once: true });
  ws.addEventListener("error", () => opened.reject(new Error("Antigravity Worker WebSocket failed to open")), {
    once: true,
  });
  await withinDeadline(opened.promise, "the Antigravity Worker WebSocket to open");
  send({ type: "auth", token: hub.token });
  send({ type: "register", role: "antigravity-worker" });
  return {
    ws,
    async request(type: WorkerRequest["type"], session_id: string) {
      const request = await withinDeadline(requests.read(), `${type} for ${session_id}`);
      expect(request.value).toMatchObject({ type, session_id });
      return request.value!.request_id;
    },
    metadata(request_id: string, fields = {}) {
      send({ type: "metadata_result", request_id, ok: true, is_top_level: true, ...fields });
    },
    ack(request_id: string, fields = {}) {
      send({ type: "ack", request_id, ok: true, delivery: "agentapi", ...fields });
    },
  };
}

async function verifyAndWake(fixture: Fixture, worker: Worker, id: string) {
  expect((await fixture.announce(id)).status).toBe(202);
  worker.metadata(await worker.request("metadata", id));
  const wake = fixture.wake(id);
  worker.ack(await worker.request("send", id));
  expect((await wake).status).toBe(200);
}

test("interrupted cold verification does not consume a cache entry or become a queued announce", async () => {
  const fixture = await start({ maxSessions: 2 });
  const worker = await connectWorker(fixture.hub);
  await verifyAndWake(fixture, worker, "older");
  await verifyAndWake(fixture, worker, "warm");

  const interrupted = fixture.wake("unknown");
  await worker.request("metadata", "unknown");
  expect((await fixture.list()).map((s) => s.session_id)).toEqual(["older", "warm"]);
  worker.ws.close();
  expect((await interrupted).status).toBe(502);

  expect((await fixture.announce("queued")).status).toBe(202);
  const replacement = await connectWorker(fixture.hub);
  replacement.metadata(await replacement.request("metadata", "queued"));
  const wake = fixture.wake("queued");
  replacement.ack(await replacement.request("send", "queued"));
  expect((await wake).status).toBe(200);
  expect((await fixture.list()).map((s) => s.session_id)).toEqual(["warm", "queued"]);
});

test("a late metadata refresh cannot resurrect a session evicted by a missing-conversation delivery", async () => {
  const fixture = await start();
  const worker = await connectWorker(fixture.hub);
  await verifyAndWake(fixture, worker, "removed");
  await verifyAndWake(fixture, worker, "still-open");

  expect((await fixture.announce("removed")).status).toBe(202);
  const lateMetadata = await worker.request("metadata", "removed");
  const failedWake = fixture.wake("removed");
  worker.ack(await worker.request("send", "removed"), { ok: false, error: "trajectory not found" });
  expect((await failedWake).status).toBe(502);

  const barrierWake = fixture.wake("still-open");
  const barrierAck = await worker.request("send", "still-open");
  worker.metadata(lateMetadata);
  worker.ack(barrierAck);
  expect((await barrierWake).status).toBe(200);
  expect((await fixture.list()).map((s) => s.session_id)).toEqual(["still-open"]);
});

test("Antigravity worker replacement resumes pending Session Announce verification", async () => {
  const fixture = await start();
  expect((await fixture.announce("pending")).status).toBe(202);
  const previous = await connectWorker(fixture.hub);
  await previous.request("metadata", "pending");

  const replacement = await connectWorker(fixture.hub);
  replacement.metadata(await replacement.request("metadata", "pending"));
  const wake = fixture.wake("pending");
  replacement.ack(await replacement.request("send", "pending"));
  expect((await wake).status).toBe(200);
});

test("Session Announce keeps explicit workspace paths when metadata has none", async () => {
  const fixture = await start();
  const worker = await connectWorker(fixture.hub);
  expect((await fixture.announce("linked-workspace", {
    cwd: "C:\\work\\cwd",
    workspace_paths: ["file:///C:/work/linked"],
  })).status).toBe(202);

  worker.metadata(await worker.request("metadata", "linked-workspace"), { workspace_paths: [] });
  const wake = fixture.wake("linked-workspace");
  worker.ack(await worker.request("send", "linked-workspace"));
  expect((await wake).status).toBe(200);
  expect(await fixture.list("c:\\work\\linked")).toEqual([
    expect.objectContaining({ session_id: "linked-workspace", workspace_paths: ["c:/work/linked"] }),
  ]);
});

test("a repeat offline Session Announce refreshes pending verification before expiry", async () => {
  let now = 1000;
  const fixture = await start({ ttlMs: 1000, now: () => now });
  expect((await fixture.announce("offline")).status).toBe(202);
  now += 800;
  expect((await fixture.announce("offline")).status).toBe(202);
  now += 300;

  const worker = await connectWorker(fixture.hub);
  worker.metadata(await worker.request("metadata", "offline"));
  const wake = fixture.wake("offline");
  worker.ack(await worker.request("send", "offline"));
  expect((await wake).status).toBe(200);
});

test("failed Wake Requests do not expose their message bodies in the Hub log", async () => {
  const fixture = await start();
  const worker = await connectWorker(fixture.hub);
  await verifyAndWake(fixture, worker, "private");

  const prompt = "unique private Wake Request body";
  const wake = fixture.wake("private", prompt);
  worker.ack(await worker.request("send", "private"), { ok: false, error: `agentapi failed invoking send-message with ${prompt}` });
  expect((await wake).status).toBe(502);
  expect(readFileSync(path.join(fixture.hub.homeDir, "hub.log"), "utf8")).not.toContain(prompt);
});
