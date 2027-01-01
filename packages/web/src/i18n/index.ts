/**
 * Lightweight, zero-dependency i18n layer (player-friendly `zh-CN`, aligned with `docs/UI_DESIGN_SYSTEM.md`).
 */
export type LocaleId = "zh-CN";

const ZH_CN = {
  "app.title": "Renoblock",
  "app.subtitle": "Minecraft 建筑无损翻新工作台",
  "topbar.newProject": "新建 / 导入",
  "topbar.connectAi": "接入 AI",
  "topbar.theme": "外观与画质",
  "topbar.aiOnline": "AI 已连接",
  "topbar.aiIdle": "离线看房 · 接入 AI",
  "topbar.rename": "重命名工程",
  "topbar.clone": "克隆副本",
  "topbar.delete": "删除工程",
  "topbar.assetsMissing": "下载原版贴图",
  "topbar.inspectorToggle": "展开/收起右侧检查器",
  "topbar.dockToggle": "展开/收起迭代与分组底栏",

  "empty.headline": "拖入 .litematic / .schem / .nbt 蓝图，开始 3D 检查与无损翻新",
  "empty.desc": "不接 AI 也能直接 3D 查红石锁、暗点与结构；接上外部 AI 助手后，即可实时联动翻新与同屏对比。",
  "empty.pickFile": "选择蓝图文件（.litematic / .schem / .nbt）",
  "empty.pastePath": "或粘贴本机蓝图绝对路径（.litematic / .schem / .nbt）",
  "empty.importPath": "从路径导入",
  "empty.importWorld": "导入本地存档 (1.21.11)",
  "empty.connectAi": "连接外部 AI 助手（支持 Claude / Codex / Antigravity 等）",
  "empty.dropActive": "松开鼠标即可导入蓝图",
  "empty.sizeHint": "当前已验证 Java 1.21.11（4671）与 Java 26.2（4903）同版无损蓝图（单档 ≤ 16 MB，原文件保持只读，不做跨版本升级）",

  "mode.browse": "浏览",
  "mode.box": "3D 框选",
  "mode.eyedropper": "吸管禁材",
  "hud.curtain": "同屏拉帘",
  "hud.diff": "改动高亮",
  "hud.hideFluids": "流体透明",
  "hud.day": "日间",
  "hud.night": "夜景光",
  "hud.locks": "红石锁",
  "hud.darkSpots": "刷怪暗点",
  "hud.entities": "实体框",
  "hud.zones": "区域框",
  "hud.textured": "材质",
  "hud.manmade": "去地形植被",
  "hud.clay": "纯色结构",
  "hud.cutaway": "楼层与剖切",
  "hud.resetCam": "重置视角",
  "hud.before": "原版",
  "hud.after": "翻新",
  "hud.spaceTip": "按空格键快速切换原版与翻新",
  "hud.histPreview": "正在只读回看历史版本 #{iter}（不会影响外部 AI 当前进度）",
  "hud.backToActive": "返回当前版",
  "hud.rollbackHere": "回滚到此版",

  "tab.review": "审阅与体检",
  "tab.rules": "规则与配置",
  "tab.export": "导出",

  "dock.title": "版本时间轴与分组开关",
  "dock.base": "原版基准",
  "dock.active": "当前生效",
  "dock.groups": "改造分组（左键开关 · 右键高亮）",
  "dock.noIter": "当前仅有原版基准，连接外部 AI 执行翻新后，历史版本与按组开关将自动出现在这里。",

  "review.planTitle": "AI 改建方案审批",
  "review.approve": "批准方案",
  "review.requestChanges": "要求修改",
  "review.auditPass": "建筑与生存检查通过",
  "review.auditFail": "发现待修问题",
  "review.auditNone": "尚未执行翻新（当前为原版基准）",
  "review.darkSpots": "刷怪暗点定位",
  "review.enclosed": "室内常暗",
  "review.nightOnly": "露天夜间",
  "review.flyTo": "透视定位",

  "rules.zones": "3D 区域规则与批注",
  "rules.edgePolicy": "建筑边缘衔接方式",
  "rules.survival": "选材范围与禁用方块",
  "rules.packs": "全局自定义资源包",
  "rules.copyPrompt": "仅复制简短提示",
  "rules.exportMd": "导出修改单并复制给 AI",
  "rules.exportAllMd": "汇总全部工程修改单 (.md)",

  "eula.url": "https://www.minecraft.net/zh-hans/eula",

  "export.title": "导出投影与施工材料单",
  "export.recycleFirst": "优先回收拆下的原方块（省料模式）",
  "export.run": "导出 .litematic 投影",
  "export.copyBomMd": "复制清单文本",
  "export.copyBomCsv": "复制表格 (CSV)",
} as const;

export type MessageKey = keyof typeof ZH_CN;

const DICTS: Record<LocaleId, Record<MessageKey, string>> = {
  "zh-CN": ZH_CN,
};

let currentLocale: LocaleId = "zh-CN";

export function setLocale(locale: LocaleId): void {
  currentLocale = locale;
}

export function getLocale(): LocaleId {
  return currentLocale;
}

export function t(key: MessageKey, vars?: Record<string, string | number>): string {
  const dict = DICTS[currentLocale] ?? ZH_CN;
  let text = dict[key] ?? key;
  if (vars) {
    for (const [k, v] of Object.entries(vars)) {
      text = text.replaceAll(`{${k}}`, String(v));
    }
  }
  return text;
}
