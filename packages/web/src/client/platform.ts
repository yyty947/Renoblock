/**
 * Platform capability adapter (Browser now, zero-rework Tauri v2 desktop seam later).
 * - Browser: `<input type="file">` returns raw `File` bytes uploaded to `127.0.0.1:19417`.
 * - Future Tauri v2: swap in `@tauri-apps/plugin-dialog` returning native OS paths & Win11 Mica / Win10 Acrylic hooks.
 */

import { renoblockApi } from "./api.js";

export interface PickedLocalFile {
  readonly fileName: string;
  readonly bytes: Uint8Array;
  readonly nativePath?: string;
}

export interface PlatformAdapter {
  readonly isDesktopShell: boolean;
  pickSchematicFile(): Promise<PickedLocalFile | null>;
  pickResourcePackZip(): Promise<PickedLocalFile | null>;
  pickResourcePackFolder(): Promise<{ readonly path: string; readonly packs?: readonly unknown[] } | null>;
  copyText(text: string): Promise<boolean>;
}

function triggerBrowserFilePicker(accept: string): Promise<PickedLocalFile | null> {
  return new Promise((resolve) => {
    const input = document.createElement("input");
    input.type = "file";
    input.accept = accept;
    input.style.display = "none";
    const cleanup = () => {
      input.remove();
    };
    input.addEventListener("change", async () => {
      const file = input.files?.[0];
      cleanup();
      if (!file) {
        resolve(null);
        return;
      }
      const buf = await file.arrayBuffer();
      resolve({ fileName: file.name, bytes: new Uint8Array(buf) });
    });
    input.addEventListener("cancel", () => {
      cleanup();
      resolve(null);
    });
    document.body.appendChild(input);
    input.click();
  });
}

export const browserPlatform: PlatformAdapter = {
  isDesktopShell: false,
  pickSchematicFile: () => triggerBrowserFilePicker(".litematic,.schem,.nbt"),
  pickResourcePackZip: () => triggerBrowserFilePicker(".zip"),
  async pickResourcePackFolder() {
    const res = await renoblockApi.pickNativePackFolder(true);
    if (res.cancelled || !res.path) return null;
    return { path: res.path, packs: res.packs };
  },
  async copyText(text: string): Promise<boolean> {
    try {
      await navigator.clipboard.writeText(text);
      return true;
    } catch {
      try {
        const ta = document.createElement("textarea");
        ta.value = text;
        ta.style.position = "fixed";
        ta.style.opacity = "0";
        document.body.appendChild(ta);
        ta.select();
        const ok = document.execCommand("copy");
        ta.remove();
        return ok;
      } catch {
        return false;
      }
    }
  },
};
