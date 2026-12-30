import fs from 'node:fs';
import { boardTemplateIds } from '@/data/boardTemplates';
import { VaultAgentCore } from '@/agent/vaultCore';
import type { CardAccent, ModuleType } from '@/types/vault';

function parseArgs(argv: string[]) {
  const flags: Record<string, string | boolean> = {};
  const positional: string[] = [];
  for (let i = 0; i < argv.length; i++) {
    const token = argv[i];
    if (token.startsWith('--')) {
      const key = token.slice(2);
      const next = argv[i + 1];
      if (key !== 'with-examples' && next && !next.startsWith('--')) {
        flags[key] = next;
        i += 1;
      } else {
        flags[key] = true;
      }
    } else {
      positional.push(token);
    }
  }
  return { command: positional[0] || 'help', args: positional.slice(1), flags };
}

function strFlag(flags: Record<string, string | boolean>, name: string): string | undefined {
  const v = flags[name];
  return typeof v === 'string' ? v : undefined;
}

function csvFlag(flags: Record<string, string | boolean>, name: string): string[] | undefined {
  const v = strFlag(flags, name);
  if (!v) return undefined;
  return v
    .split(/[，,]/)
    .map((s) => s.trim())
    .filter(Boolean);
}

function printHelp() {
  console.log(`BentoVault Agent CLI（同源非破坏性读写工具，默认防误删）

用法:
  node dist-agent/cli.mjs <command> [参数] [--vault <本地仓库目录>]

常用命令:
  info                                   查看仓库路径、看板与全部模块卡片 ID
  boards                                 列出所有看板及卡片树
  search <关键词> [--type guide|fileVault|cheatsheet|shortcuts] [--tag 标签]
  create-board [--name <名称>] [--icon 图标] [--desc 说明] [--template <id>] [--with-examples]
      空白看板须提供名称。看板模板默认创建空白骨架，--with-examples 附带示例内容。
      模板 ID：overview、homelab、project、adventure、research、oncall
  create-card --board <boardId> --type <类型> --title <标题> [--subtitle 副标题] [--accent 强调色]
  read-guide (--guide <guideId> | --path <guides/xxx.md>)
  upsert-guide --card <cardId> --title <标题> (--markdown <内容> | --markdown-file <路径>) [--guide <id>] [--summary 摘要] [--tags a,b] [--append]
  link-files --card <guideCardId> --guide <guideId> --refs <fileCardId:fileId,...> [--inline]
  read-file (--file <fileId> | --path <files/...>)
  upsert-file --card <fileCardId> --name <文件名> (--content <内容> | --content-file <路径>) [--note 备注] [--tags a,b] [--pin]
  import-file --card <fileCardId> --src <本机文件绝对路径> [--name 目标名] [--note 备注] [--tags a,b]
  upsert-rows --card <sheetCardId> --rows-json '[{"cells":{"name":"A","addr":"1.2.3.4"}}]'
  add-shortcut --card <shortcutCardId> --kind url|snippet --label <名称> --value <网址或命令> [--note 备注]
`);
}

function main() {
  const { command, args, flags } = parseArgs(process.argv.slice(2));
  if (command === 'help' || flags.help) {
    printHelp();
    return;
  }

  const core = new VaultAgentCore(strFlag(flags, 'vault'));

  let result: unknown;
  switch (command) {
    case 'info':
      result = core.getVaultInfo();
      break;
    case 'boards':
      result = core.listBoards();
      break;
    case 'search': {
      const q = args.join(' ');
      const t = strFlag(flags, 'type') as ModuleType | undefined;
      result = core.searchVault(q, {
        moduleTypes: t ? [t] : undefined,
        tag: strFlag(flags, 'tag'),
        boardId: strFlag(flags, 'board'),
      });
      break;
    }
    case 'create-board': {
      const templateId = boardTemplateIds.find((id) => id === flags.template);
      if (flags.template !== undefined && !templateId) throw new Error('请指定有效的看板模板 ID');
      result = core.createBoard({
        templateId,
        withExamples: flags['with-examples'] === true,
        name: strFlag(flags, 'name') || args[0] || '',
        icon: strFlag(flags, 'icon'),
        description: strFlag(flags, 'desc'),
      });
      break;
    }
    case 'create-card':
      result = core.createCard({
        boardId: strFlag(flags, 'board') || '',
        type: (strFlag(flags, 'type') || 'guide') as ModuleType,
        title: strFlag(flags, 'title') || '',
        subtitle: strFlag(flags, 'subtitle'),
        icon: strFlag(flags, 'icon'),
        accent: strFlag(flags, 'accent') as CardAccent | undefined,
        tags: csvFlag(flags, 'tags'),
      });
      break;
    case 'read-guide':
      result = core.readGuide({
        cardId: strFlag(flags, 'card'),
        guideId: strFlag(flags, 'guide'),
        filePath: strFlag(flags, 'path'),
      });
      break;
    case 'upsert-guide': {
      const mdFile = strFlag(flags, 'markdown-file');
      const markdown = mdFile ? fs.readFileSync(mdFile, 'utf8') : strFlag(flags, 'markdown') || '';
      result = core.upsertGuide({
        cardId: strFlag(flags, 'card') || '',
        guideId: strFlag(flags, 'guide'),
        title: strFlag(flags, 'title') || '',
        summary: strFlag(flags, 'summary'),
        tags: csvFlag(flags, 'tags'),
        markdown,
        append: Boolean(flags.append),
        fileName: strFlag(flags, 'filename'),
      });
      break;
    }
    case 'link-files': {
      const rawRefs = strFlag(flags, 'refs') || '';
      const fileRefs = rawRefs
        .split(',')
        .map((pair) => pair.trim())
        .filter(Boolean)
        .map((pair) => {
          const [cardId, fileId] = pair.split(':');
          if (!cardId || !fileId) throw new Error(`无效文件引用格式（需为 cardId:fileId）: ${pair}`);
          return { cardId, fileId };
        });
      result = core.linkFilesToGuide({
        cardId: strFlag(flags, 'card') || '',
        guideId: strFlag(flags, 'guide') || '',
        fileRefs,
        insertInlineLinks: Boolean(flags.inline),
      });
      break;
    }
    case 'read-file':
      result = core.readFile({
        cardId: strFlag(flags, 'card'),
        fileId: strFlag(flags, 'file'),
        relativePath: strFlag(flags, 'path'),
      });
      break;
    case 'upsert-file': {
      const contentFile = strFlag(flags, 'content-file');
      const content = contentFile ? fs.readFileSync(contentFile, 'utf8') : strFlag(flags, 'content') || '';
      result = core.upsertTextFile({
        cardId: strFlag(flags, 'card') || '',
        name: strFlag(flags, 'name') || '',
        content,
        note: strFlag(flags, 'note'),
        tags: csvFlag(flags, 'tags'),
        pinnedTop: flags.pin ? true : undefined,
      });
      break;
    }
    case 'import-file':
      result = core.importLocalFile({
        cardId: strFlag(flags, 'card') || '',
        sourcePath: strFlag(flags, 'src') || '',
        targetName: strFlag(flags, 'name'),
        note: strFlag(flags, 'note'),
        tags: csvFlag(flags, 'tags'),
        pinnedTop: flags.pin ? true : undefined,
      });
      break;
    case 'upsert-rows': {
      const rawRows = strFlag(flags, 'rows-json') || '[]';
      result = core.upsertCheatsheetRows({
        cardId: strFlag(flags, 'card') || '',
        rows: JSON.parse(rawRows),
      });
      break;
    }
    case 'add-shortcut':
      result = core.addShortcut({
        cardId: strFlag(flags, 'card') || '',
        kind: (strFlag(flags, 'kind') || 'snippet') as 'url' | 'snippet',
        label: strFlag(flags, 'label') || '',
        value: strFlag(flags, 'value') || '',
        note: strFlag(flags, 'note'),
        icon: strFlag(flags, 'icon'),
        tags: csvFlag(flags, 'tags'),
      });
      break;
    default:
      throw new Error(`未知命令: ${command}（运行 help 查看所有支持命令）`);
  }

  console.log(JSON.stringify(result, null, 2));
}

try {
  main();
} catch (err) {
  console.error(`错误: ${err instanceof Error ? err.message : String(err)}`);
  process.exit(1);
}
