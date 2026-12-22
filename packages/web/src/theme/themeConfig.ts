import {
  createDarkTheme,
  createLightTheme,
  teamsDarkTheme,
  teamsLightTheme,
  type BrandVariants,
  type Theme,
} from "@fluentui/react-components";

/**
 * Extensible Theme & Surface configuration:
 * - Defaults to Light WinUI 3 Studio (`stylePreset: "winui3"`, `mode: "light"`, `brandPreset: "teal"`).
 * - Built 100% on official public Fluent UI v9 tokens (zero brittle private class overrides, offline-safe).
 * - Reserves `mica` / `acrylic` surface tokens internally so a future Tauri v2 desktop wrapper can apply
 *   Win11 Mica and gracefully fall back to Win10 Acrylic / solid surface without changing UI code.
 */
export type ThemeMode = "light" | "dark" | "system";
export type StylePresetId = "winui3" | "fluent2" | "teams";
export type BrandPresetId = "teal" | "emerald" | "slateBlue" | "amber";
export type SurfaceStyle = "solid" | "translucent" | "mica" | "acrylic";
export type MotionIntensity = "full" | "reduced";

export interface ThemeConfig {
  readonly mode: ThemeMode;
  readonly stylePreset: StylePresetId;
  readonly brandPreset: BrandPresetId;
  readonly surfaceStyle: SurfaceStyle;
  readonly motionIntensity: MotionIntensity;
  /** Optional custom accent overrides for future user-authored theme packs. */
  readonly customBrand?: BrandVariants;
}

export const DEFAULT_THEME_CONFIG: ThemeConfig = {
  mode: "light",
  stylePreset: "winui3",
  brandPreset: "teal",
  surfaceStyle: "translucent",
  motionIntensity: "full",
};

const STORAGE_KEY = "renoblock.themeConfig.v2";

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

export const STYLE_PRESET_LABELS: Record<StylePresetId, string> = {
  winui3: "WinUI 3 桌面风（推荐）",
  fluent2: "Fluent 2 标准网页风",
  teams: "Teams 柔和协作风",
};

export const BRAND_PRESET_LABELS: Record<BrandPresetId, string> = {
  teal: "青瓷蓝绿（默认）",
  emerald: "翡翠青苔",
  slateBlue: "经典石板蓝",
  amber: "暖琥珀金",
};

export function loadStoredThemeConfig(): ThemeConfig {
  try {
    const raw = localStorage.getItem(STORAGE_KEY) ?? localStorage.getItem("renoblock.themeConfig.v1");
    if (!raw) return DEFAULT_THEME_CONFIG;
    const parsed = JSON.parse(raw) as Partial<ThemeConfig>;
    return {
      mode: parsed.mode === "dark" || parsed.mode === "system" ? parsed.mode : "light",
      stylePreset:
        parsed.stylePreset === "fluent2" || parsed.stylePreset === "teams" ? parsed.stylePreset : "winui3",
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
  const fonts = {
    fontFamilyBase:
      '"Segoe UI Variable", "Segoe UI", "Microsoft YaHei UI", "PingFang SC", system-ui, -apple-system, sans-serif',
    fontFamilyMonospace: '"Cascadia Code", "JetBrains Mono", Consolas, "Courier New", monospace',
  };

  if (cfg.stylePreset === "teams") {
    const baseTeams = effectiveMode === "dark" ? teamsDarkTheme : teamsLightTheme;
    const brandTheme = effectiveMode === "dark" ? createDarkTheme(brand) : createLightTheme(brand);
    return {
      ...baseTeams,
      ...fonts,
      colorBrandBackground: brandTheme.colorBrandBackground,
      colorBrandBackgroundHover: brandTheme.colorBrandBackgroundHover,
      colorBrandBackgroundPressed: brandTheme.colorBrandBackgroundPressed,
      colorBrandBackground2: brandTheme.colorBrandBackground2,
      colorBrandForeground1: brandTheme.colorBrandForeground1,
      colorBrandForeground2: brandTheme.colorBrandForeground2,
      colorBrandStroke1: brandTheme.colorBrandStroke1,
      colorBrandStroke2: brandTheme.colorBrandStroke2,
    };
  }

  const base = effectiveMode === "dark" ? createDarkTheme(brand) : createLightTheme(brand);

  if (cfg.stylePreset === "winui3") {
    // Authentic WinUI 3 surface hierarchy & crisp 1px control geometry using 100% public Fluent tokens
    if (effectiveMode === "light") {
      return {
        ...base,
        ...fonts,
        colorNeutralBackground1: "#FFFFFF",
        colorNeutralBackground1Hover: "#F9F9F9",
        colorNeutralBackground1Pressed: "#F2F2F2",
        colorNeutralBackground2: "#F3F3F3",
        colorNeutralBackground3: "#ECECEC",
        colorNeutralBackground4: "#E5E5E5",
        colorNeutralStroke1: "#D1D1D1",
        colorNeutralStroke2: "#E4E4E4",
        colorNeutralStroke3: "#EFEFEF",
        borderRadiusMedium: "6px",
        borderRadiusLarge: "8px",
        borderRadiusXLarge: "10px",
        shadow4: "0 2px 4px rgba(0, 0, 0, 0.04), 0 0 1px rgba(0, 0, 0, 0.08)",
        shadow8: "0 4px 12px rgba(0, 0, 0, 0.08), 0 0 1px rgba(0, 0, 0, 0.08)",
        shadow16: "0 8px 24px rgba(0, 0, 0, 0.12), 0 0 1px rgba(0, 0, 0, 0.08)",
      };
    }
    return {
      ...base,
      ...fonts,
      colorNeutralBackground1: "#2B2B2B",
      colorNeutralBackground1Hover: "#333333",
      colorNeutralBackground1Pressed: "#262626",
      colorNeutralBackground2: "#202020",
      colorNeutralBackground3: "#1C1C1C",
      colorNeutralBackground4: "#383838",
      colorNeutralStroke1: "#454545",
      colorNeutralStroke2: "#353535",
      colorNeutralStroke3: "#2F2F2F",
      borderRadiusMedium: "6px",
      borderRadiusLarge: "8px",
      borderRadiusXLarge: "10px",
      shadow4: "0 2px 6px rgba(0, 0, 0, 0.28)",
      shadow8: "0 6px 16px rgba(0, 0, 0, 0.36)",
      shadow16: "0 12px 32px rgba(0, 0, 0, 0.48)",
    };
  }

  return {
    ...base,
    ...fonts,
  };
}

/** Applies CSS custom properties for floating HUD surfaces & future Tauri titlebar/Win10 Acrylic seams. */
export function applySurfaceCssVars(cfg: ThemeConfig, effectiveMode: "light" | "dark"): void {
  if (typeof document === "undefined") return;
  const root = document.documentElement;
  const translucent = cfg.surfaceStyle !== "solid";
  root.dataset.rbTheme = effectiveMode;
  root.dataset.rbStyle = cfg.stylePreset;
  root.dataset.rbSurface = cfg.surfaceStyle;
  root.style.setProperty("--rb-titlebar-inset", "0px");
  if (effectiveMode === "dark") {
    root.style.setProperty("--rb-hud-bg", translucent ? "rgba(38, 38, 42, 0.84)" : "rgba(43, 43, 43, 0.99)");
    root.style.setProperty("--rb-hud-border", "rgba(255, 255, 255, 0.11)");
    root.style.setProperty("--rb-hud-shadow", "0 6px 22px rgba(0, 0, 0, 0.42)");
    root.style.setProperty("--rb-canvas-bg", "#1c2433");
  } else {
    root.style.setProperty("--rb-hud-bg", translucent ? "rgba(252, 253, 255, 0.88)" : "rgba(255, 255, 255, 0.99)");
    root.style.setProperty("--rb-hud-border", "rgba(15, 32, 48, 0.11)");
    root.style.setProperty("--rb-hud-shadow", "0 4px 18px rgba(15, 35, 58, 0.09)");
    root.style.setProperty("--rb-canvas-bg", "#d9e3f0");
  }
  root.style.setProperty("--rb-hud-blur", translucent ? "blur(16px) saturate(145%)" : "none");
}
