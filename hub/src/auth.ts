import { randomBytes, timingSafeEqual } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { getTokenPath } from "./paths";

function lockTokenPermissions(tokenPath: string, fresh: boolean): void {
  if (process.platform === "win32") {
    const system32 = path.join(process.env.SystemRoot ?? "C:\\Windows", "System32");
    let command: string[];
    if (fresh) {
      const identity = Bun.spawnSync([path.join(system32, "whoami.exe"), "/user", "/fo", "csv", "/nh"]);
      const sid = /"(S-\d+(?:-\d+)+)"\s*$/i.exec(identity.stdout.toString("utf8"))?.[1];
      if (identity.exitCode !== 0 || !sid) {
        throw new Error("Could not resolve the current Windows user SID");
      }
      command = [path.join(system32, "icacls.exe"), tokenPath, "/inheritance:r", "/grant:r", `*${sid}:(R,W)`];
    } else {
      const helper = path.resolve(import.meta.dir, "../../scripts/set-private-token-acl.ps1");
      command = [
        path.join(system32, "WindowsPowerShell", "v1.0", "powershell.exe"),
        "-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass",
        "-File", helper, "-TokenPath", tokenPath,
      ];
    }
    const proc = Bun.spawnSync(command, { stdout: "pipe", stderr: "pipe" });
    if (proc.exitCode !== 0) {
      const stderr = proc.stderr.toString("utf8").trim();
      const stdout = proc.stdout.toString("utf8").trim();
      throw new Error(`${command[0]} failed (${proc.exitCode}): ${stderr || stdout}`);
    }
    return;
  }

  chmodSync(tokenPath, 0o600);
}

export function ensureToken(homeDir: string): string {
  mkdirSync(homeDir, { recursive: true });
  const tokenPath = getTokenPath(homeDir);

  const fresh = !existsSync(tokenPath);
  if (fresh) {
    // The file must be private before any credential bytes are written.
    writeFileSync(tokenPath, "", { flag: "wx", mode: 0o600 });
  }
  lockTokenPermissions(tokenPath, fresh);
  if (!fresh) {
    const existing = readFileSync(tokenPath, "utf8").trim();
    if (existing.length > 0) {
      return existing;
    }
  }

  const token = randomBytes(32).toString("hex");
  writeFileSync(tokenPath, `${token}\n`, "utf8");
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
