import { randomBytes, timingSafeEqual } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { userInfo } from "node:os";
import { getTokenPath } from "./paths";

export function lockTokenPermissions(tokenPath: string): void {
  if (process.platform === "win32") {
    const username = userInfo().username;
    const proc = Bun.spawnSync(
      ["icacls", tokenPath, "/inheritance:r", "/grant:r", `${username}:(R,W)`],
      { stdout: "pipe", stderr: "pipe" },
    );
    if (proc.exitCode !== 0) {
      const stderr = proc.stderr.toString("utf8").trim();
      const stdout = proc.stdout.toString("utf8").trim();
      throw new Error(`icacls failed (${proc.exitCode}): ${stderr || stdout}`);
    }
    return;
  }

  chmodSync(tokenPath, 0o600);
}

export function ensureToken(homeDir: string): string {
  mkdirSync(homeDir, { recursive: true });
  const tokenPath = getTokenPath(homeDir);

  if (existsSync(tokenPath)) {
    const existing = readFileSync(tokenPath, "utf8").trim();
    if (existing.length > 0) {
      lockTokenPermissions(tokenPath);
      return existing;
    }
  }

  const token = randomBytes(32).toString("hex");
  writeFileSync(tokenPath, `${token}\n`, { encoding: "utf8", mode: 0o600 });
  lockTokenPermissions(tokenPath);
  return token;
}

export function readToken(homeDir: string): string | null {
  const tokenPath = getTokenPath(homeDir);
  if (!existsSync(tokenPath)) {
    return null;
  }
  const value = readFileSync(tokenPath, "utf8").trim();
  return value.length > 0 ? value : null;
}

export function extractBearerToken(req: Request): string | null {
  const auth = req.headers.get("authorization");
  if (!auth) {
    return null;
  }
  const match = /^Bearer\s+(\S+)$/i.exec(auth.trim());
  return match ? match[1] : null;
}

export function isTokenMatch(provided: string | null | undefined, expected: string): boolean {
  if (!provided) {
    return false;
  }
  const a = Buffer.from(provided, "utf8");
  const b = Buffer.from(expected, "utf8");
  if (a.length !== b.length) {
    return false;
  }
  return timingSafeEqual(a, b);
}
