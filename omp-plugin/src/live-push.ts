import { AsyncLocalStorage } from "node:async_hooks";
import { readFileSync, statSync } from "node:fs";
import path from "node:path";
import { readToken } from "../../hub/src/auth";
import { ensureHub } from "../../hub/src/ensure-hub";
import { resolveHubPort, resolveLivePushHome } from "../../hub/src/paths";
import type { SessionSummary } from "../../hub/src/types";

export interface OmpSessionManagerLike {
  getSessionId?: () => unknown;
  getSessionFile?: () => unknown;
  getHeader?: () => { parentSession?: unknown; title?: unknown } | null | undefined;
  getSessionName?: () => unknown;
}

export interface OmpExtensionContext {
  cwd?: string;
  agentKind?: unknown;
  agent?: { kind?: unknown } | null;
  sessionManager?: OmpSessionManagerLike | null;
  isIdle?: () => boolean;
  setTimeout?: (fn: () => void, ms: number) => NodeJS.Timeout;
  clearTimer?: (timer: NodeJS.Timeout) => void;
  ui?: {
    notify?: (message: string, level?: string) => void;
  };
}

export interface OmpSendUserMessageOptions {
  deliverAs?: "followUp" | "steer" | "aside";
  attribution?: "user" | "agent";
}

export interface OmpExtensionAPI {
  on(eventName: string, handler: (event: unknown, ctx: OmpExtensionContext) => unknown): void;
  registerCommand(
    name: string,
    spec: {
      description: string;
      handler: (args: string, ctx: OmpExtensionContext) => Promise<void> | void;
    },
  ): void;
  sendUserMessage(content: string | ContentBlock[], options?: OmpSendUserMessageOptions): Promise<void> | void;
  getSessionName?: () => string | undefined;
}

export interface OmpRootOwner {
  manager: unknown;
  id?: string;
  file?: string;
}

export interface LivePushExtensionOptions {
  homeDir?: string;
  port?: number;
  ownerRegistry?: Map<string, OmpRootOwner>;
  ensureHubFn?: typeof ensureHub;
  reconnectBaseMs?: number;
  reconnectMaxMs?: number;
}

const ROOT_OWNERS_SYMBOL = Symbol.for("live-push.omp.root-session-owners");
const MAX_IMAGE_BYTES = 4 * 1024 * 1024;
const IMAGE_MIME_TYPES: Record<string, string> = {
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".webp": "image/webp",
};

type ContentBlock =
  | { type: "text"; text: string }
  | { type: "image"; data: string; mimeType: string };

interface SessionProvenance {
  manager: OmpSessionManagerLike;
  id: string;
  file?: string;
  hasParentSession: boolean;
}

function readValidatedImageBlock(rawPath: unknown): ContentBlock {
  if (typeof rawPath !== "string" || rawPath.trim().length === 0) {
    throw new Error("image path must be a non-empty string");
  }
  const ext = path.extname(rawPath).toLowerCase();
  const mimeType = IMAGE_MIME_TYPES[ext];
  if (!mimeType) {
    throw new Error(`unsupported image extension: ${ext || "(none)"}`);
  }
  const st = statSync(rawPath);
  if (!st.isFile()) {
    throw new Error(`image path is not a regular file: ${rawPath}`);
  }
  if (st.size > MAX_IMAGE_BYTES) {
    throw new Error(`image exceeds 4 MiB limit: ${rawPath}`);
  }
  const data = readFileSync(rawPath).toString("base64");
  return { type: "image", data, mimeType };
}

function getDefaultOwnerRegistry(): Map<string, OmpRootOwner> {
  let owners = Reflect.get(globalThis, ROOT_OWNERS_SYMBOL) as unknown;
  if (!(owners instanceof Map)) {
    owners = new Map<string, OmpRootOwner>();
    Reflect.set(globalThis, ROOT_OWNERS_SYMBOL, owners);
  }
  return owners as Map<string, OmpRootOwner>;
}

function getPaneKey(): string {
  return JSON.stringify([
    process.env.ORCA_PANE_KEY ?? null,
    process.env.ORCA_AGENT_LAUNCH_TOKEN ?? null,
  ]);
}

function normalizeSessionPath(file: string): string {
  const normalized = file.replace(/\\/g, "/");
  return /^[A-Za-z]:\//.test(normalized) ? normalized.toLowerCase() : normalized;
}

function isNestedTaskTranscript(parentFile: string | undefined, candidateFile: string | undefined): boolean {
  if (!candidateFile) {
    return false;
  }
  const candidate = normalizeSessionPath(candidateFile);
  if (parentFile) {
    const parent = normalizeSessionPath(parentFile);
    const root = parent.endsWith(".jsonl") ? parent.slice(0, -6) : parent;
    if (candidate.startsWith(`${root}/`)) {
      return true;
    }
  }
  // A child may initialize before its parent extension. OMP stores its
  // transcript in the artifact directory beside the parent's .jsonl file.
  const directory = path.dirname(candidate);
  return directory !== "." && statSync(`${directory}.jsonl`, { throwIfNoEntry: false })?.isFile() === true;
}

function isSubagentContext(ctx: OmpExtensionContext): boolean {
  return ctx.agentKind === "sub" || ctx.agent?.kind === "sub";
}

function resolveSessionTitle(pi: OmpExtensionAPI, ctx: OmpExtensionContext): string | undefined {
  try {
    const fromPi = typeof pi.getSessionName === "function" ? pi.getSessionName() : undefined;
    if (typeof fromPi === "string" && fromPi.trim().length > 0) {
      return fromPi.trim();
    }
    const fromSm =
      typeof ctx.sessionManager?.getSessionName === "function"
        ? ctx.sessionManager.getSessionName()
        : undefined;
    if (typeof fromSm === "string" && fromSm.trim().length > 0) {
      return fromSm.trim();
    }
  } catch {
    // ignore getter errors during transitions
  }
  return undefined;
}

export function createLivePushExtension(
  options: LivePushExtensionOptions = {},
): (pi: OmpExtensionAPI) => void {
  return function livePushExtension(pi: OmpExtensionAPI): void {
    let connection: { homeDir: string; port: number; address: string } | undefined;
    try {
      const port = resolveHubPort(options.port);
      connection = { homeDir: resolveLivePushHome(options.homeDir), port, address: `127.0.0.1:${port}` };
    } catch {
      // Keep the command available for diagnosing invalid settings in the TUI.
    }
    const ensureHubFn = options.ensureHubFn ?? ensureHub;
    const ownerRegistry = options.ownerRegistry ?? getDefaultOwnerRegistry();
    const paneKey = getPaneKey();
    const reconnectBaseMs = options.reconnectBaseMs ?? 500;
    const reconnectMaxMs = options.reconnectMaxMs ?? 5000;

    let ws: WebSocket | null = null;
    let registrationSent = false;
    let connectAttempt: symbol | undefined;
    let backoffMs = reconnectBaseMs;
    let cancelReconnect: (() => void) | undefined;
    let rootOwner: OmpRootOwner | undefined;
    let latestCtx: OmpExtensionContext | null = null;
    let currentSessionId = "";
    let currentCwd = "";
    let currentTitle: string | undefined;
    let sessionGeneration = 0;
    const promptAdmission = new AsyncLocalStorage<() => void>();

    function scheduleTimeout(ctx: OmpExtensionContext, fn: () => void, ms: number): () => void {
      try {
        if (ctx.setTimeout) {
          const timer = ctx.setTimeout(fn, ms);
          return () => ctx.clearTimer ? ctx.clearTimer(timer) : clearTimeout(timer);
        }
      } catch {
        // Older/disposed contexts may not provide a working managed scheduler.
      }
      const timer = setTimeout(fn, ms);
      timer.unref?.();
      return () => clearTimeout(timer);
    }

    function clearReconnectTimer(): void {
      const cancel = cancelReconnect;
      cancelReconnect = undefined;
      try {
        cancel?.();
      } catch {
        // An already-disposed scheduler can't stop a callback that has started.
      }
    }

    function scheduleReconnect(): void {
      if (!latestCtx || cancelReconnect || !currentSessionId) {
        return;
      }
      const delay = backoffMs;
      backoffMs = Math.min(reconnectMaxMs, backoffMs * 2);
      const cancel = scheduleTimeout(latestCtx, () => {
        if (cancelReconnect !== cancel) {
          return;
        }
        cancelReconnect = undefined;
        void connect();
      }, delay);
      cancelReconnect = cancel;
    }

    function readSessionProvenance(ctx: OmpExtensionContext): SessionProvenance | null {
      const manager = ctx?.sessionManager;
      if (!manager || typeof manager !== "object") {
        return null;
      }
      const rawId = typeof manager.getSessionId === "function" ? manager.getSessionId() : undefined;
      if (typeof rawId !== "string" || rawId.trim().length === 0) {
        return null;
      }
      const rawFile = typeof manager.getSessionFile === "function" ? manager.getSessionFile() : undefined;
      const header = typeof manager.getHeader === "function" ? manager.getHeader() : undefined;
      return {
        manager,
        id: rawId.trim(),
        file: typeof rawFile === "string" && rawFile.length > 0 ? rawFile : undefined,
        hasParentSession: Boolean(header?.parentSession),
      };
    }

    function isEligibleSession(provenance: SessionProvenance): boolean {
      const owner = ownerRegistry.get(paneKey);
      return (!owner || owner.manager === provenance.manager) &&
        !provenance.hasParentSession &&
        !isNestedTaskTranscript(owner?.file, provenance.file);
    }

    function closeSocket(socket: WebSocket, reason: string): void {
      if (ws === socket) {
        ws = null;
        registrationSent = false;
      }
      try {
        socket.close(1000, reason);
      } catch {
        // Already closed.
      }
    }

    function deactivateSession(): void {
      currentSessionId = "";
      latestCtx = null;
      sessionGeneration++;
      connectAttempt = undefined;
      backoffMs = reconnectBaseMs;
      clearReconnectTimer();
      if (ws) {
        closeSocket(ws, "session_shutdown");
      }
    }

    function sendAck(
      socket: WebSocket,
      requestId: string,
      result: { ok: true; delivery: string } | { ok: false; error: string },
    ): void {
      try {
        if (socket.readyState !== WebSocket.OPEN) {
          return;
        }
        socket.send(
          JSON.stringify({
            type: "ack",
            request_id: requestId,
            ...result,
          }),
        );
      } catch {
        // ignore socket send errors
      }
    }

    async function handleIncomingSend(socket: WebSocket, msg: Record<string, unknown>): Promise<void> {
      const requestId = typeof msg.request_id === "string" ? msg.request_id : "";
      if (!requestId) {
        return;
      }
      const generation = sessionGeneration;
      let acknowledged = false;
      const acknowledge = (result: { ok: true; delivery: string } | { ok: false; error: string }) => {
        if (!acknowledged && ws === socket && generation === sessionGeneration) {
          acknowledged = true;
          sendAck(socket, requestId, result);
        }
      };
      try {
        if (!latestCtx || msg.session_id !== currentSessionId ||
            latestCtx.sessionManager?.getSessionId?.() !== currentSessionId) {
          acknowledge({ ok: false, error: "session_id mismatch" });
          return;
        }
        const messageText = typeof msg.message === "string" ? msg.message : "";
        if (messageText.trim().length === 0) {
          acknowledge({ ok: false, error: "message must be non-empty" });
          return;
        }

        const blocks: ContentBlock[] = [{ type: "text", text: messageText }];
        if (Array.isArray(msg.images)) {
          for (const imgPath of msg.images) {
            blocks.push(readValidatedImageBlock(imgPath));
          }
        }

        const rawDeliverAs = msg.deliver_as ?? "auto";
        let sendOptions: OmpSendUserMessageOptions;
        let delivery: string;

        if (rawDeliverAs === "auto") {
          const idle = typeof latestCtx?.isIdle === "function" ? Boolean(latestCtx.isIdle()) : true;
          if (idle) {
            sendOptions = { attribution: "agent" };
            delivery = "prompt";
          } else {
            sendOptions = { deliverAs: "followUp", attribution: "agent" };
            delivery = "followUp";
          }
        } else if (rawDeliverAs === "followUp" || rawDeliverAs === "steer" || rawDeliverAs === "aside") {
          sendOptions = { deliverAs: rawDeliverAs, attribution: "agent" };
          delivery = rawDeliverAs;
        } else {
          acknowledge({ ok: false, error: `unsupported deliver_as: ${String(rawDeliverAs)}` });
          return;
        }

        const success = () => acknowledge({ ok: true, delivery });
        if (delivery === "prompt" || delivery === "aside") {
          // Native idle sends resolve when the whole turn settles. Carry the
          // request through the host's async chain until its user message starts.
          await promptAdmission.run(success, () => pi.sendUserMessage(blocks, sendOptions));
        } else {
          await pi.sendUserMessage(blocks, sendOptions);
        }
        success();
      } catch (err) {
        const detail = err instanceof Error ? err.message : String(err);
        acknowledge({ ok: false, error: detail });
      }
    }

    async function connect(): Promise<void> {
      if (!connection || connectAttempt || ws || cancelReconnect || !currentSessionId) {
        return;
      }
      const { homeDir, port, address } = connection;
      const attempt = Symbol();
      connectAttempt = attempt;
      let shouldRetry = false;
      try {
        await ensureHubFn({ homeDir, port });
        if (connectAttempt !== attempt) {
          return;
        }
        const token = readToken(homeDir);
        if (!token) {
          shouldRetry = true;
          return;
        }

        const socket = new WebSocket(`ws://${address}/register`);
        ws = socket;

        socket.addEventListener("open", () => {
          if (ws !== socket) {
            closeSocket(socket, "session_shutdown");
            return;
          }
          try {
            socket.send(JSON.stringify({ type: "auth", token }));
            socket.send(
              JSON.stringify({
                type: "register",
                role: "omp-session",
                session_id: currentSessionId,
                cwd: currentCwd,
                pid: process.pid,
                ...(currentTitle !== undefined ? { title: currentTitle } : {}),
              }),
            );
            registrationSent = true;
          } catch {
            closeSocket(socket, "register_failed");
            scheduleReconnect();
          }
        });

        socket.addEventListener("message", (ev) => {
          if (ws !== socket || !registrationSent) {
            return;
          }
          try {
            const raw = typeof ev.data === "string" ? ev.data : String(ev.data ?? "");
            const msg = JSON.parse(raw) as Record<string, unknown>;
            if (msg && typeof msg === "object" && msg.type === "send") {
              // Only an admitted registration receives Wake Requests.
              backoffMs = reconnectBaseMs;
              void handleIncomingSend(socket, msg);
            }
          } catch {
            // ignore malformed frames
          }
        });

        socket.addEventListener("close", (ev) => {
          if (ws === socket) {
            // First-frame auth has no success frame. Do not reset at WS open:
            // auth, connection and cap failures must all retain their backoff.
            if (registrationSent && (ev.reason === "hub_shutdown" || ev.code === 4002)) {
              backoffMs = reconnectBaseMs;
            }
            ws = null;
            registrationSent = false;
            if (ev.code !== 4000) {
              scheduleReconnect();
            }
          }
        });

        socket.addEventListener("error", () => {
          // handled by close
        });
      } catch {
        // never crash omp TUI on async I/O errors
        shouldRetry = true;
      } finally {
        if (connectAttempt === attempt) {
          connectAttempt = undefined;
          if (shouldRetry) {
            scheduleReconnect();
          }
        }
      }
    }

    function syncSessionState(_event: unknown, ctx: OmpExtensionContext): void {
      if (!connection || !ctx || isSubagentContext(ctx)) {
        return;
      }
      const owner = ownerRegistry.get(paneKey);
      if (owner && owner !== rootOwner) {
        return;
      }
      const ownsContext = rootOwner && rootOwner.manager === ctx.sessionManager;
      try {
        const provenance = readSessionProvenance(ctx);
        if (!provenance || !isEligibleSession(provenance)) {
          if (ownsContext) deactivateSession();
          return;
        }
        if (!rootOwner) {
          rootOwner = { manager: provenance.manager };
          ownerRegistry.set(paneKey, rootOwner);
        }
        rootOwner.id = provenance.id;
        rootOwner.file = provenance.file;
        latestCtx = ctx;
        if (currentSessionId !== provenance.id) {
          sessionGeneration++;
          currentSessionId = provenance.id;
        }
        currentCwd = ctx.cwd || process.cwd();
        currentTitle = resolveSessionTitle(pi, ctx);

        const socket = ws;
        if (socket && socket.readyState === WebSocket.OPEN && registrationSent) {
          try {
            socket.send(
              JSON.stringify({
                type: "session_update",
                session_id: currentSessionId,
                cwd: currentCwd,
                ...(currentTitle !== undefined ? { title: currentTitle } : {}),
              }),
            );
          } catch {
            closeSocket(socket, "session_update_failed");
            scheduleReconnect();
          }
        } else {
          void connect();
        }
      } catch {
        if (ownsContext) deactivateSession();
      }
    }

    async function registeredWithHub(sessionId: string): Promise<boolean> {
      const socket = ws;
      if (!connection || !socket || socket.readyState !== WebSocket.OPEN || !registrationSent) {
        return false;
      }
      try {
        const token = readToken(connection.homeDir);
        if (!token) {
          return false;
        }
        const response = await fetch(`http://${connection.address}/sessions?harness=omp`, {
          headers: { Authorization: `Bearer ${token}` },
          signal: AbortSignal.timeout(500),
        });
        if (!response.ok) {
          return false;
        }
        const { sessions } = (await response.json()) as { sessions: SessionSummary[] };
        if (ws === socket && currentSessionId === sessionId &&
            sessions.some((entry) => entry.session_id === sessionId && entry.pid === process.pid)) {
          backoffMs = reconnectBaseMs;
          return true;
        }
      } catch {
        // Status inspection must not interrupt the session.
      }
      return false;
    }

    if (typeof pi.registerCommand === "function") {
      pi.registerCommand("live-push-id", {
        description: "Show Native Session ID and live-push Hub connection status",
        handler: async (_args, ctx) => {
          try {
            const provenance = readSessionProvenance(ctx);
            const sessionId = provenance?.id ?? "(none)";
            let status = "disconnected";
            if (isSubagentContext(ctx) || (provenance && !isEligibleSession(provenance))) {
              status = "excluded (subagent)";
            } else if (!connection) {
              status = "disabled (invalid Hub port)";
            } else if (await registeredWithHub(sessionId)) {
              status = "connected";
            } else if (connectAttempt || ws?.readyState === WebSocket.CONNECTING) {
              status = "connecting";
            }
            const info = `live-push session_id: ${sessionId} | status: ${status} | hub: ${connection?.address ?? "(unconfigured)"}`;
            if (typeof ctx?.ui?.notify === "function") {
              ctx.ui.notify(info, "info");
            } else {
              console.log(info);
            }
          } catch {
            // ignore UI errors
          }
        },
      });
    }

    pi.on("session_start", syncSessionState);
    pi.on("session_switch", syncSessionState);
    pi.on("session_clear", syncSessionState);
    pi.on("session_branch", syncSessionState);

    pi.on("message_start", (event, ctx) => {
      const admit = promptAdmission.getStore();
      if (!admit || !rootOwner || ctx.sessionManager !== rootOwner.manager || isSubagentContext(ctx)) {
        return;
      }
      const message = (event as { message?: { role?: unknown; attribution?: unknown } } | null)?.message;
      if (message?.role === "user" && message.attribution === "agent") {
        admit();
      }
    });

    pi.on("session_shutdown", (_event, ctx) => {
      const owner = rootOwner;
      if (!owner || (ctx && (ctx.sessionManager !== owner.manager || isSubagentContext(ctx)))) {
        return;
      }
      if (ownerRegistry.get(paneKey) === owner) {
        ownerRegistry.delete(paneKey);
      }
      rootOwner = undefined;
      deactivateSession();
    });
  };
}

export default function (pi: OmpExtensionAPI): void {
  createLivePushExtension()(pi);
}
