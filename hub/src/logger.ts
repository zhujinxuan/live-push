import { appendFileSync, existsSync, mkdirSync, renameSync, statSync } from "node:fs";
import { getHubLogPath, getHubRotatedLogPath } from "./paths";

export const DEFAULT_MAX_LOG_BYTES = 1024 * 1024; // 1 MiB

const REDACTED_KEYS = new Set(["token", "message", "authorization", "secret"]);

function sanitizeMeta(meta?: Record<string, unknown>, secretToken?: string): Record<string, unknown> | undefined {
  if (!meta) {
    return undefined;
  }
  const out: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(meta)) {
    if (REDACTED_KEYS.has(key.toLowerCase())) {
      out[key] = "[REDACTED]";
      continue;
    }
    if (typeof value === "string" && secretToken && value.includes(secretToken)) {
      out[key] = value.replaceAll(secretToken, "[REDACTED]");
      continue;
    }
    out[key] = value;
  }
  return out;
}

export class HubLogger {
  private readonly logPath: string;
  private readonly rotatedPath: string;
  private readonly maxBytes: number;
  private readonly secretToken?: string;

  constructor(homeDir: string, options?: { maxBytes?: number; secretToken?: string }) {
    mkdirSync(homeDir, { recursive: true });
    this.logPath = getHubLogPath(homeDir);
    this.rotatedPath = getHubRotatedLogPath(homeDir);
    this.maxBytes = options?.maxBytes ?? DEFAULT_MAX_LOG_BYTES;
    this.secretToken = options?.secretToken;
  }

  info(event: string, meta?: Record<string, unknown>): void {
    this.write("info", event, meta);
  }

  warn(event: string, meta?: Record<string, unknown>): void {
    this.write("warn", event, meta);
  }

  error(event: string, meta?: Record<string, unknown>): void {
    this.write("error", event, meta);
  }

  private write(level: string, event: string, meta?: Record<string, unknown>): void {
    const safeMeta = sanitizeMeta(meta, this.secretToken);
    const entry = {
      ts: new Date().toISOString(),
      level,
      event,
      ...(safeMeta ? { meta: safeMeta } : {}),
    };
    let line = this.encode(entry);
    let incomingSize = Buffer.byteLength(line, "utf8");
    if (incomingSize > this.maxBytes) {
      line = this.encode({ ts: entry.ts, level, event });
      incomingSize = Buffer.byteLength(line, "utf8");
      if (incomingSize > this.maxBytes) {
        return;
      }
    }
    if (existsSync(this.logPath)) {
      const currentSize = statSync(this.logPath).size;
      if (currentSize + incomingSize > this.maxBytes) {
        renameSync(this.logPath, this.rotatedPath);
      }
    }

    appendFileSync(this.logPath, line, "utf8");
  }

  private encode(entry: Record<string, unknown>): string {
    const line = `${JSON.stringify(entry)}\n`;
    return this.secretToken ? line.replaceAll(this.secretToken, "[REDACTED]") : line;
  }
}
