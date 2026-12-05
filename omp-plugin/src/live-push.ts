import { readFileSync, statSync } from "node:fs";
import path from "node:path";
import { readToken } from "../../hub/src/auth";
import { ensureHub } from "../../hub/src/ensure-hub";
import { resolveHubPort, resolveLivePushHome } from "../../hub/src/paths";
import type { DeliveryMode } from "../../hub/src/types";

export interface OmpSessionManagerLike {
  getSessionId?: () => unknown;
  getSessionFile?: () => unknown;
  getHeader?: () => { parentSession?: unknown; title?: unknown } | undefined;
  getSessionName?: () => unknown;
}

export interface OmpExtensionContext {
  cwd?: string;
  agentKind?: unknown;
  agent?: { kind?: unknown } | null;
  sessionManager?: OmpSessionManagerLike | null;
  isIdle?: () => boolean;
  setTimeout?: (fn: () => void, ms: number) => ReturnType<typeof setTimeout>;
  setInterval?: (fn: () => void, ms: number) => ReturnType<typeof setInterval>;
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
  sendUserMessage(content: unknown, options?: OmpSendUserMessageOptions): unknown;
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

function isNestedTaskTranscript(parentFile: unknown, candidateFile: unknown): boolean {
  if (typeof parentFile !== "string" || typeof candidateFile !== "string") {
    return false;
  }
  const parent = normalizeSessionPath(parentFile);
  const candidate = normalizeSessionPath(candidateFile);
  if (!parent || !candidate || candidate === parent) {
    return false;
  }
  const root = parent.endsWith(".jsonl") ? parent.slice(0, -6) : parent;
  return candidate.startsWith(`${root}/`);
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
    const homeDir = resolveLivePushHome(options.homeDir);
    const port = resolveHubPort(options.port);
    const ensureHubFn = options.ensureHubFn ?? ensureHub;
    const ownerRegistry = options.ownerRegistry ?? getDefaultOwnerRegistry();
    const paneKey = getPaneKey();
    const reconnectBaseMs = options.reconnectBaseMs ?? 500;
    const reconnectMaxMs = options.reconnectMaxMs ?? 5000;

    let ws: WebSocket | null = null;
    let isRegistered = false;
    let connecting = false;
    let shuttingDown = false;
    let backoffMs = reconnectBaseMs;
    let reconnectTimer: ReturnType<typeof setTimeout> | null = null;
    let latestCtx: OmpExtensionContext | null = null;
    let currentSessionId = "";
    let currentCwd = "";
    let currentTitle: string | undefined;

    function scheduleTimeout(fn: () => void, ms: number): ReturnType<typeof setTimeout> {
      try {
        if (typeof latestCtx?.setTimeout === "function") {
          return latestCtx.setTimeout(fn, ms);
        }
      } catch {
        // fallback if ctx.setTimeout throws
      }
      return setTimeout(fn, ms);
    }

    function clearReconnectTimer(): void {
      if (reconnectTimer !== null) {
        try {
          clearTimeout(reconnectTimer);
        } catch {
          // ignore
        }
        reconnectTimer = null;
      }
    }

    function scheduleReconnect(): void {
      if (shuttingDown || reconnectTimer !== null || !currentSessionId) {
        return;
      }
      const delay = Math.min(reconnectMaxMs, backoffMs);
      backoffMs = Math.min(reconnectMaxMs, backoffMs * 2);
      reconnectTimer = scheduleTimeout(() => {
        reconnectTimer = null;
        if (!shuttingDown) {
          void connect();
        }
      }, delay);
    }

    function readSessionProvenance(ctx: OmpExtensionContext): {
      manager: OmpSessionManagerLike;
      id: string;
      file?: string;
      hasParentSession: boolean;
    } | null {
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

    function isTopLevelSession(ctx: OmpExtensionContext, registerIfUnowned = true): boolean {
      if (!ctx || typeof ctx !== "object") {
        return false;
      }
      if (ctx.agentKind === "sub") {
        return false;
      }
      if (ctx.agent?.kind === "sub") {
        return false;
      }
      const current = readSessionProvenance(ctx);
      if (!current) {
        return false;
      }
      if (current.hasParentSession) {
        return false;
      }
      const owner = ownerRegistry.get(paneKey);
      if (owner) {
        if (isNestedTaskTranscript(owner.file, current.file)) {
          return false;
        }
        return owner.manager === current.manager;
      }
      if (registerIfUnowned) {
        ownerRegistry.set(paneKey, {
          manager: current.manager,
          id: current.id,
          file: current.file,
        });
      }
      return true;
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
      try {
        if (typeof msg.session_id === "string" && currentSessionId && msg.session_id !== currentSessionId) {
          sendAck(socket, requestId, { ok: false, error: "session_id mismatch" });
          return;
        }
        const messageText = typeof msg.message === "string" ? msg.message : "";
        if (messageText.trim().length === 0) {
          sendAck(socket, requestId, { ok: false, error: "message must be non-empty" });
          return;
        }

        const blocks: ContentBlock[] = [{ type: "text", text: messageText }];
        if (Array.isArray(msg.images)) {
          for (const imgPath of msg.images) {
            blocks.push(readValidatedImageBlock(imgPath));
          }
        }

        const rawDeliverAs = (typeof msg.deliver_as === "string" ? msg.deliver_as : "auto") as DeliveryMode;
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
          sendAck(socket, requestId, { ok: false, error: `unsupported deliver_as: ${String(rawDeliverAs)}` });
          return;
        }

        await Promise.resolve(pi.sendUserMessage(blocks, sendOptions));
        sendAck(socket, requestId, { ok: true, delivery });
      } catch (err) {
        const detail = err instanceof Error ? err.message : String(err);
        sendAck(socket, requestId, { ok: false, error: detail });
      }
    }

    async function connect(): Promise<void> {
      if (shuttingDown || connecting || !currentSessionId) {
        return;
      }
      clearReconnectTimer();
      connecting = true;
      let shouldRetry = false;
      try {
        await ensureHubFn({ homeDir, port });
        if (shuttingDown) {
          return;
        }
        const token = readToken(homeDir);
        if (!token) {
          shouldRetry = true;
          return;
        }

        const socket = new WebSocket(`ws://127.0.0.1:${port}/register`);
        ws = socket;
        isRegistered = false;

        socket.addEventListener("open", () => {
          if (shuttingDown || ws !== socket) {
            try {
              socket.close(1000, "session_shutdown");
            } catch {
              // ignore
            }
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
            isRegistered = true;
            backoffMs = reconnectBaseMs;
          } catch {
            // ignore send errors
          }
        });

        socket.addEventListener("message", (ev) => {
          try {
            const raw = typeof ev.data === "string" ? ev.data : String(ev.data ?? "");
            const msg = JSON.parse(raw) as Record<string, unknown>;
            if (msg && typeof msg === "object" && msg.type === "send") {
              void handleIncomingSend(socket, msg);
            }
          } catch {
            // ignore malformed frames
          }
        });

        socket.addEventListener("close", (ev) => {
          if (ws === socket) {
            ws = null;
            isRegistered = false;
            if (!shuttingDown && ev.code !== 4000) {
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
        connecting = false;
        if (shouldRetry && !shuttingDown) {
          scheduleReconnect();
        }
      }
    }

    function syncSessionState(ctx: OmpExtensionContext, emitUpdate: boolean): void {
      try {
        if (!isTopLevelSession(ctx)) {
          return;
        }
        const prov = readSessionProvenance(ctx)!;
        shuttingDown = false;
        latestCtx = ctx;
        currentSessionId = prov.id;
        currentCwd = typeof ctx.cwd === "string" && ctx.cwd ? ctx.cwd : process.cwd();
        currentTitle = resolveSessionTitle(pi, ctx);

        const owner = ownerRegistry.get(paneKey);
        if (owner && owner.manager === prov.manager) {
          owner.id = prov.id;
          if (prov.file) {
            owner.file = prov.file;
          }
        }

        if (emitUpdate && ws && ws.readyState === WebSocket.OPEN && isRegistered) {
          try {
            ws.send(
              JSON.stringify({
                type: "session_update",
                session_id: currentSessionId,
                cwd: currentCwd,
                ...(currentTitle !== undefined ? { title: currentTitle } : {}),
              }),
            );
            return;
          } catch {
            // fallback to reconnect if send fails
          }
        }

        if (!ws || ws.readyState === WebSocket.CLOSED) {
          void connect();
        }
      } catch {
        // ignore
      }
    }

    if (typeof pi.registerCommand === "function") {
      pi.registerCommand("live-push-id", {
        description: "Show Native Session ID and live-push Hub connection status",
        handler: (_args, ctx) => {
          try {
            const topLevel = isTopLevelSession(ctx, false);
            const prov = readSessionProvenance(ctx);
            const sessionId = prov?.id ?? (currentSessionId || "(none)");
            let status: string;
            if (!topLevel) {
              status = "excluded (subagent)";
            } else if (ws && ws.readyState === WebSocket.OPEN && isRegistered) {
              status = "connected";
            } else if (connecting || (ws && ws.readyState === WebSocket.CONNECTING)) {
              status = "connecting";
            } else {
              status = "disconnected";
            }
            const info = `live-push session_id: ${sessionId} | status: ${status} | hub: 127.0.0.1:${port}`;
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

    pi.on("session_start", (_event, ctx) => {
      syncSessionState(ctx, false);
    });

    pi.on("session_switch", (_event, ctx) => {
      syncSessionState(ctx, true);
    });

    pi.on("session_clear", (_event, ctx) => {
      syncSessionState(ctx, true);
    });

    pi.on("session_shutdown", (_event, ctx) => {
      try {
        if (ctx && !isTopLevelSession(ctx, false)) {
          return;
        }
      } catch {
        return;
      }
      shuttingDown = true;
      isRegistered = false;
      clearReconnectTimer();
      if (ws) {
        try {
          ws.close(1000, "session_shutdown");
        } catch {
          // ignore
        }
        ws = null;
      }
    });
  };
}

export default function (pi: OmpExtensionAPI): void {
  createLivePushExtension()(pi);
}
