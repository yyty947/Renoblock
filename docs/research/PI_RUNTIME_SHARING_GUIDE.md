# 本机 PI 运行时（`@earendil-works/pi-ai`）跨项目安全复用指南

> 适用对象：全新独立项目（如 `Renoblock`）的新对话 Agent 与开发者。  
> 核心铁律：**原项目 `AIMCTextureGen` 仍在持续开发中，严禁修改或直接耦合原项目 `cam-harness` 中的任何业务脚本、配置文件或冻结实验代码。**

---

## 一、本机现有 AI 运行时与 PI 盘点（2026-12-13 实测）

1. **本机全局 CLI（开箱即用，天然跨项目共享）**：
   - **Node.js**：`v26.12.1` / `npm 11.20.0`
   - **前沿强模型原生 Harness CLI**（位于 `%APPDATA%\npm`）：已全局安装 `claude`（Claude Code）、`codex`（Codex CLI）、`ccr`（Claude Code Router）。
   - **全局 PI CLI**：**无**（本机未全局安装 `pi-coding-agent`，也不存在 `~/.pi`）。
2. **原项目里的“PI”真实构成**：
   - 位置：`<LOCAL_WORKSPACE>\AIMCTextureGen\temp\ai-quality-spikes\cam-harness\`
   - **实际内容**：它**不是**完整的 PI Agent 运行时，而是仅安装了上游底层 LLM 协议 SDK **`@earendil-works/pi-ai@1.3.0`**（连全部依赖 `node_modules` 总计仅 **`65.77 MB`**，并缓存有 `.npm-cache`）；原目录内其余 `probe*.mjs`、`cli.mjs`、`config.json`、`model_profiles.mjs`、`run-*.mjs` 等 40+ 文件均为 `AIMCTextureGen` 专属的业务探测与贴图实验 Harness。
   - **`@earendil-works/pi-ai@1.3.0` 已内置支持的主流协议适配器**（位于 `dist/api/`）：`openai-responses`、`openai-completions`、`openai-codex-responses`、`anthropic-messages`、`google-generative-ai`、`bedrock-converse-stream`、`mistral-conversations`、`openrouter-images` 等。

---

## 二、绝对禁止项（防两项目互相冲突）

1. **禁止**在新项目里直接调用、修改或 `import` 原项目 `cam-harness/` 中的 `cli.mjs`、`probe-v2.mjs`、`config.json`、`model_profiles.mjs` 或 `Invoke-CamProbe.ps1`。
2. **禁止**在原项目 `cam-harness/` 目录下执行 `npm install`、`npm update` 或写入任何新项目临时文件/日志。
3. **禁止**将任何 API Key 硬编码、写入命令行参数、打印到日志或提交进 Git 仓库。

---

## 三、推荐接入策略（按用途与阶段二选一，100% 零冲突）

### 场景 0：优先使用本机强模型原生 Harness（推荐用于 GPT / Claude / Gemini）
如果新项目走 **Skill / MCP / CLI** 路线，或想直接吃满用户的订阅套餐，**无需经过 `pi-ai`**：直接通过本机全局的 `claude` / `codex` CLI 或当前 IDE Agent Harness（如 Antigravity）驱动即可，天然与原项目零耦合。

### 场景 1：新项目需要程序化调用 DeepSeek / GLM / OpenRouter 等 API → 选用以下两种安全方式之一

#### ✅ 方案 A（正式项目首选 · 彻底独立、借用本地缓存 10 秒离线装完、仅占 65 MB）
在新项目独立目录（如 `packages/llm-client/`）下创建自己的 `package.json`：

```json
{
  "name": "renoblock-llm-client",
  "private": true,
  "type": "module",
  "dependencies": {
    "@earendil-works/pi-ai": "1.3.0"
  }
}
```

在 PowerShell 中直接借用本机已有 `.npm-cache` 离线安装（不改原项目、不联网、不污染全局）：

```powershell
npm install --offline --ignore-scripts --no-audit --no-fund `
  --cache "<LOCAL_WORKSPACE>\AIMCTextureGen\temp\ai-quality-spikes\cam-harness\.npm-cache"
```

*(如果 `.npm-cache` 缺少个别包，去掉 `--offline` 正常 `npm install --ignore-scripts` 即可，同样 100% 独立隔离。)*

#### ⚡ 方案 B（仅限 1–2 天极速原型期 · 0 MB 额外磁盘，只读引用上游纯 SDK）
如果只想在几天内快速验证原型，不想多放一份 `65 MB` 的 `node_modules`，可以**只读引用**上游不可变的 `@earendil-works/pi-ai` 包（绝不碰外层任何 `.mjs` 文件），且务必通过环境变量注入路径，方便随时切换到方案 A：

```powershell
# PowerShell 会话级环境变量（不改系统全局）
$env:PI_AI_PKG = "<LOCAL_WORKSPACE>\AIMCTextureGen\temp\ai-quality-spikes\cam-harness\node_modules\@earendil-works\pi-ai"
```

```javascript
// 新项目自己独立的调用层（示例，仅依赖纯上游 pi-ai SDK）
import path from "node:path";
import { pathToFileURL } from "node:url";

async function loadPiResponsesApi() {
  if (process.env.PI_AI_PKG) {
    const entry = path.join(process.env.PI_AI_PKG, "dist/api/openai-responses.js");
    return await import(pathToFileURL(entry).href);
  }
  return await import("@earendil-works/pi-ai/dist/api/openai-responses.js");
}
```

> **风险提示**：方案 B 依赖原项目 `temp/` 目录不被清理；项目一旦决定长期维护或准备发 GitHub 开源，**必须立刻切回方案 A 的独立 `package.json`**（开源仓库里绝不能出现本机绝对路径）。

---

## 四、API Key 零重复配置且零耦合的做法

不要在新项目代码里写死原项目的密钥路径；统一通过**环境变量**接收 Key 或 Key 文件路径：
- 优先读直接环境变量（如 `DEEPSEEK_API_KEY`、`ZHIPU_API_KEY`）；
- 若本机习惯用单行 `.txt` 密钥文件，可在新项目支持 `*_API_KEY_FILE` 环境变量（**严格只读**），指向用户本机自管的私有密钥文件（例如原处只读路径，或将来统一迁到 `%USERPROFILE%\.config\llm-keys\`）。
- 新项目 `.gitignore` 必须显式排除 `*.local.txt`、`.env`、`*.key`。

---

## 五、直接省掉踩坑的 4 条 `pi-ai` 协议实战注意事项（来自本机已验证的 DeepSeek / GLM 经验）

1. **必须规范化 Context，不要绕过 `systemPrompt` 传输**：直接裸传原始 `Context` 给底层 provider 曾导致 `systemPrompt` 静默丢失；务必先跑一次合成单测确认 `fetch` 实际请求体包含完整的 `instructions` / `system` 与图片原字节（Data URL，不经二次缩放）。
2. **显式配置 `openai-responses` 端点与 `store: false`**：
   - DeepSeek 已验证可用端点：`https://api.deepseek.com` + `/responses`（模型 `deepseek-flash`，支持视觉 + 推理，`maxTokens: 384000`）；
   - 智谱已验证可用端点：`https://open.bigmodel.cn/api/v1` + `/responses`（模型 `glm-5.3-flash`，支持视觉 + 推理）；
   - 两家均在 `compat` 中设为 `{ supportsDeveloperRole: false, supportsMaxOutputTokens: true }`，单轮独立调用显式设 `store: false` 且不继承 `previous_response_id`。
3. **推理参数与思考字段差异**：
   - 不同厂商对 `reasoning.effort`、`max_completion_tokens` 与 `thinking` 扩展支持不一致；在 `openai-responses` 端点上不要无脑附带 `reasoning.summary` 或 `include: reasoning.encrypted_content`（部分兼容端点会报 HTTP 400）。
   - 每次调用应记录客户端超时（如 `120s`–`180s`），明确区分 `finish_reason=length`（输出截断）、`content_filter` 与网络错误，绝不自动无限付费重试。
4. **不要在主项目和开源版里硬锁单一模型**：参考 `model_profiles` 模式，用极薄的独立配置文件（`profiles.mjs` / JSON）声明模型 ID、BaseURL、协议类型与 Key 环境变量名，方便用户无缝切换 DeepSeek、OpenRouter、OpenAI、Anthropic 或本地 Ollama。
