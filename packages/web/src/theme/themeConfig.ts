import {
  createDarkTheme,
  createLightTheme,
  type BrandVariants,
  type Theme,
} from "@fluentui/react-components";

/**
 * Extensible Theme & Surface configuration:
 * - Defaults to Light Fluent Studio (`mode: "light"`, `brandPreset: "teal"`, `surfaceStyle: "translucent"`).
 * - Reserves `mica` / `acrylic` surface tokens so a future Tauri v2 desktop wrapper can apply
 *   Win11 Mica and gracefully fall back to Win10 Acrylic / solid surface without touching UI code.
 */
export type ThemeMode = "light" | "dark" | "system";
export type BrandPresetId = "teal" | "emerald" | "slateBlue" | "amber";
export type SurfaceStyle = "solid" | "translucent" | "mica" | "acrylic";
export type MotionIntensity = "full" | "reduced";

export interface ThemeConfig {
  readonly mode: ThemeMode;
  readonly brandPreset: BrandPresetId;
  readonly surfaceStyle: SurfaceStyle;
  readonly motionIntensity: MotionIntensity;
  /** Optional custom accent overrides for future user-authored theme packs. */
  readonly customBrand?: BrandVariants;
}

export const DEFAULT_THEME_CONFIG: ThemeConfig = {
  mode: "light",
  brandPreset: "teal",
  surfaceStyle: "translucent",
  motionIntensity: "full",
};

const STORAGE_KEY = "renoblock.themeConfig.v1";

/** Low-saturation architectural teal / cyan-emerald ramp (calm studio feel, never loud neon). */
const BRAND_RAMPS: Record<BrandPresetId, BrandVariants> = {
  teal: {
    10: "#021819",
    20: "#092D30",
    30: "#0F4347",
    40: "#14565B",
    50: "#186A70",
    60: "#1C7E85",
    70: "#229199",
    80: "#2BA3AC",
    90: "#40B4BC",
    100: "#5CC3CA",
    110: "#7DD1D7",
    120: "#9EDEE3",
    130: "#BCE9ED",
    140: "#D7F3F5",
    150: "#ECFAFA",
    160: "#F6FDFD",
  },
  emerald: {
    10: "#031910",
    20: "#0B3021",
    30: "#124732",
    40: "#175C41",
    50: "#1C7150",
    60: "#218760",
    70: "#289B6F",
    80: "#34AE80",
    90: "#49BE92",
    100: "#65CCA5",
    110: "#84D8B8",
    120: "#A4E4CB",
    130: "#C2EEDD",
    140: "#DBF6EC",
    150: "#EEFBF6",
    160: "#F7FDFA",
  },
  slateBlue: {
    10: "#071321",
    20: "#112740",
    30: "#1A3B61",
    40: "#214D7D",
    50: "#285E99",
    60: "#3170B5",
    70: "#4182C9",
    80: "#5895D7",
    90: "#71A7E1",
    100: "#8BB9E9",
    110: "#A6CAF0",
    120: "#C0DBF6",
    130: "#D6E8FA",
    140: "#E8F2FC",
    150: "#F4F9FE",
    160: "#FAFCFF",
  },
  amber: {
    10: "#1F1202",
    20: "#3B2406",
    30: "#59370A",
    40: "#73470E",
    50: "#8E5812",
    60: "#A86A17",
    70: "#BE7C20",
    80: "#D18F2E",
    90: "#DE9F43",
    100: "#E8B25F",
    110: "#F0C47E",
    120: "#F6D59E",
    130: "#FAE4BC",
    140: "#FDF0D8",
    150: "#FEF8EC",
    160: "#FFFCF6",
  },
};

export const BRAND_PRESET_LABELS: Record<BrandPresetId, string> = {
  teal: "青瓷蓝绿（默认）",
  emerald: "翡翠青苔",
  slateBlue: "经典石板蓝",
  amber: "暖琥珀金",
};

export function loadStoredThemeConfig(): ThemeConfig {
  try {
    const raw = localStorage.getItem(STORAGE_KEY);
    if (!raw) return DEFAULT_THEME_CONFIG;
    const parsed = JSON.parse(raw) as Partial<ThemeConfig>;
    return {
      mode: parsed.mode === "dark" || parsed.mode === "system" ? parsed.mode : "light",
      brandPreset:
        parsed.brandPreset && parsed.brandPreset in BRAND_RAMPS
          ? parsed.brandPreset
          : "teal",
      surfaceStyle:
        parsed.surfaceStyle === "solid" ||
        parsed.surfaceStyle === "translucent" ||
        parsed.surfaceStyle === "mica" ||
        parsed.surfaceStyle === "acrylic"
          ? parsed.surfaceStyle
          : "translucent",
      motionIntensity: parsed.motionIntensity === "reduced" ? "reduced" : "full",
    };
  } catch {
    return DEFAULT_THEME_CONFIG;
  }
}

export function saveThemeConfig(cfg: ThemeConfig): void {
  try {
    localStorage.setItem(STORAGE_KEY, JSON.stringify(cfg));
  } catch {
    // Ignore storage quota errors in sandboxed iframes
  }
}

export function resolveEffectiveColorMode(mode: ThemeMode): "light" | "dark" {
  if (mode === "light" || mode === "dark") return mode;
  if (typeof window !== "undefined" && window.matchMedia?.("(prefers-color-scheme: dark)").matches) {
    return "dark";
  }
  return "light";
}

export function resolveReducedMotion(cfg: ThemeConfig): boolean {
  if (cfg.motionIntensity === "reduced") return true;
  if (typeof window !== "undefined" && window.matchMedia?.("(prefers-reduced-motion: reduce)").matches) {
    return true;
  }
  return false;
}

export function buildFluentTheme(cfg: ThemeConfig, effectiveMode: "light" | "dark"): Theme {
  const brand = cfg.customBrand ?? BRAND_RAMPS[cfg.brandPreset] ?? BRAND_RAMPS.teal;
  const base = effectiveMode === "dark" ? createDarkTheme(brand) : createLightTheme(brand);
  return {
    ...base,
    fontFamilyBase:
      '"Segoe UI Variable", "Segoe UI", "Microsoft YaHei UI", "PingFang SC", system-ui, -apple-system, sans-serif',
    fontFamilyMonospace: '"Cascadia Code", "JetBrains Mono", Consolas, "Courier New", monospace',
  };
}

/** Applies CSS custom properties for floating HUD glassmorphism & future Tauri titlebar/Win10 Acrylic seams. */
export function applySurfaceCssVars(cfg: ThemeConfig, effectiveMode: "light" | "dark"): void {
  if (typeof document === "undefined") return;
  const root = document.documentElement;
  const translucent = cfg.surfaceStyle !== "solid";
  root.dataset.rbTheme = effectiveMode;
  root.dataset.rbSurface = cfg.surfaceStyle;
  root.style.setProperty("--rb-titlebar-inset", "0px");
  if (effectiveMode === "dark") {
    root.style.setProperty("--rb-hud-bg", translucent ? "rgba(26, 30, 38, 0.80)" : "rgba(26, 30, 38, 0.98)");
    root.style.setProperty("--rb-hud-border", "rgba(255, 255, 255, 0.12)");
    root.style.setProperty("--rb-hud-shadow", "0 6px 24px rgba(0, 0, 0, 0.38)");
    root.style.setProperty("--rb-canvas-bg", "#1c2433");
  } else {
    root.style.setProperty("--rb-hud-bg", translucent ? "rgba(252, 253, 255, 0.84)" : "rgba(252, 253, 255, 0.99)");
    root.style.setProperty("--rb-hud-border", "rgba(15, 32, 48, 0.11)");
    root.style.setProperty("--rb-hud-shadow", "0 6px 24px rgba(15, 35, 58, 0.10)");
    root.style.setProperty("--rb-canvas-bg", "#d9e3f0");
  }
  root.style.setProperty("--rb-hud-blur", translucent ? "blur(14px) saturate(140%)" : "none");
}
