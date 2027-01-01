/**
 * Milestone D1 Gate 1 & Gate 3 OS-level primitives (hardened for P0-01 & P1-12):
 * - Cross-platform exclusive `session.lock` holder compatible with Minecraft Java `DirectoryLock`
 *   (Windows: .NET `FileStream(OpenOrCreate, ReadWrite, FileShare.None)` + `Lock(0, Int64.MaxValue)`;
 *    POSIX: `fcntl.lockf(fd, LOCK_EX | LOCK_NB)` — matching OpenJDK `FileChannel.tryLock()`!).
 * - Zero `Add-Type` / `csc.exe` compilation on Windows: uses built-in .NET
 *   `[System.IO.File]::Replace($tmp, $target, $sameVolBackup, $true)` (`ReplaceFileW` with
 *   `REPLACEFILE_IGNORE_MERGE_ERRORS`), passing ALL paths via env/base64 JSON (zero shell escaping).
 * - Symlink/junction realpath containment + pre-write hardlink (`nlink === 1`) verification under
 *   exclusive lock BEFORE writing or truncating the 3-byte MC UTF-8 snowman (`0xE2 0x98 0x83`).
 * - Real inner Win32 error extraction (walking `InnerException` instead of outer wrapper 5377),
 *   distinct permission-denied vs lock-busy errors, per-op `opId` correlation, `stdin` error guard,
 *   frozen-handle protection on timeout, and POSIX parent-directory `fsync`.
 */

import crypto from "node:crypto";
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

export class WorldLockPermissionError extends Error {
  readonly code = "SESSION_LOCK_PERMISSION_DENIED" as const;
  constructor(worldDir: string, detail?: string) {
    super(
      `SESSION_LOCK_PERMISSION_DENIED: Permission or read-only error opening session.lock for "${worldDir}"${detail ? ` (${detail})` : ""}. Check file permissions / read-only attribute instead of assuming Minecraft is open.`,
    );
    this.name = "WorldLockPermissionError";
  }
}

export interface WorldSessionLockHandle {
  readonly worldDir: string;
  readonly realWorldDir: string;
  readonly sessionLockPath: string;
  readonly released: boolean;
  readonly frozen: boolean;
  /**
   * Atomically replaces an existing `targetPath` with `tmpPath` using OS-native same-volume
   * replacement (Windows `[System.IO.File]::Replace` -> `ReplaceFileW`; POSIX hardlink backup + `os.replace` + dir fsync).
   */
  replaceFileAtomic(tmpPath: string, targetPath: string, sameVolBackupPath: string): Promise<void>;
  /** Releases OS file lock cleanly without deleting `session.lock`. Idempotent. */
  release(): Promise<void>;
}

/** Normalizes a filesystem path for strict root-containment comparison (case-insensitive on Windows). */
export function normalizePathForCompare(p: string): string {
  const resolved = path.resolve(p);
  return process.platform === "win32" ? resolved.toLowerCase() : resolved;
}

/** Resolves `realpathSync` for the deepest existing ancestor of `targetPath` and appends remaining segments. */
export function resolveRealPathWithAncestors(targetPath: string): string {
  const abs = path.resolve(targetPath);
  const tail: string[] = [];
  let cur = abs;
  while (true) {
    try {
      const realAncestor = fs.realpathSync(cur);
      return tail.length > 0 ? path.join(realAncestor, ...tail) : realAncestor;
    } catch (err) {
      const code = (err as NodeJS.ErrnoException)?.code;
      if (code !== "ENOENT" && code !== "ENOTDIR") {
        throw err;
      }
      const parent = path.dirname(cur);
      if (parent === cur) return abs;
      tail.unshift(path.basename(cur));
      cur = parent;
    }
  }
}

/**
 * Verifies that `targetPath` (and every existing intermediate directory below `realRootDir`)
 * resolves strictly inside `realRootDir` without escaping via symlinks or Windows directory junctions.
 */
export function assertRealPathInsideDir(
  realRootDir: string,
  targetPath: string,
  opts: {
    readonly errorCode?: string;
    readonly allowEqual?: boolean;
    readonly rejectLeafSymlink?: boolean;
  } = {},
): string {
  const errorCode = opts.errorCode ?? "WORLD_PATH_SYMLINK_ESCAPE";
  const canonicalRoot = fs.realpathSync(path.resolve(realRootDir));
  const rootCmp = normalizePathForCompare(canonicalRoot);
  const resolvedTarget = path.resolve(targetPath);

  // Check every existing path component between canonicalRoot and resolvedTarget for symlink/junction escapes
  const relLogical = path.relative(canonicalRoot, resolvedTarget);
  if (relLogical.startsWith("..") || path.isAbsolute(relLogical)) {
    throw new Error(`${errorCode}: Path "${targetPath}" escapes root "${canonicalRoot}".`);
  }
  const segments = relLogical ? relLogical.split(path.sep).filter(Boolean) : [];
  let walk = canonicalRoot;
  for (let i = 0; i < segments.length; i++) {
    walk = path.join(walk, segments[i]!);
    let lst: fs.Stats;
    try {
      lst = fs.lstatSync(walk);
    } catch (err) {
      if ((err as NodeJS.ErrnoException)?.code === "ENOENT") break;
      throw err;
    }
    const isLeaf = i === segments.length - 1;
    if (lst.isSymbolicLink() && (opts.rejectLeafSymlink !== false || !isLeaf)) {
      throw new Error(`${errorCode}: Symlink or directory junction rejected at "${walk}".`);
    }
    const realWalk = fs.realpathSync(walk);
    const walkCmp = normalizePathForCompare(realWalk);
    if (walkCmp !== rootCmp && !walkCmp.startsWith(rootCmp + path.sep)) {
      throw new Error(
        `${errorCode}: Path component "${walk}" resolves to "${realWalk}", outside trusted root "${canonicalRoot}".`,
      );
    }
  }

  const realTarget = resolveRealPathWithAncestors(resolvedTarget);
  const targetCmp = normalizePathForCompare(realTarget);
  const inside = opts.allowEqual
    ? targetCmp === rootCmp || targetCmp.startsWith(rootCmp + path.sep)
    : targetCmp.startsWith(rootCmp + path.sep);
  if (!inside) {
    throw new Error(
      `${errorCode}: Resolved path "${realTarget}" escapes trusted root "${canonicalRoot}".`,
    );
  }
  return realTarget;
}

/** Flushes directory entry metadata on POSIX filesystems (best-effort no-op on Windows NTFS). */
export function fsyncDirSync(dirPath: string): void {
  if (process.platform === "win32") return;
  let fd: number | null = null;
  try {
    fd = fs.openSync(dirPath, fs.constants.O_RDONLY);
    fs.fsyncSync(fd);
  } catch {
    // Ignore on filesystems that do not support directory fsync (e.g. tmpfs/WSL virtual FS)
  } finally {
    if (fd !== null) {
      try {
        fs.closeSync(fd);
      } catch {
        // ignore
      }
    }
  }
}

/** Writes bytes and flushes OS buffers via `fs.fsyncSync` (+ parent dir fsync on POSIX) before returning. */
export function writeAndFsyncBytes(filePath: string, bytes: Uint8Array): void {
  const dir = path.dirname(filePath);
  fs.mkdirSync(dir, { recursive: true });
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
  fsyncDirSync(dir);
}

/** Writes UTF-8 JSON via sibling temp file + `fsyncSync` + rename + parent dir fsync for crash-safe journal persistence. */
export function writeJsonAtomicFsync(filePath: string, value: unknown): void {
  const dir = path.dirname(filePath);
  fs.mkdirSync(dir, { recursive: true });
  const tmp = `${filePath}.jtmp_${process.pid}_${Date.now().toString(36)}_${crypto.randomBytes(2).toString("hex")}`;
  const bytes = new TextEncoder().encode(`${JSON.stringify(value, null, 2)}\n`);
  try {
    writeAndFsyncBytes(tmp, bytes);
    fs.renameSync(tmp, filePath);
    fsyncDirSync(dir);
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
  "function Get-RootWin32Error($ex) {",
  "  $cur = $ex",
  "  $best = $ex",
  "  $isUnauth = $false",
  "  while ($null -ne $cur) {",
  "    if ($cur -is [System.UnauthorizedAccessException]) { $isUnauth = $true; $best = $cur }",
  "    elseif (([Int64]$cur.HResult -band 0xFFFF0000L) -eq 0x80070000L) { $best = $cur }",
  "    elseif ($null -eq $cur.InnerException -and $best -eq $ex) { $best = $cur }",
  "    $cur = $cur.InnerException",
  "  }",
  "  $code = [int]([Int64]$best.HResult -band 0xFFFFL)",
  "  $msg = ($best.Message -replace '[\\r\\n]+', ' ')",
  "  return @{ Code = $code; IsUnauth = $isUnauth; Message = $msg }",
  "}",
  "$lockPath = $env:RENOBLOCK_LOCK_PATH",
  "$delayMs = 0",
  "if ($env:RENOBLOCK_DEBUG_DELAY_REPLACE_MS) { [int]::TryParse($env:RENOBLOCK_DEBUG_DELAY_REPLACE_MS, [ref]$delayMs) | Out-Null }",
  "$fs = $null",
  "$locked = $false",
  "try {",
  "  if ([System.IO.Directory]::Exists($lockPath)) {",
  "    [Console]::Out.WriteLine('RB_LOCK_UNSAFE:session.lock is a directory')",
  "    [Console]::Out.Flush()",
  "    exit 3",
  "  }",
  "  if ([System.IO.File]::Exists($lockPath)) {",
  "    $attr = [System.IO.File]::GetAttributes($lockPath)",
  "    if (($attr -band [System.IO.FileAttributes]::ReparsePoint) -ne 0) {",
  "      [Console]::Out.WriteLine('RB_LOCK_UNSAFE:session.lock is a reparse point / symlink')",
  "      [Console]::Out.Flush()",
  "      exit 3",
  "    }",
  "    if (($attr -band [System.IO.FileAttributes]::ReadOnly) -ne 0) {",
  "      [Console]::Out.WriteLine('RB_LOCK_PERM:5:session.lock has ReadOnly attribute')",
  "      [Console]::Out.Flush()",
  "      exit 4",
  "    }",
  "  }",
  "  $fs = New-Object System.IO.FileStream($lockPath, [System.IO.FileMode]::OpenOrCreate, [System.IO.FileAccess]::ReadWrite, [System.IO.FileShare]::None)",
  "  $fs.Lock(0, [Int64]::MaxValue)",
  "  $locked = $true",
  "  # Phase 1: announce handle lock BEFORE writing/truncating a single byte so Node can verify nlink===1 under FileShare.None!",
  "  [Console]::Out.WriteLine('RB_PRE_LOCKED')",
  "  [Console]::Out.Flush()",
  "  $commitCmd = [Console]::In.ReadLine()",
  "  if ($commitCmd -ne 'COMMIT_LOCK') {",
  "    exit 0",
  "  }",
  "  $snowman = [byte[]]@(0xE2, 0x98, 0x83)",
  "  $fs.Seek(0, [System.IO.SeekOrigin]::Begin) | Out-Null",
  "  $fs.Write($snowman, 0, 3)",
  "  $fs.SetLength(3)",
  "  $fs.Flush($true)",
  "  [Console]::Out.WriteLine('RB_LOCKED')",
  "  [Console]::Out.Flush()",
  "} catch {",
  "  $info = Get-RootWin32Error $_.Exception",
  "  if ($info.IsUnauth -or $info.Code -eq 5) {",
  "    [Console]::Out.WriteLine(('RB_LOCK_PERM:{0}:{1}' -f $info.Code, $info.Message))",
  "    [Console]::Out.Flush()",
  "    if ($fs -ne $null) { try { if ($locked) { $fs.Unlock(0, [Int64]::MaxValue) } } catch {}; try { $fs.Dispose() } catch {} }",
  "    exit 4",
  "  }",
  "  [Console]::Out.WriteLine(('RB_LOCK_BUSY:{0}:{1}' -f $info.Code, $info.Message))",
  "  [Console]::Out.Flush()",
  "  if ($fs -ne $null) { try { if ($locked) { $fs.Unlock(0, [Int64]::MaxValue) } } catch {}; try { $fs.Dispose() } catch {} }",
  "  exit 2",
  "}",
  "try {",
  "  while ($true) {",
  "    $line = [Console]::In.ReadLine()",
  "    if ($null -eq $line -or $line -eq 'UNLOCK') { break }",
  "    if ($line.StartsWith('REPLACE_B64 ')) {",
  "      $rest = $line.Substring(12).Trim()",
  "      $sp = $rest.IndexOf(' ')",
  "      if ($sp -lt 1) {",
  "        [Console]::Out.WriteLine('RB_REPLACE_ERR:unknown:0:malformed REPLACE_B64 command')",
  "        [Console]::Out.Flush()",
  "        continue",
  "      }",
  "      $opId = $rest.Substring(0, $sp).Trim()",
  "      $b64 = $rest.Substring($sp + 1).Trim()",
  "      try {",
  "        if ($delayMs -gt 0) { Start-Sleep -Milliseconds $delayMs }",
  "        $jsonStr = [System.Text.Encoding]::UTF8.GetString([System.Convert]::FromBase64String($b64))",
  "        $req = ConvertFrom-Json -InputObject $jsonStr",
  "        $tmp = [string]$req.tmpPath",
  "        $dst = [string]$req.targetPath",
  "        $bak = [string]$req.sameVolBackupPath",
  "        $done = $false",
  "        $lastEx = $null",
  "        for ($attempt = 0; $attempt -lt 6; $attempt++) {",
  "          try {",
  "            [System.IO.File]::Replace($tmp, $dst, $bak, $true)",
  "            $done = $true",
  "            break",
  "          } catch {",
  "            $lastEx = $_.Exception",
  "            $info = Get-RootWin32Error $lastEx",
  "            # Retry short transient AV/indexer sharing/access errors (5/32) ONLY; NEVER blindly retry 1176/1177!",
  "            if (($info.Code -eq 5 -or $info.Code -eq 32) -and $attempt -lt 5) {",
  "              Start-Sleep -Milliseconds (50 * ($attempt + 1))",
  "              continue",
  "            }",
  "            throw",
  "          }",
  "        }",
  "        if ($done) {",
  "          [Console]::Out.WriteLine(('RB_REPLACE_OK:{0}' -f $opId))",
  "          [Console]::Out.Flush()",
  "        } else {",
  "          throw $lastEx",
  "        }",
  "      } catch {",
  "        $info = Get-RootWin32Error $_.Exception",
  "        [Console]::Out.WriteLine(('RB_REPLACE_ERR:{0}:{1}:{2}' -f $opId, $info.Code, $info.Message))",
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
import base64, errno, fcntl, json, os, stat, sys, time

lock_path = os.environ["RENOBLOCK_LOCK_PATH"]
real_world_dir = os.path.realpath(os.environ["RENOBLOCK_REAL_WORLD_DIR"])
delay_ms = int(os.environ.get("RENOBLOCK_DEBUG_DELAY_REPLACE_MS", "0") or "0")

def fsync_dir(d):
    dfd = None
    try:
        dfd = os.open(d, os.O_RDONLY)
        os.fsync(dfd)
    except OSError:
        pass
    finally:
        if dfd is not None:
            try:
                os.close(dfd)
            except OSError:
                pass

fd = None
try:
    flags = os.O_RDWR | os.O_CREAT | getattr(os, "O_NOFOLLOW", 0)
    try:
        fd = os.open(lock_path, flags, 0o644)
    except OSError as exc:
        if exc.errno in (errno.ELOOP, errno.EISDIR):
            sys.stdout.write(f"RB_LOCK_UNSAFE:{exc}\\n")
            sys.stdout.flush()
            sys.exit(3)
        if exc.errno in (errno.EACCES, errno.EPERM, errno.EROFS):
            sys.stdout.write(f"RB_LOCK_PERM:{exc.errno}:{exc}\\n")
            sys.stdout.flush()
            sys.exit(4)
        raise

    try:
        fcntl.lockf(fd, fcntl.LOCK_EX | fcntl.LOCK_NB)
    except OSError as exc:
        sys.stdout.write(f"RB_LOCK_BUSY:{exc.errno}:{exc}\\n")
        sys.stdout.flush()
        os.close(fd)
        fd = None
        sys.exit(2)

    st = os.fstat(fd)
    if not stat.S_ISREG(st.st_mode):
        sys.stdout.write("RB_LOCK_UNSAFE:session.lock is not a regular file\\n")
        sys.stdout.flush()
        os.close(fd)
        fd = None
        sys.exit(3)
    if st.st_nlink != 1:
        sys.stdout.write(f"RB_LOCK_HARDLINK:nlink={st.st_nlink}\\n")
        sys.stdout.flush()
        os.close(fd)
        fd = None
        sys.exit(5)
    lst = os.lstat(lock_path)
    if lst.st_ino != st.st_ino or lst.st_dev != st.st_dev or os.path.realpath(lock_path) != os.path.join(real_world_dir, "session.lock"):
        sys.stdout.write("RB_LOCK_UNSAFE:session.lock identity mismatch after open\\n")
        sys.stdout.flush()
        os.close(fd)
        fd = None
        sys.exit(3)

    os.lseek(fd, 0, os.SEEK_SET)
    os.write(fd, b"\\xe2\\x98\\x83")
    os.ftruncate(fd, 3)
    os.fsync(fd)
    fsync_dir(real_world_dir)
    sys.stdout.write("RB_LOCKED\\n")
    sys.stdout.flush()
except OSError as exc:
    sys.stdout.write(f"RB_LOCK_BUSY:{exc.errno}:{exc}\\n")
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
            rest = line[12:].strip()
            parts = rest.split(" ", 1)
            if len(parts) != 2:
                sys.stdout.write("RB_REPLACE_ERR:unknown:0:malformed REPLACE_B64 command\\n")
                sys.stdout.flush()
                continue
            op_id, b64 = parts[0], parts[1]
            try:
                if delay_ms > 0:
                    time.sleep(delay_ms / 1000.0)
                req = json.loads(base64.b64decode(b64).decode("utf-8"))
                tmp_path = req["tmpPath"]
                dst_path = req["targetPath"]
                bak_path = req.get("sameVolBackupPath")
                if bak_path and os.path.exists(dst_path):
                    try:
                        if os.path.exists(bak_path):
                            os.unlink(bak_path)
                        os.link(dst_path, bak_path)
                    except OSError:
                        pass
                os.replace(tmp_path, dst_path)
                fsync_dir(os.path.dirname(dst_path))
                sys.stdout.write(f"RB_REPLACE_OK:{op_id}\\n")
                sys.stdout.flush()
            except Exception as exc:
                err_no = getattr(exc, "errno", 0) or 0
                msg = str(exc).replace("\\n", " ").replace("\\r", " ")
                sys.stdout.write(f"RB_REPLACE_ERR:{op_id}:{err_no}:{msg}\\n")
                sys.stdout.flush()
finally:
    if fd is not None:
        try:
            os.close(fd)
        except OSError:
            pass
`;

function verifySessionLockNodeStat(
  realWorldDir: string,
  sessionLockPath: string,
  opts: { readonly checkHardlink: boolean },
): void {
  let lst: fs.Stats;
  try {
    lst = fs.lstatSync(sessionLockPath);
  } catch (err) {
    if ((err as NodeJS.ErrnoException)?.code === "ENOENT") return;
    throw err;
  }
  if (lst.isSymbolicLink() || !lst.isFile()) {
    throw new Error(`SESSION_LOCK_UNSAFE_FILE: session.lock is not a regular file (${sessionLockPath})`);
  }
  const realLock = fs.realpathSync(sessionLockPath);
  const expectedLock = path.join(realWorldDir, "session.lock");
  if (normalizePathForCompare(realLock) !== normalizePathForCompare(expectedLock)) {
    throw new Error(
      `SESSION_LOCK_UNSAFE_FILE: session.lock resolves to "${realLock}", outside trusted worldDir "${realWorldDir}".`,
    );
  }
  if (opts.checkHardlink && typeof lst.nlink === "number" && lst.nlink !== 1) {
    throw new Error(
      `SESSION_LOCK_HARDLINK_REJECTED: session.lock has hardlink count ${lst.nlink} (expected 1); refusing to write or truncate shared file (${sessionLockPath}).`,
    );
  }
}

/**
 * Acquires a real OS-level exclusive lock on `<worldDir>/session.lock` compatible with
 * Minecraft Java `DirectoryLock` and holds it until `handle.release()` is called (or parent exits).
 */
export async function acquireWorldSessionLock(
  worldDir: string,
  opts: {
    readonly acquireTimeoutMs?: number;
    readonly replaceTimeoutMs?: number;
    /** Internal test-only hook to verify post-open hardlink check under FileShare.None. */
    readonly _debugSkipPreOpenHardlinkCheck?: boolean;
    /** Internal test-only hook to simulate delayed helper reply / timeout freeze. */
    readonly _debugDelayReplaceMs?: number;
  } = {},
): Promise<WorldSessionLockHandle> {
  const resolvedWorldDir = path.resolve(worldDir);
  if (!fs.existsSync(resolvedWorldDir) || !fs.statSync(resolvedWorldDir).isDirectory()) {
    throw new Error(`WORLD_DIR_MISSING: World directory does not exist: ${resolvedWorldDir}`);
  }
  const realWorldDir = fs.realpathSync(resolvedWorldDir);
  const sessionLockPath = path.join(realWorldDir, "session.lock");

  // Pre-open safety check (blocks dangling symlinks, junctions, and existing hardlinks before spawning helper)
  verifySessionLockNodeStat(realWorldDir, sessionLockPath, {
    checkHardlink: opts._debugSkipPreOpenHardlinkCheck !== true,
  });

  const acquireTimeoutMs = opts.acquireTimeoutMs ?? 15_000;
  const defaultReplaceTimeoutMs = opts.replaceTimeoutMs ?? 30_000;
  const childEnv: NodeJS.ProcessEnv = {
    ...process.env,
    RENOBLOCK_LOCK_PATH: sessionLockPath,
    RENOBLOCK_REAL_WORLD_DIR: realWorldDir,
    ...(opts._debugDelayReplaceMs !== undefined
      ? { RENOBLOCK_DEBUG_DELAY_REPLACE_MS: String(Math.max(0, Math.trunc(opts._debugDelayReplaceMs))) }
      : {}),
  };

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
  let childExited = false;
  let exitReason = "";
  let isFrozen = false;

  // Guard stdin pipe errors (EPIPE/EOF) so premature helper exit never causes unhandled stream error crash
  child.stdin.on("error", (err) => {
    isFrozen = true;
    exitReason = exitReason || `stdin error: ${err.message}`;
  });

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

  const cleanupChild = () => {
    rl.close();
    try {
      child.stdin.end("UNLOCK\n");
    } catch {
      // ignore
    }
    try {
      child.kill();
    } catch {
      // ignore
    }
  };

  const handleLockStartupErrorLine = (line: string): never => {
    cleanupChild();
    if (line.startsWith("RB_LOCK_BUSY:")) {
      throw new WorldLockBusyError(realWorldDir, line.slice("RB_LOCK_BUSY:".length).trim());
    }
    if (line.startsWith("RB_LOCK_PERM:")) {
      throw new WorldLockPermissionError(realWorldDir, line.slice("RB_LOCK_PERM:".length).trim());
    }
    if (line.startsWith("RB_LOCK_HARDLINK:")) {
      throw new Error(`SESSION_LOCK_HARDLINK_REJECTED: ${line.slice("RB_LOCK_HARDLINK:".length).trim()}`);
    }
    if (line.startsWith("RB_LOCK_UNSAFE:")) {
      throw new Error(`SESSION_LOCK_UNSAFE_FILE: ${line.slice("RB_LOCK_UNSAFE:".length).trim()}`);
    }
    throw new Error(`Unexpected response from world lock helper: "${line}" (${stderrBuf.trim()})`);
  };

  let firstLine: string;
  try {
    firstLine = await readNextLine(acquireTimeoutMs);
  } catch (err) {
    cleanupChild();
    throw err;
  }

  if (firstLine === "RB_PRE_LOCKED") {
    // Windows two-phase verification: handle is exclusively locked with FileShare.None and 0 bytes written yet!
    // Re-verify regular file + realpath + nlink === 1 BEFORE allowing helper to write/truncate snowman bytes.
    try {
      verifySessionLockNodeStat(realWorldDir, sessionLockPath, { checkHardlink: true });
    } catch (verifyErr) {
      // Release lock cleanly WITHOUT writing/truncating a single byte!
      try {
        child.stdin.write("UNLOCK\n");
        child.stdin.end();
      } catch {
        // ignore
      }
      await new Promise<void>((resolve) => {
        const t = setTimeout(() => {
          try {
            child.kill();
          } catch {
            // ignore
          }
          resolve();
        }, 2_000);
        child.once("exit", () => {
          clearTimeout(t);
          resolve();
        });
      });
      rl.close();
      throw verifyErr;
    }

    try {
      child.stdin.write("COMMIT_LOCK\n");
      firstLine = await readNextLine(acquireTimeoutMs);
    } catch (err) {
      cleanupChild();
      throw err;
    }
  }

  if (firstLine !== "RB_LOCKED") {
    handleLockStartupErrorLine(firstLine);
  }

  let isReleased = false;
  let opSeq = 0;
  let opQueue: Promise<void> = Promise.resolve();

  const handle: WorldSessionLockHandle = {
    worldDir: resolvedWorldDir,
    realWorldDir,
    sessionLockPath,
    get released() {
      return isReleased;
    },
    get frozen() {
      return isFrozen;
    },
    async replaceFileAtomic(tmpPath: string, targetPath: string, sameVolBackupPath: string): Promise<void> {
      if (isFrozen) {
        throw new Error(
          "WORLD_LOCK_HANDLE_FROZEN: Lock handle was frozen after an earlier helper timeout or protocol error. Inspect live target before releasing.",
        );
      }
      if (isReleased || childExited) {
        throw new Error("WORLD_LOCK_NOT_HELD: Cannot invoke replaceFileAtomic after lock release.");
      }
      const run = async (): Promise<void> => {
        if (isFrozen) {
          throw new Error("WORLD_LOCK_HANDLE_FROZEN: Lock handle is frozen.");
        }
        const opId = `op_${++opSeq}_${crypto.randomBytes(4).toString("hex")}`;
        const payloadB64 = Buffer.from(
          JSON.stringify({
            tmpPath: path.resolve(tmpPath),
            targetPath: path.resolve(targetPath),
            sameVolBackupPath: path.resolve(sameVolBackupPath),
          }),
          "utf8",
        ).toString("base64");
        try {
          child.stdin.write(`REPLACE_B64 ${opId} ${payloadB64}\n`);
        } catch (writeErr) {
          isFrozen = true;
          throw new Error(
            `ATOMIC_REPLACE_STDIN_FAILED: ${writeErr instanceof Error ? writeErr.message : String(writeErr)}`,
          );
        }

        const deadline = Date.now() + defaultReplaceTimeoutMs;
        while (true) {
          const remaining = deadline - Date.now();
          if (remaining <= 0) {
            isFrozen = true;
            throw new Error(
              `ATOMIC_REPLACE_TIMEOUT: Replace op ${opId} timed out after ${defaultReplaceTimeoutMs}ms; handle frozen pending live-state verification.`,
            );
          }
          let reply: string;
          try {
            reply = await readNextLine(remaining);
          } catch (waitErr) {
            isFrozen = true;
            const msg = waitErr instanceof Error ? waitErr.message : String(waitErr);
            if (msg.includes("Timed out")) {
              throw new Error(
                `ATOMIC_REPLACE_TIMEOUT: Replace op ${opId} timed out after ${defaultReplaceTimeoutMs}ms; handle frozen pending live-state verification.`,
              );
            }
            throw waitErr;
          }

          if (reply === `RB_REPLACE_OK:${opId}`) return;
          if (reply.startsWith(`RB_REPLACE_ERR:${opId}:`)) {
            throw new Error(`ATOMIC_REPLACE_FAILED:${reply.slice(`RB_REPLACE_ERR:${opId}:`.length)}`);
          }
          // Ignore stale/late replies from a different opId; freeze on completely unexpected protocol noise
          if (reply.startsWith("RB_REPLACE_OK:") || reply.startsWith("RB_REPLACE_ERR:")) {
            continue;
          }
          isFrozen = true;
          throw new Error(`ATOMIC_REPLACE_UNEXPECTED_REPLY:${reply}`);
        }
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
          }, isFrozen ? 2_000 : 5_000);
          child.once("exit", () => {
            clearTimeout(timer);
            resolve();
          });
          if (isFrozen) {
            try {
              child.kill();
            } catch {
              clearTimeout(timer);
              resolve();
            }
          } else {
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
          }
        });
      }
      rl.close();
    },
  };

  return handle;
}
