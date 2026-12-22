# Renoblock 实时项目看板（唯一活状态 · 严控 <= 80 行）

- **当前阶段**：**Step 5a（v0.1a）切片 3.7.1（实机 6 处渲染/交互抛光 + 自由漫游双击 W 加速/滚轮调速 + AI 施工期自动轻锁与同步盲区闭环）正式收口（7 包全绿，`64/64` 单测通过，`npm run typecheck`、`npm run build:web`、`impeccable detect --changed` 均 `0` 告警，6 场景实机 Playwright + 视觉 QA 6/6 PASS）**；下一步待择 **切片 4（单包 `npm pack` 洁净机验收 + 200t GameTest + 独立盲审 + 4 栋复测）** 或先套 **Tauri v2 桌面壳**
- **代码与协议状态**：**`GPL-3.0`**；`packages/{contracts,io,core,render,daemon,web,runner}` 七包全绿，**`64/64` 单测通过**；中文版 `skills/renoblock/` 已同步本机 AGY，权威规范 [UI_DESIGN_SYSTEM.md](UI_DESIGN_SYSTEM.md) 已同步更新
- **最后更新**：2026-12-22

## 并行目录占用锁（动手前先登记，完工必释放）

| 会话 / Worker | 独占目录或文件 | 任务简述 | 状态 |
|---|---|---|---|
| _（当前无活跃目录锁）_ | — | 等待切片 4 或 Tauri 桌面壳启动前登记 | 空闲 |

## 最近 5 项已完成里程碑

1. **[2026-12-22] Step 5a（v0.1a）切片 3.7.1 · 实机体验抛光、漫游双击 W 疾跑与 WebUI↔Agent 协作同步闭环（`D-25` 补充）**：
   - **渲染与 3D 操控**：`mesher.ts` 新增 1 格外圈虚拟空气壳 2D 曼哈顿暖光溢散（彻底消除选区外边缘塔楼纯蓝墙面）；`DynamicCpuAtlas` 边距 `PAD=1→4` + WebGL2 `MAX_LEVEL=2` Mipmap + `EXT_texture_filter_anisotropic` + 动态近/远裁剪面（低配档可关）消灭小夹角摩尔纹；`resize()` 同步重绘实现侧栏/底栏伸缩 **0 帧黑闪**；自由漫游补齐 **MC 原版双击 `W` 1.85× 疾跑加速**（带柔和 FOV 微扩、松开恢复）与 `2~64 格/秒` 平滑滚轮调速。
   - **界面与协作同步**：拉帘改用 `14px` 透明热区 + `::before` 上下 26px 渐隐线彻底恢复 `30×44px` 拖柄拖拽且不穿顶/底 HUD；去除漫游常驻横幅，Toast 移至左下安全区并在退出漫游即刻撤回；补齐建筑分组全中文词库；生存选材开关改名「按生存阶段限制 AI 选材」并配动态规则摘要；待施工方案区支持契约可选 `bounds` 且无坐标时不套整栋大橙框改展开中文说明卡；新增 `ai.busy` SSE 施工期自动轻锁（仅冻配置编辑不冻 3D，90s 超时 + `POST /ai-busy/clear` 手动强解）并补齐 `syncHeader.globalPacksStamp` / `disabledGroupIds` /「有 N 项新修改待 AI 同步」徽标与「草稿未保存」明示。
2. **[2026-12-22] Step 5a（v0.1a）切片 3.7 · 全栈 3D 引擎升级、全局资源包、铁轨松绑、UI 重整与 `Neon XHigh` 复审闭环（`D-25`）**：
   - 完成 3 批次全栈升级（全局资源包+双导入按钮、1A 铁轨 12 邻接 BFS、Agent 接手闭环、4 角平滑光照/夜景色温/半透明资源包玻璃/真双箱子/旁观者背面剔除/天空渐变/画质档/60fps 透视聚焦/WASD 自由漫游、[UI_DESIGN_SYSTEM.md](UI_DESIGN_SYSTEM.md)、可拖拽侧栏底栏与生存/创造联动）+ `Neon XHigh` 复审 8 P0 + 6 P1 清零。
3. **[2026-12-22] Step 5a（v0.1a）切片 3.6 · Impeccable 视觉体系、可拖拽 3D 罗盘与动效精修（`D-24` 补充）**：收敛单一高对比 WinUI 3 桌面工作室体系与无框可拖拽 3D 罗盘（`18/40 → 35/40`）。
4. **[2026-12-22] Step 5a（v0.1a）切片 3.5 UX 抛光与 3D 粗棱柱选框交互升级**：落地 `GL_TRIANGLES` 3D 粗棱柱选框、`Alt+滚轮` 推拉高亮面与文档流历史横幅。
5. **[2026-12-21] Step 5a（v0.1a）切片 3 正式收口（`D-24`）**：完成 `@renoblock/render/browser`、`RBS3` 二进制场景流与 `packages/web` 四层解耦 3D 工作台上线 `19417`。

## 当前唯一焦点与无缝开工指引

- **下一步唯一焦点（按 [DECISIONS.md](DECISIONS.md) `D-20`–`D-25` 推进收尾与发布）**：
  1. ✅ **切片 1–3.7.1（全部收口）**：核心底座 + `19417` Daemon/MCP/中文 Skill + 完整 WinUI 3 3D 工作台（平滑光照/外墙虚拟空气壳暖光/Mipmap+各向异性抗闪烁/零黑闪伸缩/真双箱子/透视聚焦/MC 双击 W 疾跑漫游/全局资源包/铁轨松绑/AI 施工期自动轻锁与未同步提示/设计规范文档）（`64/64` 单测全绿、`impeccable` 0 告警、6/6 视觉 QA PASS）；
  2. 👉 **下一步二选一（待用户拍板）**：① 直接进 **切片 4**（单包 `npm pack` 洁净机验收 + 200t GameTest + 独立盲审 + 4 栋跨档位复测 → 净室扩充中文技法卡）；② 或先开小切片套 **Tauri v2 桌面壳**（Win11 Mica / Win10 Acrylic 回退 + 系统托盘 + NSIS/MSI 安装程序）再统一验收。

## 非紧急优化备忘（Parking Lot · 严格留 v0.1a.1 / v0.1b / v0.2，绝不塞入 v0.1a）

- **v0.1a.1 / v0.1b（`D-18`/`D-20`/`D-21`/`D-22` 后移清单，已永久移除内置 PI 聊天面板与自建 Harness）**：Tauri v2（系统 WebView2）+ NSIS/MSI 桌面安装包与托盘常驻、`~350 行 block-model-solver.ts` + 1/16 格真实接缝检测、跨轮防 AI 删检查点刷绿审计、3D 曲线 Bishop 标架、可选默认关闭 Hook 插件、其余 4 项深度生存检与楼梯分面挡光、引导需求表单与 M6 色卡器、15 分钟零拆毁快捷包、自动 Diff-Crop Zoom 渲染、`.glb`/`.obj` 导出、多版本物理导出器 + `.schem`/`.nbt` + `draft_component` + 渐进式建筑变化动画与前端回放；`QuickJS-NG` 降级为仅加载不可信第三方脚本时的远期可选加固。
- **v0.2（Pillar B & 跨端扩展）**：`readonly_world_ref` 白名单流式 `.mca`/`.mcc`（1 字节不读 `DistantHorizons.sqlite` 等无关数据、回写仅对修改区块 Copy-on-Write）+ 基于 LOD/灰模体块（Massing Model）的宏观 3D 把握 + 去色/入口对齐克隆盒 70/30 变奏去重度指标 + 2D 语义/红石 X-Ray + `RBush` + 多 Agent 4 原语 + Rust 基岩外包 CLI + 外部 Showcase。
- 本地测试集补充：`temp/存档或建筑/The House`（64 栋 15×15 超平坦区块建筑，原 1.10，`建筑4/6/7` 与外部留出 `建筑5` 出自此存档）；`建筑8` 红石屋原 1.11（均已对齐 `1.21.11`）。
