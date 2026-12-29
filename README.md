<p align="center">
  <img src="public/icon.svg" width="72" height="72" alt="BentoVault" />
</p>

<h1 align="center">BentoVault</h1>

<p align="center">
  本地优先、全明文透明目录、跨端 Bento 网格个人笔记与参数文件工作台（Windows / Linux / Android）
</p>

---

## 核心特性

- **现代清爽 Bento 工作台**：多看板页签 + 桌面端 12 列自由拖拽缩放与 Android 端 1–2 列独立布局，互不打乱；浅色/深色主题自动切换，每张卡片支持自定义强调色与图标。
- **四大核心模块**：
  - **攻略与图文笔记块**：整页专注单篇笔记、所见即所得富文本 + Markdown 源码切换、标题下方跨库关联参数文件条、正文插入可跳转文件链接。
  - **万能文件归档块**：高频打开自动优先排序 + 置顶最前；`JSON / YAML / INI / CSV / 代码` 支持高亮编辑与结构化参数表格直览；支持图片 / PDF / 音视频 / Word (`.docx`) / Excel (`.xlsx`) 预览与调用本机默认程序打开。
  - **结构化速查表块**：表格 / 键值卡片双视图，自定义字段列，单元格一键复制。
  - **快捷指令与书签块**：跨平台通用网址书签与一键复制命令/文本片段。
- **全明文透明目录 + 自建 WebDAV 三方增量同步**：
  - 所有笔记（`.md`）、速查表（`.json`）与原始参数文件按真实目录结构存放，脱离软件仍可用任意编辑器直接打开；支持窗口切回焦点时自动感知外部修改。
  - 基于 ETag + SHA-256 三方清单增量同步，防误删、双端并发冲突保留副本不覆盖；超过阈值（默认 100 MB）的大文件按需索引下载，支持独立固定「离线常驻」。
  - WebDAV 凭证仅存本机独立配置文件，绝不写入同步仓库。
- **软件内自动更新**：桌面端集成 `tauri-plugin-updater` + `tauri-plugin-process` 签名校验一键升级，Android 端同源 `latest.json` 检测跳转下载新版 APK。
- **Agent 原生集成（MCP Server + 同源 CLI）**：开放 12 个防误删读写与跨库关联工具，支持 Claude Code / Codex / Cursor / T3 Code / Antigravity 直接替你整理仓库。

## 常用文档与命令

- 设计蓝图：[DESIGN.md](DESIGN.md)
- 自动更新与三端发版指南：[RELEASE_GUIDE.md](RELEASE_GUIDE.md)
- Agent（MCP / CLI）接入指南：[AGENT_INTEGRATION.md](AGENT_INTEGRATION.md)

```bash
# 前端本地开发预览
npm install
npm run dev

# 运行前端与 Rust 后端测试
npm test
cd src-tauri && cargo test

# 构建 Agent MCP Server & CLI
npm run build:agent

# 本地打包桌面原生安装包
npx tauri build
```
