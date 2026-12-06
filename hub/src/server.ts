import type { ServerWebSocket } from "bun";
import {
  closeSync,
  existsSync,
  openSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import path from "node:path";
import { ensureToken, extractBearerToken, isTokenMatch } from "./auth";
import { createAntigravityHooks } from "./antigravity";
import { HubLogger } from "./logger";
import {
  DEFAULT_HUB_HOST,
  getHubStatePath,
  HUB_VERSION,
  normalizeWorkspacePath,
  resolveHubBindPort,
  resolveLivePushHome,
  workspaceMatches,
} from "./paths";
import type {
  DeliveryMode,
  HarnessKind,
  HealthzResponse,
  HubExtensionContext,
  HubOptions,
  HubStateFile,
  SendRequestPayload,
  SessionSummary,
  WorkerRole,
} from "./types";

export interface HubServerHandle {
  host: string;
  port: number;
  homeDir: string;
  token: string;
  stop: () => Promise<void>;
}

interface WsData {
  id: string;
  authenticated: boolean;
  handshakeTimer?: ReturnType<typeof setTimeout>;
  idleTimer?: ReturnType<typeof setTimeout>;
  role?: WorkerRole;
  sessionId?: string;
  lastSeenAt: number;
}

interface OmpSessionEntry {
  ws: ServerWebSocket<WsData>;
  summary: SessionSummary;
}

interface PendingSendRequest {
  ws: ServerWebSocket<WsData>;
  sessionId: string;
  deliverAs: DeliveryMode;
  timer: ReturnType<typeof setTimeout>;
  resolve: (res: Response) => void;
}

const VALID_HARNESSES = new Set<HarnessKind>(["omp", "antigravity"]);
const VALID_DELIVER_MODES = new Set<DeliveryMode>(["auto", "followUp", "steer", "aside"]);
const ALLOWED_IMAGE_EXTS = new Set([".png", ".jpg", ".jpeg", ".webp"]);
const MAX_IMAGE_BYTES = 4 * 1024 * 1024;
const DEFAULT_SEND_TIMEOUT_MS = 10_000;

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json; charset=utf-8" },
  });
}

function parseWorkerFrame(raw: string | Buffer): Record<string, unknown> | null {
  if (typeof raw !== "string") {
    return null;
  }
  try {
    const msg: unknown = JSON.parse(raw);
    return msg && typeof msg === "object" && !Array.isArray(msg) ? msg as Record<string, unknown> : null;
  } catch {
    return null;
  }
}

function buildWorkspacePaths(
  rawPaths: unknown,
  cwd: string,
  fallbackPaths?: string[],
): string[] {
  if (Array.isArray(rawPaths)) {
    return rawPaths
      .filter((p): p is string => typeof p === "string" && p.length > 0)
      .map((p) => normalizeWorkspacePath(p));
  }
  if (cwd) {
    return [normalizeWorkspacePath(cwd)];
  }
  return fallbackPaths ?? [];
}

function validateImagePath(img: string): string | null {
  const ext = path.extname(img).toLowerCase();
  if (!ALLOWED_IMAGE_EXTS.has(ext)) {
    return `unsupported image extension: ${ext || "(none)"}`;
  }
  try {
    const st = statSync(img);
    if (!st.isFile()) {
      return `image path is not a regular file: ${img}`;
    }
    if (st.size > MAX_IMAGE_BYTES) {
      return `image exceeds 4 MiB limit: ${img}`;
    }
    const fd = openSync(img, "r");
    closeSync(fd);
    return null;
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    return `unreadable image file (${img}): ${msg}`;
  }
}

function parseSendRequest(raw: unknown): { ok: true; value: SendRequestPayload } | { ok: false; detail: string } {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    return { ok: false, detail: "request body must be a JSON object" };
  }
  const body = raw as Record<string, unknown>;

  if (typeof body.session_id !== "string" || body.session_id.trim().length === 0) {
    return { ok: false, detail: "session_id must be a non-empty string" };
  }
  if (typeof body.message !== "string" || body.message.trim().length === 0) {
    return { ok: false, detail: "message must be a non-empty string" };
  }

  let harness: HarnessKind | undefined;
  if (body.harness !== undefined) {
    if (typeof body.harness !== "string" || !VALID_HARNESSES.has(body.harness as HarnessKind)) {
      return { ok: false, detail: "harness must be 'omp' or 'antigravity'" };
    }
    harness = body.harness as HarnessKind;
  }

  if (body.title !== undefined && typeof body.title !== "string") {
    return { ok: false, detail: "title must be a string" };
  }

  let deliverAs: DeliveryMode = "auto";
  if (body.deliver_as !== undefined) {
    if (typeof body.deliver_as !== "string" || !VALID_DELIVER_MODES.has(body.deliver_as as DeliveryMode)) {
      return { ok: false, detail: "deliver_as must be auto, followUp, steer, or aside" };
    }
    deliverAs = body.deliver_as as DeliveryMode;
  }

  let timeoutMs = DEFAULT_SEND_TIMEOUT_MS;
  if (body.timeout_ms !== undefined) {
    if (
      typeof body.timeout_ms !== "number" ||
      !Number.isInteger(body.timeout_ms) ||
      body.timeout_ms <= 0
    ) {
      return { ok: false, detail: "timeout_ms must be a positive integer" };
    }
    timeoutMs = body.timeout_ms;
  }

  let images: string[] | undefined;
  if (body.images !== undefined) {
    if (!Array.isArray(body.images)) {
      return { ok: false, detail: "images must be an array of file paths" };
    }
    images = [];
    for (const entry of body.images) {
      if (typeof entry !== "string" || entry.trim().length === 0) {
        return { ok: false, detail: "each image entry must be a non-empty path string" };
      }
      const imagePath = path.resolve(entry);
      const err = validateImagePath(imagePath);
      if (err) {
        return { ok: false, detail: err };
      }
      images.push(imagePath);
    }
  }

  return {
    ok: true,
    value: {
      session_id: body.session_id,
      ...(harness ? { harness } : {}),
      message: body.message,
      ...(typeof body.title === "string" ? { title: body.title } : {}),
      ...(images ? { images } : {}),
      deliver_as: deliverAs,
      timeout_ms: timeoutMs,
    },
  };
}

export async function startHubServer(options: HubOptions = {}): Promise<HubServerHandle> {
  const homeDir = resolveLivePushHome(options.homeDir);

  const host = options.host ?? DEFAULT_HUB_HOST;
  if (host !== "127.0.0.1") {
    throw new Error(`Hub must bind strictly to 127.0.0.1, got ${host}`);
  }
  const requestedPort = resolveHubBindPort(options.port);
  const authTimeoutMs = options.authTimeoutMs ?? 2000;
  const heartbeatPingMs = options.heartbeatPingMs ?? 30_000;
  const heartbeatTimeoutMs = options.heartbeatTimeoutMs ?? 60_000;
  const maxConnections = options.maxConnections ?? 64;

  let token: string;
  let logger: HubLogger;
  const hooks = options.hooks ?? createAntigravityHooks();

  const activeSockets = new Set<ServerWebSocket<WsData>>();
  const ompSessions = new Map<string, OmpSessionEntry>();
  const pendingSends = new Map<string, PendingSendRequest>();
  let antigravityWorker: ServerWebSocket<WsData> | null = null;
  let negotiatingSocket: ServerWebSocket<WsData> | undefined;
  let stopped = false;

  function endHandshake(ws: ServerWebSocket<WsData>): void {
    clearTimeout(ws.data.handshakeTimer);
    ws.data.handshakeTimer = undefined;
  }

  function cleanupSocket(ws: ServerWebSocket<WsData>): void {
    endHandshake(ws);
    if (negotiatingSocket === ws) {
      negotiatingSocket = undefined;
    }
    clearTimeout(ws.data.idleTimer);
    if (!activeSockets.delete(ws)) {
      return;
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

    if (ws.data.role === "omp-session" && ws.data.sessionId) {
      const existing = ompSessions.get(ws.data.sessionId);
      if (existing && existing.ws === ws) {
        ompSessions.delete(ws.data.sessionId);
        logger.info("omp_session_removed", { session_id: ws.data.sessionId });
      }
    } else if (ws.data.role === "antigravity-worker") {
      if (antigravityWorker === ws) {
        antigravityWorker = null;
        logger.info("antigravity_worker_disconnected");
      }
    }

    if (ws.data.role) {
      hooks.onWorkerDisconnected?.(ws.data.role, ws);
    }
  }

  function closeSocket(ws: ServerWebSocket<WsData>, code: number, reason: string): void {
    cleanupSocket(ws);
    try {
      ws.close(code, reason);
    } catch {
      // Already closed.
    }
  }

  function rejectAtCapacity(ws: ServerWebSocket<WsData>): void {
    logger.warn("ws_connection_cap_reached", { max: maxConnections });
    closeSocket(ws, 4008, "too_many_connections");
  }

  function trackActiveSocket(ws: ServerWebSocket<WsData>): void {
    activeSockets.add(ws);
    function checkIdle(): void {
      const remaining = heartbeatTimeoutMs - (Date.now() - ws.data.lastSeenAt);
      if (remaining > 0) {
        ws.data.idleTimer = setTimeout(checkIdle, remaining);
        return;
      }
      logger.warn("ws_heartbeat_timeout", { id: ws.data.id, role: ws.data.role });
      cleanupSocket(ws);
      try {
        ws.terminate();
      } catch {
        closeSocket(ws, 4002, "heartbeat_timeout");
      }
    }
    ws.data.idleTimer = setTimeout(checkIdle, heartbeatTimeoutMs);
  }

  function finishNegotiation(ws: ServerWebSocket<WsData>): void {
    if (negotiatingSocket === ws) {
      negotiatingSocket = undefined;
      endHandshake(ws);
      trackActiveSocket(ws);
    }
  }

  function preemptOmpSession(sessionId: string, incomingWs: ServerWebSocket<WsData>): void {
    const existing = ompSessions.get(sessionId);
    if (existing && existing.ws !== incomingWs) {
      logger.info("omp_session_preempted", { session_id: sessionId });
      closeSocket(existing.ws, 4000, "preempted");
    }
  }

  function dispatchOmpSend(entry: OmpSessionEntry, payload: SendRequestPayload): Promise<Response> {
    const requestId = crypto.randomUUID();
    return new Promise((resolve) => {
      const timer = setTimeout(() => {
        pendingSends.delete(requestId);
        logger.warn("send_timeout", {
          request_id: requestId,
          harness: "omp",
          session_id: payload.session_id,
        });
        resolve(jsonResponse({ ok: false, error: "timeout" }, 504));
      }, payload.timeout_ms);

      pendingSends.set(requestId, {
        ws: entry.ws,
        sessionId: payload.session_id,
        deliverAs: payload.deliver_as,
        timer,
        resolve,
      });

      const frame = {
        type: "send",
        request_id: requestId,
        session_id: payload.session_id,
        message: payload.message,
        ...(payload.title !== undefined ? { title: payload.title } : {}),
        images: payload.images ?? [],
        deliver_as: payload.deliver_as,
      };

      try {
        entry.ws.send(JSON.stringify(frame));
      } catch {
        clearTimeout(timer);
        pendingSends.delete(requestId);
        resolve(
          jsonResponse({ ok: false, error: "delivery_failed", detail: "failed to write to worker socket" }, 502),
        );
      }
    });
  }

  const server = Bun.serve<WsData>({
    hostname: host,
    port: requestedPort,
    async fetch(req, srv) {
      const url = new URL(req.url);

      const registerUpgrade =
        req.method === "GET" &&
        url.pathname === "/register" &&
        req.headers.get("upgrade")?.toLowerCase() === "websocket";
      if (registerUpgrade) {
        const headerToken = extractBearerToken(req);
        const authenticated = isTokenMatch(headerToken, token);
        const upgraded = srv.upgrade(req, {
          data: {
            id: crypto.randomUUID(),
            authenticated,
            lastSeenAt: Date.now(),
          },
        });
        if (upgraded) {
          return undefined;
        }
        if (authenticated) {
          return jsonResponse({ ok: false, error: "upgrade_failed" }, 400);
        }
      }

      if (req.method === "GET" && url.pathname === "/healthz") {
        const health: HealthzResponse = {
          ok: true,
          service: "live-push-hub",
          version: HUB_VERSION,
          pid: process.pid,
          port: srv.port ?? requestedPort,
        };
        return jsonResponse(health, 200);
      }

      const providedToken = extractBearerToken(req);
      if (!isTokenMatch(providedToken, token)) {
        logger.warn("http_unauthorized", { method: req.method, path: url.pathname });
        return jsonResponse({ ok: false, error: "unauthorized" }, 401);
      }

      if (req.method === "GET" && url.pathname === "/sessions") {
        const workspaceFilter = url.searchParams.get("workspace");
        const harnessFilter = url.searchParams.get("harness");

        const allSessions: SessionSummary[] = [];
        for (const entry of ompSessions.values()) {
          allSessions.push(entry.summary);
        }
        if (hooks.getExtraSessions) {
          allSessions.push(...hooks.getExtraSessions());
        }

        const filtered = allSessions.filter((s) => {
          if (harnessFilter && s.harness !== harnessFilter) {
            return false;
          }
          if (workspaceFilter) {
            const candidates = [...(s.workspace_paths ?? []), ...(s.cwd ? [s.cwd] : [])];
            return candidates.some((c) => workspaceMatches(workspaceFilter, c));
          }
          return true;
        });

        return jsonResponse({ sessions: filtered }, 200);
      }

      if (req.method === "POST" && url.pathname === "/send") {
        let rawBody: unknown;
        try {
          rawBody = await req.json();
        } catch {
          return jsonResponse({ ok: false, error: "invalid_request", detail: "malformed JSON" }, 400);
        }

        const parsed = parseSendRequest(rawBody);
        if (!parsed.ok) {
          return jsonResponse({ ok: false, error: "invalid_request", detail: parsed.detail }, 400);
        }
        const payload = parsed.value;
        srv.timeout(req, 0);

        if (payload.harness === undefined || payload.harness === "omp") {
          const ompEntry = ompSessions.get(payload.session_id);
          if (ompEntry) {
            return dispatchOmpSend(ompEntry, payload);
          }
          if (payload.harness === "omp") {
            return jsonResponse({ ok: false, error: "session_not_found" }, 404);
          }
        }

        if (hooks.routeSend) {
          const hookRes = await hooks.routeSend(payload, extCtx);
          if (hookRes) {
            return hookRes;
          }
        }

        if (payload.harness === "antigravity" && !antigravityWorker) {
          return jsonResponse({ ok: false, error: "harness_worker_offline" }, 409);
        }

        return jsonResponse({ ok: false, error: "session_not_found" }, 404);
      }

      if (req.method === "POST" && url.pathname === "/internal/shutdown") {
        logger.info("hub_shutdown_requested", { pid: process.pid });
        setTimeout(() => {
          void stop().then(() => {
            if (options.exitOnShutdown) {
              process.exit(0);
            }
          });
        }, 10);
        return jsonResponse({ ok: true }, 200);
      }

      if (hooks.onHttpRequest) {
        const hookRes = await hooks.onHttpRequest(req, url, extCtx);
        if (hookRes) {
          return hookRes;
        }
      }

      return jsonResponse({ ok: false, error: "not_found" }, 404);
    },
    websocket: {
      idleTimeout: 0,
      sendPings: false,
      open(ws) {
        ws.data.lastSeenAt = Date.now();
        if (activeSockets.size >= maxConnections) {
          // One extra handshake may identify a duplicate; it is not an active worker.
          const registeredCount = ompSessions.size + Number(antigravityWorker !== null);
          if (negotiatingSocket || registeredCount !== activeSockets.size || registeredCount === 0) {
            rejectAtCapacity(ws);
            return;
          }
          negotiatingSocket = ws;
        } else {
          trackActiveSocket(ws);
        }
        if (!ws.data.authenticated || negotiatingSocket === ws) {
          ws.data.handshakeTimer = setTimeout(() => {
            if (!ws.data.authenticated) {
              logger.warn("ws_auth_timeout", { id: ws.data.id });
              closeSocket(ws, 4001, "unauthorized");
            } else {
              rejectAtCapacity(ws);
            }
          }, authTimeoutMs);
        }
      },
      message(ws, raw) {
        if (!activeSockets.has(ws) && negotiatingSocket !== ws) {
          return;
        }
        ws.data.lastSeenAt = Date.now();
        const msg = parseWorkerFrame(raw);

        if (!ws.data.authenticated) {
          if (msg?.type === "auth" && typeof msg.token === "string" && isTokenMatch(msg.token, token)) {
            ws.data.authenticated = true;
            if (negotiatingSocket !== ws) {
              endHandshake(ws);
            }
            return;
          }
          logger.warn("ws_auth_failed", { id: ws.data.id });
          closeSocket(ws, 4001, "unauthorized");
          return;
        }
        if (!msg) {
          return;
        }

        if (negotiatingSocket === ws) {
          const duplicate = msg.type === "register" && (
            (msg.role === "omp-session" && typeof msg.session_id === "string" && ompSessions.has(msg.session_id)) ||
            (msg.role === "antigravity-worker" && antigravityWorker !== null)
          );
          if (!duplicate) {
            rejectAtCapacity(ws);
            return;
          }
        }

        if (msg.type === "register" && (!ws.data.role || ws.data.role === msg.role)) {
          if (msg.role === "omp-session" && typeof msg.session_id === "string" && msg.session_id.length > 0) {
            const sessionId = msg.session_id;
            const prevId = ws.data.sessionId;
            if (prevId && prevId !== sessionId && ompSessions.get(prevId)?.ws === ws) {
              ompSessions.delete(prevId);
            }
            preemptOmpSession(sessionId, ws);
            finishNegotiation(ws);

            const cwd = typeof msg.cwd === "string" ? normalizeWorkspacePath(msg.cwd) : "";
            const workspacePaths = buildWorkspacePaths(msg.workspace_paths, cwd);
            ws.data.role = "omp-session";
            ws.data.sessionId = sessionId;

            const summary: SessionSummary = {
              harness: "omp",
              session_id: sessionId,
              cwd,
              workspace_paths: workspacePaths,
              ...(typeof msg.title === "string" ? { title: msg.title } : {}),
              ...(typeof msg.pid === "number" ? { pid: msg.pid } : {}),
              last_active_at: new Date().toISOString(),
            };
            ompSessions.set(sessionId, { ws, summary });
            logger.info("omp_session_registered", { session_id: sessionId });
            hooks.onWorkerConnected?.("omp-session", ws, msg);
            return;
          }

          if (msg.role === "antigravity-worker") {
            const prevWorker = antigravityWorker;
            if (prevWorker && prevWorker !== ws) {
              logger.info("antigravity_worker_preempted");
              closeSocket(prevWorker, 4000, "preempted");
            }
            finishNegotiation(ws);
            antigravityWorker = ws;
            ws.data.role = "antigravity-worker";
            logger.info("antigravity_worker_connected", {
              pid: typeof msg.pid === "number" ? msg.pid : undefined,
            });
            hooks.onWorkerConnected?.("antigravity-worker", ws, msg);
            return;
          }
        }

        if (
          msg.type === "session_update" &&
          ws.data.role === "omp-session" &&
          typeof msg.session_id === "string" &&
          msg.session_id.length > 0
        ) {
          const oldSessionId = ws.data.sessionId;
          const newSessionId = msg.session_id;
          const previous = oldSessionId ? ompSessions.get(oldSessionId) : undefined;
          const prevSummary = previous?.ws === ws ? previous.summary : undefined;
          const sameSession = oldSessionId === newSessionId ? prevSummary : undefined;

          if (oldSessionId && oldSessionId !== newSessionId && prevSummary) {
            ompSessions.delete(oldSessionId);
          }
          preemptOmpSession(newSessionId, ws);

          const cwd =
            typeof msg.cwd === "string"
              ? normalizeWorkspacePath(msg.cwd)
              : (sameSession?.cwd ?? "");
          const workspacePaths = buildWorkspacePaths(
            msg.workspace_paths,
            typeof msg.cwd === "string" ? cwd : "",
            sameSession?.workspace_paths,
          );
          const title = typeof msg.title === "string" ? msg.title : sameSession?.title;
          const pid = typeof msg.pid === "number" ? msg.pid : prevSummary?.pid;

          ws.data.sessionId = newSessionId;
          const updatedSummary: SessionSummary = {
            harness: "omp",
            session_id: newSessionId,
            cwd,
            workspace_paths: workspacePaths,
            ...(title !== undefined ? { title } : {}),
            ...(pid !== undefined ? { pid } : {}),
            last_active_at: new Date().toISOString(),
          };
          ompSessions.set(newSessionId, { ws, summary: updatedSummary });
          logger.info("omp_session_updated", {
            old_session_id: oldSessionId,
            session_id: newSessionId,
          });
          return;
        }

        if (msg.type === "ack" && ws.data.role === "omp-session" && typeof msg.request_id === "string") {
          const pending = pendingSends.get(msg.request_id);
          if (pending && pending.ws === ws) {
            clearTimeout(pending.timer);
            pendingSends.delete(msg.request_id);
            if (msg.ok === true) {
              const currentId = ws.data.sessionId ?? pending.sessionId;
              const entry = ompSessions.get(currentId);
              if (entry && entry.ws === ws) {
                entry.summary.last_active_at = new Date().toISOString();
              }
              logger.info("send_delivered", {
                request_id: msg.request_id,
                harness: "omp",
                session_id: pending.sessionId,
              });
              pending.resolve(
                jsonResponse(
                  {
                    ok: true,
                    request_id: msg.request_id,
                    harness: "omp",
                    session_id: pending.sessionId,
                    delivery: typeof msg.delivery === "string" ? msg.delivery : pending.deliverAs,
                  },
                  200,
                ),
              );
            } else {
              const detail = typeof msg.error === "string" ? msg.error : "worker rejected delivery";
              logger.warn("send_delivery_failed", {
                request_id: msg.request_id,
                harness: "omp",
                session_id: pending.sessionId,
              });
              pending.resolve(
                jsonResponse({ ok: false, error: "delivery_failed", detail }, 502),
              );
            }
            return;
          }
        }

        if (ws.data.role) {
          hooks.onWorkerMessage?.(ws.data.role, msg, ws);
        }
      },
      pong(ws) {
        ws.data.lastSeenAt = Date.now();
      },
      close(ws) {
        cleanupSocket(ws);
      },
    },
  });

  const actualPort = server.port ?? requestedPort;
  const hubStatePath = getHubStatePath(homeDir);
  try {
    // Only the listener that won the bind may initialize shared credentials and state.
    token = ensureToken(homeDir);
    logger = new HubLogger(homeDir, { maxBytes: options.maxLogBytes, secretToken: token });
    const state: HubStateFile = {
      pid: process.pid,
      port: actualPort,
      version: HUB_VERSION,
      started_at: new Date().toISOString(),
    };
    logger.info("hub_started", { pid: process.pid, port: actualPort });
    writeFileSync(hubStatePath, JSON.stringify(state, null, 2), "utf8");
  } catch (err) {
    server.stop(true);
    throw err;
  }

  const extCtx: HubExtensionContext = {
    getAntigravityWorker: () => antigravityWorker,
    sendToWorker: (ws, payload) => {
      try {
        return (ws as ServerWebSocket<WsData>).send(JSON.stringify(payload)) !== 0;
      } catch {
        return false;
      }
    },
    logger,
  };

  const heartbeatTimer = setInterval(() => {
    for (const ws of activeSockets) {
      try {
        ws.ping();
      } catch {
        // Already closed.
      }
    }
  }, heartbeatPingMs);

  async function stop(): Promise<void> {
    if (stopped) {
      return;
    }
    stopped = true;
    clearInterval(heartbeatTimer);
    hooks.onStop?.();
    for (const ws of activeSockets) {
      closeSocket(ws, 1000, "hub_shutdown");
    }
    if (negotiatingSocket) {
      closeSocket(negotiatingSocket, 1000, "hub_shutdown");
    }
    server.stop(true);
    try {
      if (existsSync(hubStatePath)) {
        const current = JSON.parse(readFileSync(hubStatePath, "utf8")) as Partial<HubStateFile>;
        if (current.pid === process.pid && current.port === actualPort) {
          rmSync(hubStatePath, { force: true });
        }
      }
    } catch {
      // ignore
    }
    logger.info("hub_stopped", { pid: process.pid, port: actualPort });
  }

  return {
    host,
    port: actualPort,
    homeDir,
    token,
    stop,
  };
}

async function runCliMain(): Promise<void> {
  try {
    const hub = await startHubServer({ exitOnShutdown: true });
    const onSignal = () => {
      void hub.stop().finally(() => process.exit(0));
    };
    process.on("SIGINT", onSignal);
    process.on("SIGTERM", onSignal);
  } catch (err) {
    const code = (err as { code?: string } | null)?.code;
    if (code === "EADDRINUSE") {
      const port = resolveHubBindPort();
      const deadline = Date.now() + 1000;
      while (port > 0 && Date.now() < deadline) {
        try {
          const res = await fetch(`http://${DEFAULT_HUB_HOST}:${port}/healthz`, {
            signal: AbortSignal.timeout(300),
          });
          if (res.ok) {
            const body = (await res.json()) as Partial<HealthzResponse>;
            if (body.ok === true && body.service === "live-push-hub") {
              process.exit(0);
            }
          }
        } catch {
          // retry briefly while winner finishes binding
        }
        await Bun.sleep(50);
      }
    }
    console.error(err instanceof Error ? err.message : String(err));
    process.exit(1);
  }
}

if (import.meta.main) {
  void runCliMain();
}
