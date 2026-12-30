# BentoVault Agent 接入指南（MCP Server + CLI）

BentoVault 提供**标准本地 stdio MCP Server** 与 **同源 CLI**，共享同一套非破坏性明文仓库读写引擎：

- **零依赖运行**：直接读写你的本地明文仓库目录，**BentoVault 软件未打开时也能干活**；软件开着时，切回 BentoVault 窗口会自动检测到 Agent 做的全部改动（新看板、新卡片、新攻略、新参数文件、速查表、快捷指令）并同步到 WebDAV。
- **自动定位仓库**：默认读取本机 Tauri 配置文件中的 `vaultRootPath`（Windows：`%APPDATA%\app.bentovault.desktop\device-config.json`；Linux：`~/.config/app.bentovault.desktop/device-config.json`），也支持通过 `--vault <路径>` 或环境变量 `BENTOVAULT_PATH` 显式指定。
- **安全防误删**：协议层只暴露读、搜索、新增、编辑、导入与关联工具，**不提供物理删除文件或看板的工具**，防止 Agent 误删你的重要攻略或参数文件。

---

## 一、构建 Agent 产物

每次更新 Agent 源码后执行一次即可（当前仓库已构建好）：

```powershell
npm run build:agent
```

产物位于：
- MCP Server：`dist-agent/mcp.mjs`
- CLI 工具：`dist-agent/cli.mjs`

---

## 二、MCP Server 接入配置（Claude Code / Codex / Cursor / Antigravity / T3 Code）

在支持 MCP 的客户端中添加本地 `stdio` Server：

```json
{
  "mcpServers": {
    "bentovault": {
      "command": "node",
      "args": [
        "C:/Users/Administrator/.t3/projects/project-2/dist-agent/mcp.mjs"
      ]
    }
  }
}
```

如需手动指定特定仓库目录，只需在 `args` 中加 `"--vault", "D:/MyBentoVault"` 或配置环境变量 `BENTOVAULT_PATH`。

### 开放给 Agent 的 12 个标准 MCP 工具

| 工具名 | 作用 |
| :--- | :--- |
| `vault_info` | 查看仓库路径、全部看板、卡片 ID、模块类型与标签 |
| `vault_search` | 轻量元数据索引搜索（标题、文件名、标签、备注、速查表） |
| `board_create` | 新建空白看板或套用看板模板创建看板 |
| `card_create` | 在指定看板自动无碰撞排版新增 Bento 模块（攻略 / 速查表 / 文件库 / 快捷指令） |
| `guide_read` | 读取单篇攻略正文与已关联文件 |
| `guide_upsert` | 新建、更新或追加一篇 `.md` 攻略笔记 |
| `guide_link_files` | 把任意看板参数文件库的对应文件关联到攻略标题下（可选在正文插可跳转链接） |
| `file_read` | 读取文本/参数文件（JSON/YAML/INI/CSV/TXT/代码）内容与元信息 |
| `file_upsert_text` | 新建或更新文本/参数配置文件（明文写入 `files/`） |
| `file_import_local` | 将本机任意文件（PDF/Word/Excel/图片/压缩包/固件）复制归档进指定文件库 |
| `cheatsheet_upsert_rows` | 往结构化速查表新增/更新行（可选扩展列） |
| `shortcut_add` | 往快捷指令模块添加网址书签或一键复制命令 |

---

### 使用看板模板

`board_create` 的 `templateId` 和 CLI 的 `--template` 支持 `overview` 首页总览、`homelab` 家庭机房、`project` 项目工作台、`adventure` 冒险手记、`research` 论文研读台、`oncall` 值班工具箱。

指定模板后可省略名称，默认只创建空白骨架。传入 `{"templateId":"overview","withExamples":true}` 或添加 `--with-examples` 可附带示例内容。创建后的看板与模板相互独立。省略模板时需提供名称，仅创建空白看板。

## 三、CLI 命令行用法示例

```powershell
# 查看仓库概览与所有卡片 ID
npm run cli -- info

# 以默认名称创建空白骨架，或自定义名称并附带示例内容
npm run cli -- create-board --template homelab
npm run cli -- create-board --template overview --name "我的工作台" --with-examples

# 搜索参数文件
npm run cli -- search compose-home-nas --type fileVault

# 让脚本或终端 Agent 直接写入一篇攻略
npm run cli -- upsert-guide --card card-overview-guide --title "路由排错速记" --markdown "# 排错\n\n- [ ] 检查网线" --tags 网络,排错

# 直接归档或更新一个 YAML 参数文件
npm run cli -- upsert-file --card card-overview-files --name test.yaml --content "port: 8080" --note "测试端口" --pin

# 查看全部命令
npm run cli -- help
```
