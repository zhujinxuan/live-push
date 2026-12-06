import { afterEach, describe, expect, test } from "bun:test";
import {
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  renameSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir, userInfo } from "node:os";
import path from "node:path";

const REPO_ROOT = path.resolve(import.meta.dir, "..", "..");
const INSTALL_SCRIPT = path.join(REPO_ROOT, "scripts", "install.ps1");

function runIsolatedInstall(livePushHome: string, pluginsDir: string) {
  return Bun.spawnSync(
    [
      "powershell",
      "-NoProfile",
      "-ExecutionPolicy",
      "Bypass",
      "-File",
      INSTALL_SCRIPT,
      "-LivePushHome",
      livePushHome,
      "-AntigravityPluginsDir",
      pluginsDir,
      "-BunPath",
      Bun.which("bun") ?? process.execPath,
      "-SkipOmpLink",
    ],
    { cwd: REPO_ROOT, stdout: "pipe", stderr: "pipe" },
  );
}

const tempDirs: string[] = [];
const spawnedHubs: Array<{ homeDir: string; port: number }> = [];

function makeTempDir(prefix = "live-push-install-test-"): string {
  const dir = mkdtempSync(path.join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function reserveFreePort(): number {
  const s = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch() {
      return new Response("ok");
    },
  });
  const port = s.port!;
  s.stop(true);
  return port;
}

async function shutdownSpawnedHub(homeDir: string, port: number): Promise<void> {
  const tokenPath = path.join(homeDir, "token");
  if (existsSync(tokenPath)) {
    const token = readFileSync(tokenPath, "utf8").trim();
    try {
      await fetch(`http://127.0.0.1:${port}/internal/shutdown`, {
        method: "POST",
        headers: { Authorization: `Bearer ${token}` },
        signal: AbortSignal.timeout(1000),
      });
      await Bun.sleep(80);
    } catch {
      // fallback below
    }
  }
  const hubJsonPath = path.join(homeDir, "hub.json");
  if (existsSync(hubJsonPath)) {
    try {
      const state = JSON.parse(readFileSync(hubJsonPath, "utf8")) as { pid?: number };
      if (typeof state.pid === "number") {
        process.kill(state.pid);
      }
    } catch {
      // ignore if already dead
    }
  }
}

afterEach(async () => {
  while (spawnedHubs.length > 0) {
    const target = spawnedHubs.pop()!;
    await shutdownSpawnedHub(target.homeDir, target.port);
  }
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    rmSync(dir, { recursive: true, force: true });
  }
});

describe("scripts/install.ps1", () => {
  test("wires both plugins, writes BOM-free runtime.json, and only prints the manual sidecar instruction", () => {
    const sandbox = makeTempDir();
    const livePushHome = path.join(sandbox, "live-push-home");
    const geminiConfigDir = path.join(sandbox, "gemini-config");
    const pluginsDir = path.join(geminiConfigDir, "plugins");
    mkdirSync(geminiConfigDir, { recursive: true });

    // Create a fake omp shim (.cmd) that logs its arguments
    const shimDir = path.join(sandbox, "bin");
    mkdirSync(shimDir, { recursive: true });
    const ompLogPath = path.join(sandbox, "omp-invocations.log");
    const fakeOmpPath = path.join(shimDir, "fake-omp.cmd");
    writeFileSync(
      fakeOmpPath,
      `@echo off\r\necho %*>> "${ompLogPath}"\r\nexit /b 0\r\n`,
      "utf8",
    );

    const bunExe = Bun.which("bun") ?? process.execPath;

    const proc = Bun.spawnSync(
      [
        "powershell",
        "-NoProfile",
        "-ExecutionPolicy",
        "Bypass",
        "-File",
        INSTALL_SCRIPT,
        "-LivePushHome",
        livePushHome,
        "-OmpCmd",
        fakeOmpPath,
        "-AntigravityPluginsDir",
        pluginsDir,
        "-BunPath",
        bunExe,
      ],
      {
        cwd: REPO_ROOT,
        stdout: "pipe",
        stderr: "pipe",
      },
    );

    const stdout = proc.stdout.toString("utf8");
    const stderr = proc.stderr.toString("utf8");
    expect(stderr).toBe("");
    expect(proc.exitCode).toBe(0);

    // 1. Fake omp shim received `plugin link <repo>/omp-plugin`
    expect(existsSync(ompLogPath)).toBe(true);
    const ompArgs = readFileSync(ompLogPath, "utf8").trim();
    const expectedOmpPluginDir = path.join(REPO_ROOT, "omp-plugin");
    expect(ompArgs).toContain("plugin link");
    expect(ompArgs.toLowerCase()).toContain(expectedOmpPluginDir.toLowerCase());

    // 2. Antigravity plugin installed as a real directory into <pluginsDir>/live-push (without test/)
    const installedPluginDir = path.join(pluginsDir, "live-push");
    expect(existsSync(installedPluginDir)).toBe(true);
    expect(existsSync(path.join(installedPluginDir, "plugin.json"))).toBe(true);
    expect(existsSync(path.join(installedPluginDir, "hooks.json"))).toBe(true);
    expect(existsSync(path.join(installedPluginDir, "hub-port.mjs"))).toBe(true);
    expect(existsSync(path.join(installedPluginDir, "hooks", "announce.mjs"))).toBe(true);
    expect(existsSync(path.join(installedPluginDir, "sidecars", "bridge", "sidecar.json"))).toBe(true);
    expect(existsSync(path.join(installedPluginDir, "sidecars", "bridge", "main.mjs"))).toBe(true);
    expect(existsSync(path.join(installedPluginDir, "skills", "live-push-id", "SKILL.md"))).toBe(true);
    expect(existsSync(path.join(installedPluginDir, ".live-push-managed.json"))).toBe(true);
    expect(existsSync(path.join(installedPluginDir, "test"))).toBe(false);
    const stat = lstatSync(installedPluginDir);
    expect(stat.isDirectory()).toBe(true);
    expect(stat.isSymbolicLink()).toBe(false);

    // 3. runtime.json written without UTF-8 BOM and with valid absolute bun_path & hub_entry
    const runtimePath = path.join(livePushHome, "runtime.json");
    expect(existsSync(runtimePath)).toBe(true);
    const rawBytes = readFileSync(runtimePath);
    expect(rawBytes.subarray(0, 3).equals(Buffer.from([0xef, 0xbb, 0xbf]))).toBe(false);
    const runtime = JSON.parse(rawBytes.toString("utf8")) as {
      bun_path: string;
      hub_entry: string;
      updated_at: string;
    };
    expect(path.isAbsolute(runtime.bun_path)).toBe(true);
    expect(runtime.bun_path.toLowerCase()).toBe(path.resolve(bunExe).toLowerCase());
    expect(path.isAbsolute(runtime.hub_entry)).toBe(true);
    expect(runtime.hub_entry.toLowerCase()).toBe(
      path.resolve(REPO_ROOT, "hub", "src", "server.ts").toLowerCase(),
    );
    expect(Number.isNaN(Date.parse(runtime.updated_at))).toBe(false);

    // 4. Printed instruction includes sidecars["live-push/bridge"].enabled = true
    expect(stdout).toContain('sidecars["live-push/bridge"].enabled = true');
    expect(stdout).toContain("config.json");

    // Installation only creates the plugins directory in this sandbox.
    expect(readdirSync(geminiConfigDir)).toEqual(["plugins"]);
  });

  test("restricts an existing token to the current user and handles idempotent re-install safely", () => {
    const sandbox = makeTempDir();
    const livePushHome = path.join(sandbox, "live-push-home");
    const pluginsDir = path.join(sandbox, "gemini-config", "plugins");
    mkdirSync(livePushHome, { recursive: true });

    // Grant both a broad group and a foreign account on top of the inherited ACL.
    const tokenPath = path.join(livePushHome, "token");
    writeFileSync(tokenPath, "deadbeef".repeat(8) + "\n", "utf8");
    const grant = Bun.spawnSync(
      ["icacls", tokenPath, "/grant", "*S-1-1-0:(R)", "*S-1-5-19:(R)"],
      { stdout: "pipe", stderr: "pipe" },
    );
    expect(grant.exitCode).toBe(0);

    const bunExe = Bun.which("bun") ?? process.execPath;

    // First run via env overrides + -SkipOmpLink
    const first = Bun.spawnSync(
      [
        "powershell",
        "-NoProfile",
        "-ExecutionPolicy",
        "Bypass",
        "-File",
        INSTALL_SCRIPT,
        "-SkipOmpLink",
      ],
      {
        cwd: REPO_ROOT,
        env: {
          ...process.env,
          LIVE_PUSH_HOME: livePushHome,
          LIVE_PUSH_ANTIGRAVITY_PLUGINS_DIR: pluginsDir,
          LIVE_PUSH_BUN: bunExe,
        },
        stdout: "pipe",
        stderr: "pipe",
      },
    );
    expect(first.stderr.toString("utf8")).toBe("");
    expect(first.exitCode).toBe(0);

    const aclProc = Bun.spawnSync(
      [
        "powershell", "-NoProfile", "-Command",
        `
          $acl = Get-Acl -LiteralPath $env:TEST_TOKEN_PATH -ErrorAction Stop
          $rules = $acl.GetAccessRules($true, $true, [System.Security.Principal.SecurityIdentifier])
          $sid = [System.Security.Principal.WindowsIdentity]::GetCurrent().User
          $expected = [System.Security.AccessControl.FileSystemRights]"Read, Write, Synchronize"
          [pscustomobject]@{
            protected = $acl.AreAccessRulesProtected
            ruleCount = $rules.Count
            currentUserReadWrite = ($rules[0].IdentityReference -eq $sid -and
              $rules[0].AccessControlType -eq "Allow" -and $rules[0].FileSystemRights -eq $expected)
          } | ConvertTo-Json -Compress
        `,
      ],
      { env: { ...process.env, TEST_TOKEN_PATH: tokenPath }, stdout: "pipe", stderr: "pipe" },
    );
    expect(aclProc.stderr.toString("utf8")).toBe("");
    expect(aclProc.exitCode).toBe(0);
    expect(JSON.parse(aclProc.stdout.toString("utf8"))).toEqual({
      protected: true,
      ruleCount: 1,
      currentUserReadWrite: true,
    });

    // Re-run install.ps1 idempotently when managed directory already exists
    const second = runIsolatedInstall(livePushHome, pluginsDir);
    expect(second.stderr.toString("utf8")).toBe("");
    expect(second.exitCode).toBe(0);

    // Source plugin files remain intact and destination remains installed as a real directory
    expect(existsSync(path.join(REPO_ROOT, "antigravity-plugin", "plugin.json"))).toBe(true);
    expect(existsSync(path.join(pluginsDir, "live-push", "plugin.json"))).toBe(true);
    expect(lstatSync(path.join(pluginsDir, "live-push")).isSymbolicLink()).toBe(false);
  });

  test.each(["dangling", "live"] as const)(
    "replaces a %s Windows junction without removing its target contents",
    (state) => {
      const sandbox = makeTempDir();
      const livePushHome = path.join(sandbox, "live-push-home");
      const pluginsDir = path.join(sandbox, "plugins");
      mkdirSync(pluginsDir);

      const oldTargetDir = path.join(sandbox, "old-plugin");
      const installedPluginDir = path.join(pluginsDir, "live-push");
      mkdirSync(oldTargetDir);
      writeFileSync(path.join(oldTargetDir, "keep.txt"), "old target contents");
      symlinkSync(oldTargetDir, installedPluginDir, "junction");

      const preservedDir = state === "dangling" ? path.join(sandbox, "moved-plugin") : oldTargetDir;
      if (state === "dangling") {
        renameSync(oldTargetDir, preservedDir);
        expect(existsSync(installedPluginDir)).toBe(false);
      }

      const proc = runIsolatedInstall(livePushHome, pluginsDir);

      expect(proc.stderr.toString("utf8")).toBe("");
      expect(proc.exitCode).toBe(0);
      expect(existsSync(path.join(installedPluginDir, "plugin.json"))).toBe(true);
      expect(lstatSync(installedPluginDir).isDirectory()).toBe(true);
      expect(lstatSync(installedPluginDir).isSymbolicLink()).toBe(false);
      expect(readFileSync(path.join(preservedDir, "keep.txt"), "utf8")).toBe("old target contents");
    },
  );

  test.each(["directory", "file"] as const)(
    "refuses to overwrite an unowned plugin %s before writing runtime state",
    (kind) => {
      const sandbox = makeTempDir();
      const livePushHome = path.join(sandbox, "live-push-home");
      const pluginsDir = path.join(sandbox, "plugins");
      const installedPluginDir = path.join(pluginsDir, "live-push");
      mkdirSync(pluginsDir);

      const contentsPath =
        kind === "directory" ? path.join(installedPluginDir, "keep.txt") : installedPluginDir;
      if (kind === "directory") mkdirSync(installedPluginDir);
      writeFileSync(contentsPath, "unowned contents");

      const proc = runIsolatedInstall(livePushHome, pluginsDir);

      expect(proc.exitCode).not.toBe(0);
      expect(proc.stderr.toString("utf8")).toContain("Move it aside");
      expect(readFileSync(contentsPath, "utf8")).toBe("unowned contents");
      expect(existsSync(livePushHome)).toBe(false);
    },
  );

  test("ensureHub resolves bun_path and hub_entry from install.ps1 runtime.json even with a stripped PATH", async () => {
    const sandbox = makeTempDir();
    const livePushHome = path.join(sandbox, "live-push-home");
    const pluginsDir = path.join(sandbox, "gemini-config", "plugins");
    const bunExe = Bun.which("bun") ?? process.execPath;

    const installProc = Bun.spawnSync(
      [
        "powershell",
        "-NoProfile",
        "-ExecutionPolicy",
        "Bypass",
        "-File",
        INSTALL_SCRIPT,
        "-LivePushHome",
        livePushHome,
        "-AntigravityPluginsDir",
        pluginsDir,
        "-BunPath",
        bunExe,
        "-SkipOmpLink",
      ],
      {
        cwd: REPO_ROOT,
        stdout: "pipe",
        stderr: "pipe",
      },
    );
    expect(installProc.exitCode).toBe(0);

    const port = reserveFreePort();
    spawnedHubs.push({ homeDir: livePushHome, port });

    // Run ensureHub() in a child Bun process with PATH stripped (no bun on PATH) and no LIVE_PUSH_BUN/HUB_ENTRY
    const ensureUrl = new URL("../../hub/src/ensure-hub.ts", import.meta.url).href;
    const probeScript = [
      `import { ensureHub, resolveRuntime } from ${JSON.stringify(ensureUrl)};`,
      `const rt = resolveRuntime({ homeDir: ${JSON.stringify(livePushHome)} });`,
      `const res = await ensureHub({ homeDir: ${JSON.stringify(livePushHome)}, port: ${port} });`,
      `console.log(JSON.stringify({ rt, res }));`,
    ].join("\n");

    const strippedEnv: Record<string, string> = {
      SystemRoot: process.env.SystemRoot ?? "C:\\Windows",
      WINDIR: process.env.WINDIR ?? "C:\\Windows",
      TEMP: process.env.TEMP ?? tmpdir(),
      TMP: process.env.TMP ?? tmpdir(),
      USERPROFILE: sandbox,
      USERNAME: process.env.USERNAME ?? userInfo().username,
      PATH: "C:\\Windows\\System32",
      LIVE_PUSH_HOME: livePushHome,
      LIVE_PUSH_PORT: String(port),
    };

    const child = Bun.spawn([bunExe, "-e", probeScript], {
      cwd: sandbox,
      env: strippedEnv,
      stdout: "pipe",
      stderr: "pipe",
    });

    const exitCode = await child.exited;
    const stdout = await new Response(child.stdout).text();
    const stderr = await new Response(child.stderr).text();
    expect(stderr).toBe("");
    expect(exitCode).toBe(0);

    const parsed = JSON.parse(stdout.trim()) as {
      rt: { bunPath: string; hubEntry: string };
      res: { ok: boolean; started: boolean; health: { service: string; port: number; pid: number } };
    };
    expect(parsed.rt.bunPath.toLowerCase()).toBe(path.resolve(bunExe).toLowerCase());
    expect(parsed.rt.hubEntry.toLowerCase()).toBe(
      path.resolve(REPO_ROOT, "hub", "src", "server.ts").toLowerCase(),
    );
    expect(parsed.res.ok).toBe(true);
    expect(parsed.res.started).toBe(true);
    expect(parsed.res.health.service).toBe("live-push-hub");
    expect(parsed.res.health.port).toBe(port);
  });
});
