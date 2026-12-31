/**
 * Milestone D1 Gate 1 & Gate 3 OS-level primitives:
 * - Cross-platform exclusive `session.lock` holder compatible with Minecraft Java `DirectoryLock`
 *   (Windows: .NET `FileStream(OpenOrCreate, ReadWrite, FileShare.None)` + `Lock(0, Int64.MaxValue)`;
 *    POSIX: `fcntl.lockf(fd, LOCK_EX | LOCK_NB)` — matching OpenJDK `FileChannel.tryLock()`!).
 * - Zero `Add-Type` / `csc.exe` compilation on Windows: uses built-in .NET
 *   `[System.IO.File]::Replace($tmp, $target, $sameVolBackup, $true)` (`ReplaceFileW` with
 *   `REPLACEFILE_IGNORE_MERGE_ERRORS`), passing ALL paths via env/base64 JSON (zero shell escaping).
 * - Guaranteed zombie-free release: parent Node crash closes stdin -> child hits EOF -> `finally`
 *   unlocks & closes handle immediately without deleting `session.lock` (exact MC vanilla semantics).
 */

import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import readline from "node:readline";

export class WorldLockBusyError extends Error {
  readonly code = "WORLD_IN_USE_BY_MINECRAFT" as const;
  constructor(worldDir: string, detail?: string) {
    super(
      `WORLD_IN_USE_BY_MINECRAFT: Cannot acquire exclusive session.lock for "${worldDir}"${detail ? ` (${detail})` : ""}. Close Minecraft (or any server/editor holding this world) before running D1 write-back.`,
    );
    this.name = "WorldLockBusyError";
  }
}

export interface WorldSessionLockHandle {
  readonly worldDir: string;
  readonly sessionLockPath: string;
  readonly released: boolean;
  /**
   * Atomically replaces an existing `targetPath` with `tmpPath` using OS-native same-volume
   * replacement (Windows `[System.IO.File]::Replace` -> `ReplaceFileW`; POSIX `os.replace` + dir fsync).
   */
  replaceFileAtomic(tmpPath: string, targetPath: string, sameVolBackupPath: string): Promise<void>;
  /** Releases OS file lock cleanly without deleting `session.lock`. Idempotent. */
  release(): Promise<void>;
}

/** Writes bytes and flushes OS buffers via `fs.fsyncSync` before closing fd. */
export function writeAndFsyncBytes(filePath: string, bytes: Uint8Array): void {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  const fd = fs.openSync(filePath, "w");
  try {
    let offset = 0;
    while (offset < bytes.byteLength) {
      const written = fs.writeSync(fd, bytes, offset, bytes.byteLength - offset);
      if (written <= 0) {
        throw new Error(`Short write while flushing ${filePath}`);
      }
      offset += written;
    }
    fs.fsyncSync(fd);
  } finally {
    fs.closeSync(fd);
  }
}

/** Writes UTF-8 JSON via sibling temp file + `fsyncSync` + rename for crash-safe journal persistence. */
export function writeJsonAtomicFsync(filePath: string, value: unknown): void {
  const dir = path.dirname(filePath);
  fs.mkdirSync(dir, { recursive: true });
  const tmp = `${filePath}.jtmp_${process.pid}_${Date.now().toString(36)}`;
  const bytes = new TextEncoder().encode(`${JSON.stringify(value, null, 2)}\n`);
  try {
    writeAndFsyncBytes(tmp, bytes);
    fs.renameSync(tmp, filePath);
  } catch (err) {
    try {
      fs.rmSync(tmp, { force: true });
    } catch {
      // ignore cleanup error
    }
    throw err;
  }
}

const WIN32_LOCK_HELPER_SCRIPT = [
  "[Console]::InputEncoding = [System.Text.Encoding]::UTF8",
  "[Console]::OutputEncoding = [System.Text.Encoding]::UTF8",
  "$ErrorActionPreference = 'Stop'",
  "$lockPath = $env:RENOBLOCK_LOCK_PATH",
  "$fs = $null",
  "$locked = $false",
  "try {",
  "  $fs = New-Object System.IO.FileStream($lockPath, [System.IO.FileMode]::OpenOrCreate, [System.IO.FileAccess]::ReadWrite, [System.IO.FileShare]::None)",
  "  $fs.Lock(0, [Int64]::MaxValue)",
  "  $locked = $true",
  "  $snowman = [byte[]]@(0xE2, 0x98, 0x83)",
  "  $fs.Seek(0, [System.IO.SeekOrigin]::Begin) | Out-Null",
  "  $fs.Write($snowman, 0, 3)",
  "  $fs.SetLength(3)",
  "  $fs.Flush($true)",
  "  [Console]::Out.WriteLine('RB_LOCKED')",
  "  [Console]::Out.Flush()",
  "} catch {",
  "  $msg = ($_.Exception.Message -replace '[\\r\\n]+', ' ')",
  "  [Console]::Out.WriteLine('RB_LOCK_BUSY:' + $msg)",
  "  [Console]::Out.Flush()",
  "  if ($fs -ne $null) { try { $fs.Dispose() } catch {} }",
  "  exit 2",
  "}",
  "try {",
  "  while ($true) {",
  "    $line = [Console]::In.ReadLine()",
  "    if ($null -eq $line -or $line -eq 'UNLOCK') { break }",
  "    if ($line.StartsWith('REPLACE_B64 ')) {",
  "      $b64 = $line.Substring(12).Trim()",
  "      try {",
  "        $jsonStr = [System.Text.Encoding]::UTF8.GetString([System.Convert]::FromBase64String($b64))",
  "        $req = ConvertFrom-Json -InputObject $jsonStr",
  "        $tmp = [string]$req.tmpPath",
  "        $dst = [string]$req.targetPath",
  "        $bak = [string]$req.sameVolBackupPath",
  "        $done = $false",
  "        $lastErr = $null",
  "        for ($attempt = 0; $attempt -lt 6; $attempt++) {",
  "          try {",
  "            [System.IO.File]::Replace($tmp, $dst, $bak, $true)",
  "            $done = $true",
  "            break",
  "          } catch {",
  "            $lastErr = $_.Exception",
  "            $hr = $lastErr.HResult",
  "            $winCode = ($hr -band 0xFFFF)",
  "            # Retry short transient AV/indexer sharing/access errors (5/32) ONLY; NEVER blindly retry 1176!",
  "            if (($winCode -eq 5 -or $winCode -eq 32) -and $attempt -lt 5) {",
  "              Start-Sleep -Milliseconds (50 * ($attempt + 1))",
  "              continue",
  "            }",
  "            throw",
  "          }",
  "        }",
  "        if ($done) {",
  "          [Console]::Out.WriteLine('RB_REPLACE_OK')",
  "          [Console]::Out.Flush()",
  "        } else {",
  "          throw $lastErr",
  "        }",
  "      } catch {",
  "        $ex = $_.Exception",
  "        $hr = $ex.HResult",
  "        $winCode = ($hr -band 0xFFFF)",
  "        $msg = ($ex.Message -replace '[\\r\\n]+', ' ')",
  "        [Console]::Out.WriteLine(('RB_REPLACE_ERR:{0}:{1}' -f $winCode, $msg))",
  "        [Console]::Out.Flush()",
  "      }",
  "    }",
  "  }",
  "} finally {",
  "  if ($fs -ne $null) {",
  "    if ($locked) { try { $fs.Unlock(0, [Int64]::MaxValue) } catch {} }",
  "    try { $fs.Dispose() } catch {}",
  "  }",
  "}",
].join("\n");

const POSIX_LOCK_HELPER_SCRIPT = `
import base64, fcntl, json, os, sys

lock_path = os.environ["RENOBLOCK_LOCK_PATH"]
fd = None
try:
    fd = os.open(lock_path, os.O_RDWR | os.O_CREAT, 0o644)
    fcntl.lockf(fd, fcntl.LOCK_EX | fcntl.LOCK_NB)
    os.lseek(fd, 0, os.SEEK_SET)
    os.write(fd, b"\\xe2\\x98\\x83")
    os.ftruncate(fd, 3)
    os.fsync(fd)
    sys.stdout.write("RB_LOCKED\\n")
    sys.stdout.flush()
except OSError as exc:
    sys.stdout.write(f"RB_LOCK_BUSY:{exc}\\n")
    sys.stdout.flush()
    if fd is not None:
        try:
            os.close(fd)
        except OSError:
            pass
    sys.exit(2)

try:
    for raw_line in sys.stdin:
        line = raw_line.strip()
        if not line or line == "UNLOCK":
            break
        if line.startswith("REPLACE_B64 "):
            try:
                req = json.loads(base64.b64decode(line[12:]).decode("utf-8"))
                tmp_path = req["tmpPath"]
                dst_path = req["targetPath"]
                os.replace(tmp_path, dst_path)
                dir_fd = os.open(os.path.dirname(dst_path), os.O_RDONLY)
                try:
                    os.fsync(dir_fd)
                finally:
                    os.close(dir_fd)
                sys.stdout.write("RB_REPLACE_OK\\n")
                sys.stdout.flush()
            except Exception as exc:
                msg = str(exc).replace("\\n", " ").replace("\\r", " ")
                sys.stdout.write(f"RB_REPLACE_ERR:0:{msg}\\n")
                sys.stdout.flush()
finally:
    if fd is not None:
        try:
            os.close(fd)
        except OSError:
            pass
`;

/**
 * Acquires a real OS-level exclusive lock on `<worldDir>/session.lock` compatible with
 * Minecraft Java `DirectoryLock` and holds it until `handle.release()` is called (or parent exits).
 */
export async function acquireWorldSessionLock(
  worldDir: string,
  opts: { readonly acquireTimeoutMs?: number } = {},
): Promise<WorldSessionLockHandle> {
  const resolvedWorldDir = path.resolve(worldDir);
  if (!fs.existsSync(resolvedWorldDir) || !fs.statSync(resolvedWorldDir).isDirectory()) {
    throw new Error(`WORLD_DIR_MISSING: World directory does not exist: ${resolvedWorldDir}`);
  }
  const sessionLockPath = path.join(resolvedWorldDir, "session.lock");
  if (fs.existsSync(sessionLockPath)) {
    const lst = fs.lstatSync(sessionLockPath);
    if (!lst.isFile() || lst.isSymbolicLink()) {
      throw new Error(`SESSION_LOCK_UNSAFE_FILE: session.lock is not a regular file (${sessionLockPath})`);
    }
  }

  const acquireTimeoutMs = opts.acquireTimeoutMs ?? 15_000;
  const childEnv = { ...process.env, RENOBLOCK_LOCK_PATH: sessionLockPath };

  let child: ChildProcessWithoutNullStreams;
  if (process.platform === "win32") {
    const encodedScript = Buffer.from(WIN32_LOCK_HELPER_SCRIPT, "utf16le").toString("base64");
    child = spawn(
      "powershell.exe",
      ["-NoProfile", "-NonInteractive", "-EncodedCommand", encodedScript],
      {
        stdio: ["pipe", "pipe", "pipe"],
        windowsHide: true,
        env: childEnv,
      },
    );
  } else {
    child = spawn("python3", ["-u", "-c", POSIX_LOCK_HELPER_SCRIPT], {
      stdio: ["pipe", "pipe", "pipe"],
      env: childEnv,
    });
  }

  let stderrBuf = "";
  child.stderr.on("data", (chunk: Buffer) => {
    stderrBuf += chunk.toString("utf8");
    if (stderrBuf.length > 4096) stderrBuf = stderrBuf.slice(-4096);
  });

  const rl = readline.createInterface({ input: child.stdout, crlfDelay: Infinity });
  const pendingWaiters: Array<{
    resolve: (line: string) => void;
    reject: (err: Error) => void;
  }> = [];
  const bufferedLines: string[] = [];
  let childExited = false;
  let exitReason = "";

  rl.on("line", (line) => {
    const trimmed = line.trim();
    if (!trimmed) return;
    const waiter = pendingWaiters.shift();
    if (waiter) {
      waiter.resolve(trimmed);
    } else {
      bufferedLines.push(trimmed);
    }
  });

  child.on("error", (err) => {
    childExited = true;
    exitReason = err.message;
    while (pendingWaiters.length > 0) {
      pendingWaiters.shift()!.reject(err);
    }
  });

  child.on("exit", (code, signal) => {
    childExited = true;
    exitReason = `code=${String(code)}, signal=${String(signal)}${stderrBuf ? `, stderr=${stderrBuf.trim()}` : ""}`;
    while (pendingWaiters.length > 0) {
      pendingWaiters.shift()!.reject(new Error(`World lock helper exited prematurely (${exitReason})`));
    }
  });

  const readNextLine = (timeoutMs: number): Promise<string> => {
    if (bufferedLines.length > 0) {
      return Promise.resolve(bufferedLines.shift()!);
    }
    if (childExited) {
      return Promise.reject(new Error(`World lock helper exited (${exitReason})`));
    }
    return new Promise<string>((resolve, reject) => {
      const timer = setTimeout(() => {
        const idx = pendingWaiters.indexOf(entry);
        if (idx >= 0) pendingWaiters.splice(idx, 1);
        reject(new Error(`Timed out after ${timeoutMs}ms waiting for world lock helper`));
      }, timeoutMs);
      const entry = {
        resolve: (line: string) => {
          clearTimeout(timer);
          resolve(line);
        },
        reject: (err: Error) => {
          clearTimeout(timer);
          reject(err);
        },
      };
      pendingWaiters.push(entry);
    });
  };

  let firstLine: string;
  try {
    firstLine = await readNextLine(acquireTimeoutMs);
  } catch (err) {
    try {
      child.kill();
    } catch {
      // ignore
    }
    rl.close();
    throw err;
  }

  if (firstLine.startsWith("RB_LOCK_BUSY:")) {
    const detail = firstLine.slice("RB_LOCK_BUSY:".length).trim();
    rl.close();
    try {
      child.kill();
    } catch {
      // ignore
    }
    throw new WorldLockBusyError(resolvedWorldDir, detail);
  }
  if (firstLine !== "RB_LOCKED") {
    rl.close();
    try {
      child.kill();
    } catch {
      // ignore
    }
    throw new Error(`Unexpected response from world lock helper: "${firstLine}" (${stderrBuf.trim()})`);
  }

  let isReleased = false;
  let opQueue: Promise<void> = Promise.resolve();

  const handle: WorldSessionLockHandle = {
    worldDir: resolvedWorldDir,
    sessionLockPath,
    get released() {
      return isReleased;
    },
    async replaceFileAtomic(tmpPath: string, targetPath: string, sameVolBackupPath: string): Promise<void> {
      if (isReleased || childExited) {
        throw new Error("WORLD_LOCK_NOT_HELD: Cannot invoke replaceFileAtomic after lock release.");
      }
      const run = async (): Promise<void> => {
        const payloadB64 = Buffer.from(
          JSON.stringify({
            tmpPath: path.resolve(tmpPath),
            targetPath: path.resolve(targetPath),
            sameVolBackupPath: path.resolve(sameVolBackupPath),
          }),
          "utf8",
        ).toString("base64");
        child.stdin.write(`REPLACE_B64 ${payloadB64}\n`);
        const reply = await readNextLine(30_000);
        if (reply === "RB_REPLACE_OK") return;
        if (reply.startsWith("RB_REPLACE_ERR:")) {
          throw new Error(`ATOMIC_REPLACE_FAILED:${reply.slice("RB_REPLACE_ERR:".length)}`);
        }
        throw new Error(`ATOMIC_REPLACE_UNEXPECTED_REPLY:${reply}`);
      };
      const next = opQueue.then(run, run);
      opQueue = next.catch(() => {});
      return next;
    },
    async release(): Promise<void> {
      if (isReleased) return;
      isReleased = true;
      await opQueue.catch(() => {});
      if (!childExited) {
        await new Promise<void>((resolve) => {
          const timer = setTimeout(() => {
            try {
              child.kill();
            } catch {
              // ignore
            }
            resolve();
          }, 5_000);
          child.once("exit", () => {
            clearTimeout(timer);
            resolve();
          });
          try {
            child.stdin.write("UNLOCK\n");
            child.stdin.end();
          } catch {
            try {
              child.kill();
            } catch {
              // ignore
            }
          }
        });
      }
      rl.close();
    },
  };

  return handle;
}
