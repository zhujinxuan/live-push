import { normalizeWorkspacePath } from "./paths";
import type {
  HubExtensionContext,
  HubExtensionHooks,
  SendRequestPayload,
  SessionSummary,
  WorkerRole,
} from "./types";

export interface AntigravityHooksOptions {
  ttlMs?: number;
  maxSessions?: number;
  verifyTimeoutMs?: number;
  now?: () => number;
}

type AntigravityStatus = "pending" | "verified";

type VerifyOutcome =
  | { status: "verified"; entry: AntigravitySessionEntry }
  | { status: "rejected" }
  | { status: "worker_disconnected" }
  | { status: "timeout" };

interface AntigravitySessionEntry {
  session_id: string;
  status: AntigravityStatus;
  cwd: string;
  workspace_paths: string[];
  last_active_at: string;
  lastActiveMs: number;
}

interface PendingMetadataRequest {
  requestId: string;
  ws: unknown;
  sessionId: string;
  timer: ReturnType<typeof setTimeout>;
  resolve: (outcome: VerifyOutcome) => void;
  promise: Promise<VerifyOutcome>;
}

interface PendingAntigravitySend {
  ws: unknown;
  entry: AntigravitySessionEntry;
  timer: ReturnType<typeof setTimeout>;
  resolve: (res: Response) => void;
}

const DEFAULT_TTL_MS = 24 * 60 * 60 * 1000;
const DEFAULT_MAX_SESSIONS = 256;
const DEFAULT_VERIFY_TIMEOUT_MS = 10_000;

const MISSING_CONVERSATION_RE =
  /not[_\s-]?found|trajectory not found|conversation not found|no such conversation|does not exist|non_top_level/i;

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json; charset=utf-8" },
  });
}

function normalizeWorkspaceList(rawPaths: unknown): string[] {
  const out: string[] = [];
  const seen = new Set<string>();
  if (Array.isArray(rawPaths)) {
    for (const item of rawPaths) {
      if (typeof item !== "string") continue;
      const norm = normalizeWorkspacePath(item);
      if (norm && !seen.has(norm)) {
        seen.add(norm);
        out.push(norm);
      }
    }
  }
  return out;
}

function sendFrame(ws: unknown, payload: Record<string, unknown>, ctx?: HubExtensionContext): boolean {
  if (ctx) {
    return ctx.sendToWorker(ws, payload);
  }
  if (!ws || typeof ws !== "object" || !("send" in ws) || typeof ws.send !== "function") return false;
  try {
    return ws.send(JSON.stringify(payload)) !== 0;
  } catch {
    return false;
  }
}

async function awaitVerification(pending: Promise<VerifyOutcome>, timeoutMs: number): Promise<VerifyOutcome> {
  if (timeoutMs <= 0) return { status: "timeout" };
  const { promise, resolve } = Promise.withResolvers<VerifyOutcome>();
  const timer = setTimeout(() => resolve({ status: "timeout" }), timeoutMs);
  try {
    return await Promise.race([pending, promise]);
  } finally {
    clearTimeout(timer);
  }
}

/** Create Hub extension hooks implementing Antigravity announce, verification, caching, and wake routing. */
export function createAntigravityHooks(options: AntigravityHooksOptions = {}): HubExtensionHooks {
  const ttlMs = options.ttlMs ?? DEFAULT_TTL_MS;
  const maxSessions = options.maxSessions ?? DEFAULT_MAX_SESSIONS;
  const verifyTimeoutMs = options.verifyTimeoutMs ?? DEFAULT_VERIFY_TIMEOUT_MS;
  const now = options.now ?? (() => Date.now());

  const sessions = new Map<string, AntigravitySessionEntry>();
  const pendingMetadata = new Map<string, PendingMetadataRequest>();
  // Cold lookups coalesce with announces but are not cached until verified.
  const verifyingSessions = new Map<string, PendingMetadataRequest>();
  const pendingSends = new Map<string, PendingAntigravitySend>();
  let activeLogger: HubExtensionContext["logger"] | null = null;

  function finishVerification(pending: PendingMetadataRequest, outcome: VerifyOutcome): void {
    clearTimeout(pending.timer);
    pendingMetadata.delete(pending.requestId);
    verifyingSessions.delete(pending.sessionId);
    pending.resolve(outcome);
  }

  function evictSession(sessionId: string): void {
    sessions.delete(sessionId);
    const pending = verifyingSessions.get(sessionId);
    if (pending) finishVerification(pending, { status: "rejected" });
  }

  function pruneExpired(): void {
    const currentNow = now();
    for (const entry of sessions.values()) {
      if (!verifyingSessions.has(entry.session_id) && currentNow - entry.lastActiveMs >= ttlMs) {
        sessions.delete(entry.session_id);
      }
    }
  }

  function cacheMostRecent(entry: AntigravitySessionEntry): void {
    sessions.delete(entry.session_id);
    sessions.set(entry.session_id, entry);
    if (sessions.size > maxSessions) {
      const oldest = sessions.keys().next().value;
      if (oldest !== undefined) evictSession(oldest);
    }
  }

  function touchLru(entry: AntigravitySessionEntry, timestampMs: number): void {
    entry.lastActiveMs = timestampMs;
    entry.last_active_at = new Date(timestampMs).toISOString();
    cacheMostRecent(entry);
  }

  function startOrCoalesceVerify(
    sessionId: string,
    ws: unknown,
    ctx?: HubExtensionContext,
  ): Promise<VerifyOutcome> {
    const existing = verifyingSessions.get(sessionId);
    if (existing) return existing.promise;

    const requestId = crypto.randomUUID();
    const { promise, resolve } = Promise.withResolvers<VerifyOutcome>();
    const pending: PendingMetadataRequest = {
      requestId,
      ws,
      sessionId,
      promise,
      resolve,
      timer: setTimeout(() => finishVerification(pending, { status: "timeout" }), verifyTimeoutMs),
    };
    pendingMetadata.set(requestId, pending);
    verifyingSessions.set(sessionId, pending);

    const sent = sendFrame(ws, { type: "metadata", request_id: requestId, session_id: sessionId }, ctx);
    if (!sent) finishVerification(pending, { status: "worker_disconnected" });
    return promise;
  }

  function dispatchAntigravitySend(
    worker: unknown,
    entry: AntigravitySessionEntry,
    payload: SendRequestPayload,
    timeoutMs: number,
    ctx: HubExtensionContext,
  ): Promise<Response> {
    if (timeoutMs <= 0) {
      return Promise.resolve(jsonResponse({ ok: false, error: "timeout" }, 504));
    }

    const requestId = crypto.randomUUID();
    const { promise, resolve } = Promise.withResolvers<Response>();
    const timer = setTimeout(() => {
      pendingSends.delete(requestId);
      ctx.logger.warn("send_timeout", {
        request_id: requestId,
        harness: "antigravity",
        session_id: payload.session_id,
      });
      resolve(jsonResponse({ ok: false, error: "timeout" }, 504));
    }, timeoutMs);

    pendingSends.set(requestId, { ws: worker, entry, timer, resolve });

    const frame = {
      type: "send",
      request_id: requestId,
      session_id: payload.session_id,
      ...(payload.title !== undefined ? { title: payload.title } : {}),
      message: payload.message,
      images: payload.images ?? [],
    };

    if (!ctx.sendToWorker(worker, frame)) {
      clearTimeout(timer);
      pendingSends.delete(requestId);
      resolve(
        jsonResponse({ ok: false, error: "delivery_failed", detail: "failed to write to worker socket" }, 502),
      );
    }
    return promise;
  }

  return {
    async onHttpRequest(req, url, ctx) {
      activeLogger = ctx.logger;
      if (req.method === "POST" && url.pathname === "/internal/announce") {
        let rawBody: unknown;
        try {
          rawBody = await req.json();
        } catch {
          return jsonResponse({ ok: false, error: "invalid_request", detail: "malformed JSON" }, 400);
        }

        if (!rawBody || typeof rawBody !== "object" || Array.isArray(rawBody)) {
          return jsonResponse({ ok: false, error: "invalid_request", detail: "request body must be a JSON object" }, 400);
        }
        const body = rawBody as Record<string, unknown>;
        if (typeof body.session_id !== "string" || body.session_id.trim().length === 0) {
          return jsonResponse({ ok: false, error: "invalid_request", detail: "session_id must be a non-empty string" }, 400);
        }

        pruneExpired();
        const sessionId = body.session_id;
        const cwd = typeof body.cwd === "string" ? normalizeWorkspacePath(body.cwd) : "";
        const workspacePaths = normalizeWorkspaceList(body.workspace_paths);
        const ts = now();

        const entry = sessions.get(sessionId);
        const responseStatus: AntigravityStatus = entry?.status === "verified" ? "verified" : "pending";

        if (!entry) {
          cacheMostRecent({
            session_id: sessionId,
            status: "pending",
            cwd,
            workspace_paths: workspacePaths.length > 0 ? workspacePaths : cwd ? [cwd] : [],
            last_active_at: new Date(ts).toISOString(),
            lastActiveMs: ts,
          });
        } else {
          if (cwd) entry.cwd = cwd;
          if (workspacePaths.length > 0) entry.workspace_paths = workspacePaths;
          else if (cwd && entry.workspace_paths.length === 0) entry.workspace_paths = [cwd];
          if (entry.status === "pending") touchLru(entry, ts);
        }

        const worker = ctx.getAntigravityWorker();
        if (worker) {
          void startOrCoalesceVerify(sessionId, worker, ctx);
        }

        return jsonResponse({ ok: true, status: responseStatus }, 202);
      }

      return null;
    },

    getExtraSessions(): SessionSummary[] {
      pruneExpired();
      const result: SessionSummary[] = [];
      for (const entry of sessions.values()) {
        if (entry.status !== "verified") continue;
        result.push({
          harness: "antigravity",
          session_id: entry.session_id,
          cwd: entry.cwd,
          workspace_paths: entry.workspace_paths,
          last_active_at: entry.last_active_at,
        });
      }
      return result;
    },

    async routeSend(payload: SendRequestPayload, ctx: HubExtensionContext): Promise<Response | null> {
      activeLogger = ctx.logger;
      if (payload.harness !== undefined && payload.harness !== "antigravity") {
        return null;
      }

      pruneExpired();
      const deadline = performance.now() + payload.timeout_ms;
      let entry = sessions.get(payload.session_id);
      let worker = ctx.getAntigravityWorker();

      if (!worker) {
        if (entry?.status === "verified" || payload.harness === "antigravity") {
          return jsonResponse({ ok: false, error: "harness_worker_offline" }, 409);
        }
        return jsonResponse({ ok: false, error: "session_not_found" }, 404);
      }

      if (entry?.status !== "verified") {
        const verification = startOrCoalesceVerify(payload.session_id, worker, ctx);
        const outcome = await awaitVerification(verification, deadline - performance.now());
        switch (outcome.status) {
          case "timeout":
            return jsonResponse({ ok: false, error: "timeout" }, 504);
          case "worker_disconnected":
            return jsonResponse({ ok: false, error: "delivery_failed", detail: "worker disconnected" }, 502);
          case "rejected":
            return jsonResponse({ ok: false, error: "session_not_found" }, 404);
          case "verified":
            entry = outcome.entry;
        }

        worker = ctx.getAntigravityWorker();
        if (!worker) {
          return jsonResponse({ ok: false, error: "harness_worker_offline" }, 409);
        }
      }

      return dispatchAntigravitySend(worker, entry, payload, deadline - performance.now(), ctx);
    },

    onWorkerConnected(role: WorkerRole, ws: unknown): void {
      if (role !== "antigravity-worker") return;
      pruneExpired();
      for (const entry of sessions.values()) {
        if (entry.status === "pending") {
          void startOrCoalesceVerify(entry.session_id, ws);
        }
      }
    },

    onWorkerDisconnected(role: WorkerRole, ws: unknown): void {
      if (role !== "antigravity-worker") return;
      for (const pending of pendingMetadata.values()) {
        if (pending.ws === ws) finishVerification(pending, { status: "worker_disconnected" });
      }
      for (const [reqId, pending] of pendingSends.entries()) {
        if (pending.ws === ws) {
          clearTimeout(pending.timer);
          pendingSends.delete(reqId);
          pending.resolve(
            jsonResponse({ ok: false, error: "delivery_failed", detail: "worker disconnected" }, 502),
          );
        }
      }
    },

    onWorkerMessage(role: WorkerRole, msg: Record<string, unknown>, ws: unknown): void {
      if (role !== "antigravity-worker") return;

      if (msg.type === "metadata_result" && typeof msg.request_id === "string") {
        const pending = pendingMetadata.get(msg.request_id);
        if (!pending || pending.ws !== ws) return;

        const ok = msg.ok === true;
        const isTopLevel = msg.is_top_level === true;

        if (ok && isTopLevel) {
          const ts = now();
          const existing = sessions.get(pending.sessionId);
          const metaPaths = normalizeWorkspaceList(msg.workspace_paths);
          const workspacePaths = metaPaths.length > 0 ? metaPaths : existing?.workspace_paths ?? [];
          const cwd = existing?.cwd || workspacePaths[0] || "";
          const last_active_at = new Date(ts).toISOString();

          const entry: AntigravitySessionEntry = existing ?? {
            session_id: pending.sessionId,
            status: "verified",
            cwd,
            workspace_paths: workspacePaths,
            last_active_at,
            lastActiveMs: ts,
          };
          entry.status = "verified";
          entry.cwd = cwd;
          entry.workspace_paths = workspacePaths;
          entry.lastActiveMs = ts;
          entry.last_active_at = last_active_at;
          finishVerification(pending, { status: "verified", entry });
          cacheMostRecent(entry);
          activeLogger?.info("antigravity_session_verified", { session_id: pending.sessionId });
        } else {
          evictSession(pending.sessionId);
          activeLogger?.info("antigravity_session_rejected", {
            session_id: pending.sessionId,
            reason: ok ? "non_top_level" : "metadata_failed",
          });
        }
        return;
      }

      if (msg.type === "ack" && typeof msg.request_id === "string") {
        const pending = pendingSends.get(msg.request_id);
        if (!pending || pending.ws !== ws) return;
        clearTimeout(pending.timer);
        pendingSends.delete(msg.request_id);
        const { entry } = pending;
        const sessionId = entry.session_id;
        const isCached = sessions.get(sessionId) === entry;

        if (msg.ok === true) {
          if (isCached) {
            touchLru(entry, now());
          }
          activeLogger?.info("send_delivered", {
            request_id: msg.request_id,
            harness: "antigravity",
            session_id: sessionId,
          });
          pending.resolve(
            jsonResponse(
              {
                ok: true,
                request_id: msg.request_id,
                harness: "antigravity",
                session_id: sessionId,
                delivery: typeof msg.delivery === "string" ? msg.delivery : "agentapi",
              },
              200,
            ),
          );
        } else {
          const detail = typeof msg.error === "string" ? msg.error : "worker rejected delivery";
          if (isCached && MISSING_CONVERSATION_RE.test(detail)) {
            evictSession(sessionId);
            activeLogger?.info("antigravity_session_evicted", {
              session_id: sessionId,
              reason: "conversation_missing_or_not_top_level",
            });
          }
          activeLogger?.warn("send_delivery_failed", {
            request_id: msg.request_id,
            harness: "antigravity",
            session_id: sessionId,
          });
          pending.resolve(
            jsonResponse({ ok: false, error: "delivery_failed", detail }, 502),
          );
        }
      }
    },

    onStop(): void {
      for (const pending of pendingMetadata.values()) {
        finishVerification(pending, { status: "worker_disconnected" });
      }
      for (const [reqId, pending] of pendingSends.entries()) {
        clearTimeout(pending.timer);
        pendingSends.delete(reqId);
        pending.resolve(
          jsonResponse({ ok: false, error: "delivery_failed", detail: "hub shutting down" }, 502),
        );
      }
      sessions.clear();
    },
  };
}
