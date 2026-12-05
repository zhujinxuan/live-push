export type HarnessKind = "omp" | "antigravity";

export type DeliveryMode = "auto" | "followUp" | "steer" | "aside";

export type WorkerRole = "omp-session" | "antigravity-worker";

export interface HealthzResponse {
  ok: true;
  service: "live-push-hub";
  version: string;
  pid: number;
  port: number;
}

export interface HubStateFile {
  pid: number;
  port: number;
  version: string;
  started_at: string;
}

export interface RuntimeManifest {
  bun_path?: string;
  hub_entry?: string;
  updated_at?: string;
}

export interface SessionSummary {
  harness: HarnessKind;
  session_id: string;
  cwd: string;
  workspace_paths: string[];
  title?: string;
  pid?: number;
  last_active_at: string;
}

export interface SendRequestPayload {
  session_id: string;
  harness?: HarnessKind;
  message: string;
  title?: string;
  images?: string[];
  deliver_as: DeliveryMode;
  timeout_ms: number;
}

export interface HubExtensionContext {
  getAntigravityWorker(): unknown | null;
  sendToWorker(ws: unknown, payload: Record<string, unknown>): boolean;
  logger: {
    info(event: string, meta?: Record<string, unknown>): void;
    warn(event: string, meta?: Record<string, unknown>): void;
    error(event: string, meta?: Record<string, unknown>): void;
  };
}

export interface HubExtensionHooks {
  onHttpRequest?(
    req: Request,
    url: URL,
    ctx: HubExtensionContext,
  ): Promise<Response | null> | Response | null;
  getExtraSessions?(): SessionSummary[];
  routeSend?(
    payload: SendRequestPayload,
    ctx: HubExtensionContext,
  ): Promise<Response | null>;
  onWorkerConnected?(role: WorkerRole, ws: unknown, meta: Record<string, unknown>): void;
  onWorkerDisconnected?(role: WorkerRole, ws: unknown): void;
  onWorkerMessage?(role: WorkerRole, msg: Record<string, unknown>, ws: unknown): void;
  onStop?(): void;
}

export interface HubOptions {
  homeDir?: string;
  host?: string;
  port?: number;
  heartbeatPingMs?: number;
  heartbeatTimeoutMs?: number;
  authTimeoutMs?: number;
  maxConnections?: number;
  maxLogBytes?: number;
  exitOnShutdown?: boolean;
  hooks?: HubExtensionHooks;
}
