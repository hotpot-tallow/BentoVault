import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { z } from 'zod';
import { boardTemplateIds } from '@/data/boardTemplates';
import { VaultAgentCore } from '@/agent/vaultCore';
import type { CardAccent, ModuleType } from '@/types/vault';

function parseVaultFlag(argv: string[]): string | undefined {
  const idx = argv.indexOf('--vault');
  if (idx >= 0 && argv[idx + 1]) return argv[idx + 1];
  return undefined;
}

function ok(data: unknown) {
  return {
    content: [{ type: 'text' as const, text: JSON.stringify(data, null, 2) }],
  };
}

function fail(err: unknown) {
  return {
    isError: true,
    content: [
      {
        type: 'text' as const,
        text: `错误: ${err instanceof Error ? err.message : String(err)}`,
      },
    ],
  };
}

const defaultVaultOverride = parseVaultFlag(process.argv.slice(2));

function getCore(vaultPath?: string): VaultAgentCore {
  return new VaultAgentCore(vaultPath || defaultVaultOverride);
}

const server = new McpServer({
  name: 'bentovault',
  version: '0.1.3',
});

server.tool(
  'vault_info',
  '获取 BentoVault 本地明文仓库概览（看板列表、各模块卡片 ID、类型、条目数与全部标签）。默认防误删，仅支持安全读写。',
  {
    vaultPath: z.string().optional().describe('可选：覆盖默认本地仓库路径'),
  },
  async ({ vaultPath }) => {
    try {
      return ok(getCore(vaultPath).getVaultInfo());
    } catch (e) {
      return fail(e);
    }
  },
);

server.tool(
  'vault_search',
  '使用 BentoVault 轻量元数据索引搜索看板、卡片标题、文件名、标签、备注与速查表字段。',
  {
    query: z.string().describe('搜索关键词（可留空并仅用筛选条件）'),
    moduleType: z
      .enum(['guide', 'cheatsheet', 'fileVault', 'shortcuts'])
      .optional()
      .describe('按模块类型过滤'),
    tag: z.string().optional().describe('按标签过滤'),
    boardId: z.string().optional().describe('按看板 ID 过滤'),
    limit: z.number().int().min(1).max(100).optional().describe('最大返回条数，默认 30'),
    vaultPath: z.string().optional(),
  },
  async ({ query, moduleType, tag, boardId, limit, vaultPath }) => {
    try {
      return ok(
        getCore(vaultPath).searchVault(
          query,
          { moduleTypes: moduleType ? [moduleType] : undefined, tag, boardId },
          limit ?? 30,
        ),
      );
    } catch (e) {
      return fail(e);
    }
  },
);

server.tool(
  'board_create',
  '在 BentoVault 中新建一个看板页签（如「项目参数」「AI 工具箱」）。',
  {
    name: z.string().optional().describe('看板名称，使用看板模板时可省略'),
    templateId: z.enum(boardTemplateIds).optional().describe(
      '看板模板：overview 首页总览、homelab 家庭机房、project 项目工作台、adventure 冒险手记、research 论文研读台、oncall 值班工具箱。省略则创建空白看板。',
    ),
    withExamples: z.boolean().optional().describe('附带可编辑的示例内容，默认仅创建空白骨架'),
    icon: z.string().optional().describe('Lucide 图标名，如 LayoutGrid / Cpu / Gamepad2 / Wrench'),
    description: z.string().optional().describe('看板简要说明'),
    vaultPath: z.string().optional(),
  },
  async ({ vaultPath, ...input }) => {
    try {
      return ok(getCore(vaultPath).createBoard(input));
    } catch (e) {
      return fail(e);
    }
  },
);

server.tool(
  'card_create',
  '在指定看板中自动排版并新增一个 Bento 模块卡片（攻略 guide / 速查表 cheatsheet / 文件归档 fileVault / 快捷指令 shortcuts）。',
  {
    boardId: z.string().min(1).describe('目标看板 ID（先用 vault_info 获取）'),
    type: z.enum(['guide', 'cheatsheet', 'fileVault', 'shortcuts']).describe('模块类型'),
    title: z.string().min(1).describe('模块标题'),
    subtitle: z.string().optional().describe('副标题说明'),
    icon: z.string().optional().describe('Lucide 图标名'),
    accent: z
      .enum(['slate', 'indigo', 'sky', 'emerald', 'amber', 'rose', 'violet', 'teal'])
      .optional()
      .describe('卡片强调色'),
    tags: z.array(z.string()).optional(),
    columns: z
      .array(
        z.object({
          id: z.string(),
          label: z.string(),
          copyable: z.boolean().optional(),
          monospace: z.boolean().optional(),
        }),
      )
      .optional()
      .describe('仅 cheatsheet 类型可选：自定义列定义'),
    vaultPath: z.string().optional(),
  },
  async ({ boardId, type, title, subtitle, icon, accent, tags, columns, vaultPath }) => {
    try {
      return ok(
        getCore(vaultPath).createCard({
          boardId,
          type: type as ModuleType,
          title,
          subtitle,
          icon,
          accent: accent as CardAccent | undefined,
          tags,
          columns,
        }),
      );
    } catch (e) {
      return fail(e);
    }
  },
);

server.tool(
  'guide_read',
  '读取单篇攻略笔记的完整 Markdown 正文、元信息与已关联的参数文件。',
  {
    cardId: z.string().optional().describe('攻略模块卡片 ID'),
    guideId: z.string().optional().describe('攻略 ID'),
    filePath: z.string().optional().describe('攻略相对路径，如 guides/nas-webdav-setup.md'),
    vaultPath: z.string().optional(),
  },
  async ({ cardId, guideId, filePath, vaultPath }) => {
    try {
      return ok(getCore(vaultPath).readGuide({ cardId, guideId, filePath }));
    } catch (e) {
      return fail(e);
    }
  },
);

server.tool(
  'guide_upsert',
  '在指定攻略模块中新建或更新一篇标准 Markdown 攻略笔记（自动写入明文 guides/*.md 并支持关联参数文件）。',
  {
    cardId: z.string().min(1).describe('目标攻略模块卡片 ID'),
    guideId: z.string().optional().describe('若填写则更新该已有攻略，留空则新建'),
    title: z.string().min(1).describe('攻略标题'),
    summary: z.string().optional().describe('简短摘要'),
    tags: z.array(z.string()).optional(),
    markdown: z.string().describe('标准 Markdown 正文'),
    append: z.boolean().optional().describe('更新已有攻略时为 true 则追加在末尾而非覆盖'),
    fileName: z.string().optional().describe('新建时自定义 .md 文件名'),
    linkedFiles: z
      .array(z.object({ cardId: z.string(), fileId: z.string() }))
      .optional()
      .describe('关联的参数文件引用列表'),
    vaultPath: z.string().optional(),
  },
  async (params) => {
    try {
      const { vaultPath, ...rest } = params;
      return ok(getCore(vaultPath).upsertGuide(rest));
    } catch (e) {
      return fail(e);
    }
  },
);

server.tool(
  'guide_link_files',
  '把任意看板文件库中的参数/归档文件关联到指定攻略标题下方，并可选在正文末尾插入可跳转链接。',
  {
    cardId: z.string().min(1).describe('攻略所属卡片 ID'),
    guideId: z.string().min(1).describe('攻略 ID'),
    fileRefs: z
      .array(z.object({ cardId: z.string(), fileId: z.string() }))
      .min(1)
      .describe('要关联的文件引用列表'),
    insertInlineLinks: z
      .boolean()
      .optional()
      .describe('是否同时在正文末尾插入可点击跳转的 Markdown 文件链接'),
    vaultPath: z.string().optional(),
  },
  async ({ cardId, guideId, fileRefs, insertInlineLinks, vaultPath }) => {
    try {
      return ok(
        getCore(vaultPath).linkFilesToGuide({ cardId, guideId, fileRefs, insertInlineLinks }),
      );
    } catch (e) {
      return fail(e);
    }
  },
);

server.tool(
  'file_read',
  '读取参数文件库中某个文件的元信息与文本内容（支持 JSON/YAML/INI/CONF/CSV/TXT/代码）。',
  {
    cardId: z.string().optional(),
    fileId: z.string().optional(),
    relativePath: z.string().optional().describe('如 files/core-params/compose-home-nas.yaml'),
    vaultPath: z.string().optional(),
  },
  async ({ cardId, fileId, relativePath, vaultPath }) => {
    try {
      return ok(getCore(vaultPath).readFile({ cardId, fileId, relativePath }));
    } catch (e) {
      return fail(e);
    }
  },
);

server.tool(
  'file_upsert_text',
  '在指定文件归档块中创建或更新文本/参数配置文件（JSON/YAML/INI/CSV/TXT/代码），直接以明文原始文件名写入 files/。',
  {
    cardId: z.string().min(1).describe('目标 fileVault 卡片 ID'),
    name: z.string().min(1).describe('带后缀的文件名，如 router.yaml / params.json / curve.csv'),
    content: z.string().describe('完整 UTF-8 文本内容'),
    note: z.string().optional().describe('文件用途备注'),
    tags: z.array(z.string()).optional(),
    pinnedTop: z.boolean().optional().describe('是否置顶到列表最前'),
    pinnedOffline: z.boolean().optional().describe('是否固定离线常驻'),
    vaultPath: z.string().optional(),
  },
  async (params) => {
    try {
      const { vaultPath, ...rest } = params;
      return ok(getCore(vaultPath).upsertTextFile(rest));
    } catch (e) {
      return fail(e);
    }
  },
);

server.tool(
  'file_import_local',
  '将本机磁盘上已有的任意文件（PDF / Word / Excel / 图片 / 压缩包 / 固件 / 配置）复制归档进指定文件库模块。',
  {
    cardId: z.string().min(1).describe('目标 fileVault 卡片 ID'),
    sourcePath: z.string().min(1).describe('本机源文件的绝对路径'),
    targetName: z.string().optional().describe('可选：归档后的新文件名'),
    note: z.string().optional().describe('文件备注说明'),
    tags: z.array(z.string()).optional(),
    pinnedTop: z.boolean().optional(),
    pinnedOffline: z.boolean().optional(),
    vaultPath: z.string().optional(),
  },
  async (params) => {
    try {
      const { vaultPath, ...rest } = params;
      return ok(getCore(vaultPath).importLocalFile(rest));
    } catch (e) {
      return fail(e);
    }
  },
);

server.tool(
  'cheatsheet_upsert_rows',
  '向指定结构化速查表模块新增或更新行数据（也支持顺带扩展新列），自动写入明文 tables/*.json。',
  {
    cardId: z.string().min(1).describe('目标 cheatsheet 卡片 ID'),
    addColumns: z
      .array(
        z.object({
          id: z.string(),
          label: z.string(),
          copyable: z.boolean().optional(),
          monospace: z.boolean().optional(),
        }),
      )
      .optional(),
    rows: z
      .array(
        z.object({
          id: z.string().optional().describe('传已有行 ID 则更新，留空则新增'),
          cells: z.record(z.string(), z.string()).describe('键为列 id，值为单元格文本'),
          note: z.string().optional(),
          tags: z.array(z.string()).optional(),
        }),
      )
      .min(1),
    vaultPath: z.string().optional(),
  },
  async (params) => {
    try {
      const { vaultPath, ...rest } = params;
      return ok(getCore(vaultPath).upsertCheatsheetRows(rest));
    } catch (e) {
      return fail(e);
    }
  },
);

server.tool(
  'shortcut_add',
  '向指定快捷指令模块添加一条跨平台网址书签（url）或一键复制命令/文本片段（snippet）。',
  {
    cardId: z.string().min(1).describe('目标 shortcuts 卡片 ID'),
    kind: z.enum(['url', 'snippet']),
    label: z.string().min(1).describe('显示名称'),
    value: z.string().min(1).describe('网址或一键复制内容'),
    note: z.string().optional(),
    icon: z.string().optional(),
    tags: z.array(z.string()).optional(),
    vaultPath: z.string().optional(),
  },
  async (params) => {
    try {
      const { vaultPath, ...rest } = params;
      return ok(getCore(vaultPath).addShortcut(rest));
    } catch (e) {
      return fail(e);
    }
  },
);

async function main() {
  const transport = new StdioServerTransport();
  await server.connect(transport);
}

main().catch((err) => {
  console.error('BentoVault MCP Server 启动失败:', err);
  process.exit(1);
});
