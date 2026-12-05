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
  | { status: "verified" }
  | { status: "rejected" }
  | { status: "worker_disconnected" }
  | { status: "timeout" };

interface AntigravitySessionEntry {
  session_id: string;
  status: AntigravityStatus;
  cwd: string;
  workspace_paths: string[];
  project_id?: string;
  last_active_at: string;
  lastActiveMs: number;
  inFlightVerify?: Promise<VerifyOutcome>;
}

interface PendingMetadataRequest {
  ws: unknown;
  sessionId: string;
  timer: ReturnType<typeof setTimeout>;
  resolve: (outcome: VerifyOutcome) => void;
}

interface PendingAntigravitySend {
  ws: unknown;
  sessionId: string;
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

function normalizeWorkspaceList(rawPaths: unknown, cwd: string): string[] {
  const out: string[] = [];
  const seen = new Set<string>();
  const add = (raw: string) => {
    const norm = normalizeWorkspacePath(raw);
    if (norm && !seen.has(norm)) {
      seen.add(norm);
      out.push(norm);
    }
  };
  if (Array.isArray(rawPaths)) {
    for (const item of rawPaths) {
      if (typeof item === "string" && item.trim().length > 0) {
        add(item);
      }
    }
  }
  if (out.length === 0 && cwd) {
    add(cwd);
  }
  return out;
}

function sendFrame(ws: unknown, payload: Record<string, unknown>, ctx?: HubExtensionContext): boolean {
  if (ctx) {
    return ctx.sendToWorker(ws, payload);
  }
  try {
    (ws as { send: (data: string) => void }).send(JSON.stringify(payload));
    return true;
  } catch {
    return false;
  }
}

async function awaitWithTimeout<T>(promise: Promise<T>, timeoutMs: number, onTimeout: () => T): Promise<T> {
  if (timeoutMs <= 0) {
    return onTimeout();
  }
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      promise,
      new Promise<T>((resolve) => {
        timer = setTimeout(() => resolve(onTimeout()), timeoutMs);
      }),
    ]);
  } finally {
    if (timer !== undefined) {
      clearTimeout(timer);
    }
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
  const pendingSends = new Map<string, PendingAntigravitySend>();
  let activeWorker: unknown | null = null;
  let activeLogger: HubExtensionContext["logger"] | null = null;

  function pruneExpired(): void {
    const currentNow = now();
    for (const [id, entry] of sessions.entries()) {
      if (!entry.inFlightVerify && currentNow - entry.lastActiveMs >= ttlMs) {
        sessions.delete(id);
      }
    }
  }

  function enforceMaxSessions(): void {
    while (sessions.size > maxSessions) {
      let evictKey: string | undefined;
      for (const [id, candidate] of sessions.entries()) {
        if (!candidate.inFlightVerify) {
          evictKey = id;
          break;
        }
      }
      if (evictKey === undefined) {
        evictKey = sessions.keys().next().value;
      }
      if (evictKey === undefined) break;
      sessions.delete(evictKey);
    }
  }

  function touchLru(entry: AntigravitySessionEntry, timestampMs: number): void {
    entry.lastActiveMs = timestampMs;
    entry.last_active_at = new Date(timestampMs).toISOString();
    sessions.delete(entry.session_id);
    sessions.set(entry.session_id, entry);
    enforceMaxSessions();
  }

  function startOrCoalesceVerify(
    sessionId: string,
    ws: unknown,
    ctx?: HubExtensionContext,
  ): Promise<VerifyOutcome> {
    const existing = sessions.get(sessionId);
    if (existing?.inFlightVerify) {
      return existing.inFlightVerify;
    }

    const requestId = crypto.randomUUID();
    const promise = new Promise<VerifyOutcome>((resolve) => {
      const timer = setTimeout(() => {
        pendingMetadata.delete(requestId);
        const cur = sessions.get(sessionId);
        if (cur && cur.inFlightVerify === promise) {
          cur.inFlightVerify = undefined;
        }
        resolve({ status: "timeout" });
      }, verifyTimeoutMs);

      pendingMetadata.set(requestId, {
        ws,
        sessionId,
        timer,
        resolve: (outcome) => {
          const cur = sessions.get(sessionId);
          if (cur && cur.inFlightVerify === promise) {
            cur.inFlightVerify = undefined;
          }
          resolve(outcome);
        },
      });

      const sent = sendFrame(
        ws,
        {
          type: "metadata",
          request_id: requestId,
          session_id: sessionId,
        },
        ctx,
      );
      if (!sent) {
        clearTimeout(timer);
        pendingMetadata.delete(requestId);
        const cur = sessions.get(sessionId);
        if (cur && cur.inFlightVerify === promise) {
          cur.inFlightVerify = undefined;
        }
        resolve({ status: "worker_disconnected" });
      }
    });

    if (existing) {
      existing.inFlightVerify = promise;
    } else {
      const ts = now();
      const entry: AntigravitySessionEntry = {
        session_id: sessionId,
        status: "pending",
        cwd: "",
        workspace_paths: [],
        last_active_at: new Date(ts).toISOString(),
        lastActiveMs: ts,
        inFlightVerify: promise,
      };
      sessions.set(sessionId, entry);
    }

    return promise;
  }

  function dispatchAntigravitySend(
    worker: unknown,
    payload: SendRequestPayload,
    timeoutMs: number,
    ctx: HubExtensionContext,
  ): Promise<Response> {
    if (timeoutMs <= 0) {
      return Promise.resolve(jsonResponse({ ok: false, error: "timeout" }, 504));
    }

    const requestId = crypto.randomUUID();
    return new Promise((resolve) => {
      const timer = setTimeout(() => {
        pendingSends.delete(requestId);
        ctx.logger.warn("send_timeout", {
          request_id: requestId,
          harness: "antigravity",
          session_id: payload.session_id,
        });
        resolve(jsonResponse({ ok: false, error: "timeout" }, 504));
      }, timeoutMs);

      pendingSends.set(requestId, {
        ws: worker,
        sessionId: payload.session_id,
        timer,
        resolve,
      });

      const frame = {
        type: "send",
        request_id: requestId,
        session_id: payload.session_id,
        ...(payload.title !== undefined ? { title: payload.title } : {}),
        message: payload.message,
        images: payload.images ?? [],
      };

      const sent = sendFrame(worker, frame, ctx);
      if (!sent) {
        clearTimeout(timer);
        pendingSends.delete(requestId);
        resolve(
          jsonResponse({ ok: false, error: "delivery_failed", detail: "failed to write to worker socket" }, 502),
        );
      }
    });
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
        const workspacePaths = normalizeWorkspaceList(body.workspace_paths, cwd);
        const ts = now();

        let entry = sessions.get(sessionId);
        const responseStatus: AntigravityStatus = entry?.status === "verified" ? "verified" : "pending";

        if (!entry) {
          entry = {
            session_id: sessionId,
            status: "pending",
            cwd,
            workspace_paths: workspacePaths,
            last_active_at: new Date(ts).toISOString(),
            lastActiveMs: ts,
          };
          sessions.set(sessionId, entry);
          enforceMaxSessions();
        } else {
          if (cwd) entry.cwd = cwd;
          if (workspacePaths.length > 0) entry.workspace_paths = workspacePaths;
        }

        const worker = ctx.getAntigravityWorker();
        if (worker) {
          activeWorker = worker;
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
      const startMs = Date.now();
      const remainingMs = () => Math.max(0, payload.timeout_ms - (Date.now() - startMs));

      const entry = sessions.get(payload.session_id);
      const worker = ctx.getAntigravityWorker();

      if (entry?.status === "verified") {
        if (!worker) {
          return jsonResponse({ ok: false, error: "harness_worker_offline" }, 409);
        }
        return dispatchAntigravitySend(worker, payload, remainingMs(), ctx);
      }

      if (entry?.status === "pending") {
        if (!entry.inFlightVerify) {
          if (!worker) {
            if (payload.harness === "antigravity") {
              return jsonResponse({ ok: false, error: "harness_worker_offline" }, 409);
            }
            return jsonResponse({ ok: false, error: "session_not_found" }, 404);
          }
          startOrCoalesceVerify(payload.session_id, worker, ctx);
        }

        const outcome = await awaitWithTimeout(
          entry.inFlightVerify!,
          remainingMs(),
          (): VerifyOutcome => ({ status: "timeout" }),
        );
        if (outcome.status === "timeout") {
          return jsonResponse({ ok: false, error: "timeout" }, 504);
        }
        if (outcome.status === "worker_disconnected") {
          return jsonResponse({ ok: false, error: "delivery_failed", detail: "worker disconnected" }, 502);
        }
        if (outcome.status !== "verified") {
          return jsonResponse({ ok: false, error: "session_not_found" }, 404);
        }

        const liveWorker = ctx.getAntigravityWorker();
        if (!liveWorker) {
          return jsonResponse({ ok: false, error: "harness_worker_offline" }, 409);
        }
        return dispatchAntigravitySend(liveWorker, payload, remainingMs(), ctx);
      }

      // Cache miss: On-Demand Verification if antigravity-worker is online
      if (!worker) {
        if (payload.harness === "antigravity") {
          return jsonResponse({ ok: false, error: "harness_worker_offline" }, 409);
        }
        return jsonResponse({ ok: false, error: "session_not_found" }, 404);
      }

      const verifyPromise = startOrCoalesceVerify(payload.session_id, worker, ctx);
      const outcome = await awaitWithTimeout(
        verifyPromise,
        remainingMs(),
        (): VerifyOutcome => ({ status: "timeout" }),
      );

      if (outcome.status === "timeout") {
        return jsonResponse({ ok: false, error: "timeout" }, 504);
      }
      if (outcome.status === "worker_disconnected") {
        return jsonResponse({ ok: false, error: "delivery_failed", detail: "worker disconnected" }, 502);
      }
      if (outcome.status !== "verified") {
        return jsonResponse({ ok: false, error: "session_not_found" }, 404);
      }

      const liveWorker = ctx.getAntigravityWorker();
      if (!liveWorker) {
        return jsonResponse({ ok: false, error: "harness_worker_offline" }, 409);
      }
      return dispatchAntigravitySend(liveWorker, payload, remainingMs(), ctx);
    },

    onWorkerConnected(role: WorkerRole, ws: unknown): void {
      if (role !== "antigravity-worker") return;
      activeWorker = ws;
      pruneExpired();
      for (const entry of sessions.values()) {
        if (entry.status === "pending" && !entry.inFlightVerify) {
          void startOrCoalesceVerify(entry.session_id, ws);
        }
      }
    },

    onWorkerDisconnected(role: WorkerRole, ws: unknown): void {
      if (role !== "antigravity-worker") return;
      if (activeWorker === ws) {
        activeWorker = null;
      }
      for (const [reqId, pending] of pendingMetadata.entries()) {
        if (pending.ws === ws) {
          clearTimeout(pending.timer);
          pendingMetadata.delete(reqId);
          pending.resolve({ status: "worker_disconnected" });
        }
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
        if (!pending) return;
        clearTimeout(pending.timer);
        pendingMetadata.delete(msg.request_id);

        const ok = msg.ok === true;
        const isTopLevel = msg.is_top_level === true;

        if (ok && isTopLevel) {
          const ts = now();
          const existing = sessions.get(pending.sessionId);
          const metaPaths = normalizeWorkspaceList(msg.workspace_paths, existing?.cwd ?? "");
          const workspacePaths =
            metaPaths.length > 0 ? metaPaths : (existing?.workspace_paths ?? []);
          const cwd = existing?.cwd || workspacePaths[0] || "";
          const projectId = typeof msg.project_id === "string" && msg.project_id.length > 0
            ? msg.project_id
            : existing?.project_id;

          const entry: AntigravitySessionEntry = existing ?? {
            session_id: pending.sessionId,
            status: "verified",
            cwd,
            workspace_paths: workspacePaths,
            last_active_at: new Date(ts).toISOString(),
            lastActiveMs: ts,
          };
          entry.status = "verified";
          entry.cwd = cwd;
          entry.workspace_paths = workspacePaths;
          if (projectId !== undefined) entry.project_id = projectId;
          touchLru(entry, ts);
          activeLogger?.info("antigravity_session_verified", { session_id: pending.sessionId });
          pending.resolve({ status: "verified" });
        } else {
          sessions.delete(pending.sessionId);
          activeLogger?.info("antigravity_session_rejected", {
            session_id: pending.sessionId,
            reason: ok ? "non_top_level" : String(msg.error ?? "metadata_failed"),
          });
          pending.resolve({ status: "rejected" });
        }
        return;
      }

      if (msg.type === "ack" && typeof msg.request_id === "string") {
        const pending = pendingSends.get(msg.request_id);
        if (!pending || pending.ws !== ws) return;
        clearTimeout(pending.timer);
        pendingSends.delete(msg.request_id);

        if (msg.ok === true) {
          const entry = sessions.get(pending.sessionId);
          if (entry && entry.status === "verified") {
            touchLru(entry, now());
          }
          activeLogger?.info("send_delivered", {
            request_id: msg.request_id,
            harness: "antigravity",
            session_id: pending.sessionId,
          });
          pending.resolve(
            jsonResponse(
              {
                ok: true,
                request_id: msg.request_id,
                harness: "antigravity",
                session_id: pending.sessionId,
                delivery: typeof msg.delivery === "string" ? msg.delivery : "agentapi",
              },
              200,
            ),
          );
        } else {
          const detail = typeof msg.error === "string" ? msg.error : "worker rejected delivery";
          if (MISSING_CONVERSATION_RE.test(detail)) {
            sessions.delete(pending.sessionId);
            activeLogger?.info("antigravity_session_evicted", {
              session_id: pending.sessionId,
              reason: detail,
            });
          }
          activeLogger?.warn("send_delivery_failed", {
            request_id: msg.request_id,
            harness: "antigravity",
            session_id: pending.sessionId,
            detail,
          });
          pending.resolve(
            jsonResponse({ ok: false, error: "delivery_failed", detail }, 502),
          );
        }
      }
    },

    onStop(): void {
      for (const [reqId, pending] of pendingMetadata.entries()) {
        clearTimeout(pending.timer);
        pendingMetadata.delete(reqId);
        pending.resolve({ status: "worker_disconnected" });
      }
      for (const [reqId, pending] of pendingSends.entries()) {
        clearTimeout(pending.timer);
        pendingSends.delete(reqId);
        pending.resolve(
          jsonResponse({ ok: false, error: "delivery_failed", detail: "hub shutting down" }, 502),
        );
      }
      sessions.clear();
      activeWorker = null;
    },
  };
}
