import { execFile } from "node:child_process";

export interface NativeFolderPickResult {
  readonly cancelled: boolean;
  readonly path?: string;
  readonly unsupported?: boolean;
}

/**
 * Invokes the local OS native folder picker (Windows WinForms topmost FolderBrowserDialog,
 * macOS AppleScript, or Linux zenity). Title is ALWAYS passed via environment variable —
 * NEVER interpolated into shell/PowerShell/AppleScript strings (prevents Unicode smart-quote injection).
 */
export async function pickNativeFolderDialog(title = "选择 Minecraft 资源包文件夹"): Promise<NativeFolderPickResult> {
  const cleanTitle = title.replace(/[\r\n\0]/g, " ").trim().slice(0, 120) || "选择 Minecraft 资源包文件夹";
  const childEnv = { ...process.env, RENOBLOCK_DIALOG_TITLE: cleanTitle };

  if (process.platform === "win32") {
    const script = [
      "[Console]::OutputEncoding = [System.Text.Encoding]::UTF8",
      "Add-Type -AssemblyName System.Windows.Forms",
      "$owner = New-Object System.Windows.Forms.Form",
      "$owner.TopMost = $true",
      "$owner.StartPosition = 'CenterScreen'",
      "$owner.Width = 1; $owner.Height = 1; $owner.Opacity = 0",
      "$dlg = New-Object System.Windows.Forms.FolderBrowserDialog",
      "$dlg.Description = $env:RENOBLOCK_DIALOG_TITLE",
      "$dlg.UseDescriptionForTitle = $true",
      "$dlg.ShowNewFolderButton = $false",
      "$res = $dlg.ShowDialog($owner)",
      "$owner.Dispose()",
      "if ($res -eq [System.Windows.Forms.DialogResult]::OK) { Write-Output $dlg.SelectedPath }",
    ].join("; ");

    return await new Promise<NativeFolderPickResult>((resolve, reject) => {
      execFile(
        "powershell.exe",
        ["-NoProfile", "-NonInteractive", "-STA", "-Command", script],
        { windowsHide: true, timeout: 120_000, maxBuffer: 64 * 1024, env: childEnv },
        (err, stdout) => {
          if (err) {
            reject(new Error(`打开系统文件夹选择器失败：${err.message}`));
            return;
          }
          const picked = String(stdout ?? "").trim();
          if (!picked) {
            resolve({ cancelled: true });
          } else {
            resolve({ cancelled: false, path: picked });
          }
        },
      );
    });
  }

  if (process.platform === "darwin") {
    return await new Promise<NativeFolderPickResult>((resolve) => {
      execFile(
        "osascript",
        ["-e", 'POSIX path of (choose folder with prompt (system attribute "RENOBLOCK_DIALOG_TITLE"))'],
        { timeout: 120_000, env: childEnv },
        (err, stdout) => {
          if (err) {
            resolve({ cancelled: true });
            return;
          }
          const picked = String(stdout ?? "").trim();
          resolve(picked ? { cancelled: false, path: picked } : { cancelled: true });
        },
      );
    });
  }

  // Linux best-effort zenity fallback (execFile passes argv directly, no shell interpolation)
  return await new Promise<NativeFolderPickResult>((resolve) => {
    execFile(
      "zenity",
      ["--file-selection", "--directory", `--title=${cleanTitle}`],
      { timeout: 120_000, env: childEnv },
      (err, stdout) => {
        if (err) {
          const code = (err as NodeJS.ErrnoException).code;
          if (code === "ENOENT") {
            resolve({ cancelled: true, unsupported: true });
            return;
          }
          resolve({ cancelled: true });
          return;
        }
        const picked = String(stdout ?? "").trim();
        resolve(picked ? { cancelled: false, path: picked } : { cancelled: true });
      },
    );
  });
}
