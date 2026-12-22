/**
 * Lightweight, zero-dependency i18n layer (currently `zh-CN`; structured for drop-in `en-US` / other locales later).
 */
export type LocaleId = "zh-CN";

const ZH_CN = {
  "app.title": "Renoblock",
  "app.subtitle": "Minecraft 建筑无损翻新工作台",
  "topbar.newProject": "新建 / 导入",
  "topbar.connectAi": "接入 AI",
  "topbar.theme": "外观与主题",
  "topbar.aiOnline": "AI 已连接",
  "topbar.aiIdle": "离线看房 · 接入 AI",
  "topbar.rename": "重命名工程",
  "topbar.clone": "克隆副本",
  "topbar.delete": "删除工程",
  "topbar.assetsMissing": "下载原版贴图",
  "topbar.inspectorToggle": "展开/收起右侧检查器",
  "topbar.dockToggle": "展开/收起迭代与分组底栏",

  "empty.headline": "拖入 .litematic 蓝图，开始 3D 体检与翻新",
  "empty.desc": "不接 AI 也能直接 3D 查红石锁、暗点与结构；接上外部 AI 助手后，即可实时联动无损翻新与同屏对比。",
  "empty.pickFile": "选择 .litematic 文件",
  "empty.pastePath": "或粘贴本机 .litematic 绝对路径",
  "empty.importPath": "从路径导入",
  "empty.connectAi": "连接外部 AI 助手（6 宿主配置）",
  "empty.dropActive": "松开鼠标即可导入蓝图",
  "empty.sizeHint": "支持 1.14–26.x Java 版 .litematic（单档 ≤ 16 MB，原文件保持只读）",

  "mode.browse": "浏览",
  "mode.box": "3D 框选",
  "mode.eyedropper": "吸管拉黑",
  "hud.curtain": "同屏拉帘",
  "hud.diff": "改动高亮",
  "hud.hideFluids": "流体透明",
  "hud.day": "日间",
  "hud.night": "夜景暖光",
  "hud.locks": "红石锁",
  "hud.darkSpots": "刷怪暗点",
  "hud.entities": "实体框",
  "hud.textured": "材质",
  "hud.manmade": "仅人工",
  "hud.clay": "结构色",
  "hud.cutaway": "剖切与楼层",
  "hud.resetCam": "重置视角",
  "hud.before": "原版",
  "hud.after": "翻新",
  "hud.spaceTip": "按空格键快速切换原版与翻新",
  "hud.histPreview": "正在只读回看历史迭代 #{iter}（不会影响外部 AI 当前进度）",
  "hud.backToActive": "返回当前版",
  "hud.rollbackHere": "回滚到此版",

  "tab.review": "审阅与方案",
  "tab.rules": "规则与选材",
  "tab.export": "导出",

  "dock.title": "迭代时间轴与分组开关",
  "dock.base": "原版基准",
  "dock.active": "当前生效",
  "dock.groups": "本轮改造分组",
  "dock.noIter": "当前仅有原版基准，连接外部 AI 执行翻新后，历史迭代与按组开关将自动出现在这里。",

  "review.planTitle": "AI 改建方案审批",
  "review.approve": "批准方案",
  "review.requestChanges": "要求修改",
  "review.auditPass": "离线生存体检通过",
  "review.auditFail": "发现待修回归问题",
  "review.auditNone": "尚未执行翻新脚本（仅原版基准）",
  "review.darkSpots": "刷怪暗点定位",
  "review.enclosed": "室内常暗",
  "review.nightOnly": "露天夜间",
  "review.flyTo": "飞镜定位",

  "rules.zones": "3D 区域规则与批注",
  "rules.edgePolicy": "建筑边缘衔接方式",
  "rules.survival": "生存选材与禁用方块",
  "rules.packs": "自定义资源包",
  "rules.copyPrompt": "仅复制简短提示",
  "rules.exportMd": "导出批注单并复制给 AI",
  "rules.exportAllMd": "打包全部工程批注 (.md)",

  "export.title": "导出原位投影与净材料单",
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
