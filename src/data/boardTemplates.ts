import { classifyFileByExtension, formatFileLinkHref, getFileExtension, inferMimeType } from '@/lib/fileUtils';
import { createId } from '@/lib/utils';
import type {
  BaseBentoCard, BentoCard, Board, CheatsheetCardData, CheatsheetColumn, FileSortMode,
  LinkedFileRef, MobileGridItem, ShortcutItem, VaultFileItem, VaultSnapshot,
} from '@/types/vault';

export const boardTemplateIds = Object.freeze([
  'overview', 'homelab', 'project', 'adventure', 'research', 'oncall',
] as const);
export type BoardTemplateId = typeof boardTemplateIds[number];

type StarterGuide = {
  title: string;
  summary: string;
  tag: string;
  steps: string[];
  attachment?: string;
};
type StarterFile = Pick<VaultFileItem, 'name' | 'note'> & { textContent: string };
type TemplateCard = Pick<BaseBentoCard,
  'title' | 'subtitle' | 'icon' | 'accent' | 'tags' | 'desktopLayout' | 'mobileLayout'
> & (
  | { type: 'guide'; guides: StarterGuide[] }
  | { type: 'fileVault'; sortMode: FileSortMode; files: StarterFile[] }
  | { type: 'shortcuts'; items: Omit<ShortcutItem, 'id' | 'tags'>[] }
  | { type: 'cheatsheet'; viewMode: CheatsheetCardData['viewMode']; columns: CheatsheetColumn[]; rows: string[][] }
);

type Immutable<T> = { readonly [K in keyof T]: Immutable<T[K]> };
export type BoardTemplate = Immutable<{
  name: string;
  icon: string;
  description: string;
  cards: TemplateCard[];
}>;

function layout(
  x: number, y: number, w: number, h: number,
  order: number, colSpan: 1 | 2, height: MobileGridItem['height'],
) {
  return { desktopLayout: { x, y, w, h }, mobileLayout: { order, colSpan, height } };
}

function table(labels: string[], copyIndex: number) {
  return {
    type: 'cheatsheet' as const,
    viewMode: 'table' as const,
    columns: labels.map((label, i) => ({
      id: 'c' + i, label, copyable: i === copyIndex, monospace: i === copyIndex,
    })),
  };
}

function file(name: string, note: string, textContent: string): StarterFile {
  return { name, note, textContent };
}

function freezeTree<T extends object>(value: T): T {
  for (const child of Object.values(value)) {
    if (child && typeof child === 'object') freezeTree(child);
  }
  return Object.freeze(value);
}

export const boardTemplates = freezeTree<Readonly<Record<BoardTemplateId, BoardTemplate>>>({
  overview: {
    name: '首页总览', icon: 'LayoutGrid',
    description: '高频置顶攻略、常用参数文件、设备速查与快捷指令总控台',
    cards: [
      {
        type: 'guide', title: '置顶攻略与操作手册', icon: 'BookOpen', accent: 'indigo',
        subtitle: '常用环境搭建与排错流程，点开直接编辑标准 .md',
        tags: ['置顶', 'NAS', 'WebDAV', 'Linux'], ...layout(0, 0, 6, 3, 0, 2, 'regular'),
        guides: [
          {
            title: '自建 NAS WebDAV 三端同步配置手册', tag: 'WebDAV',
            summary: '核对挂载路径和同步目录，再从另一台设备检查结果。',
            steps: ['在 NAS 上核对数据卷挂载路径', '在设置中测试 WebDAV 连接', '新建一篇笔记，在另一台设备确认同步结果'],
            attachment: 'compose-home-nas.yaml',
          },
          {
            title: 'Linux 桌面端重装环境速配清单', tag: 'Linux',
            summary: '安装后逐项检查字体、挂载和备份。',
            steps: ['安装中文字体', '挂载网络存储', '核对备份任务的运行时间'],
          },
        ],
      },
      {
        type: 'fileVault', title: '高频参数文件库', icon: 'FolderKanban', accent: 'sky',
        subtitle: 'JSON / YAML / INI / CSV 点开直接高亮或表格直览并编辑',
        tags: ['参数', '配置', '高频'], ...layout(6, 0, 6, 3, 1, 2, 'tall'),
        sortMode: 'frequent',
        files: [
          file('compose-home-nas.yaml', '家庭 NAS · 本地挂载示例',
            'services:\n  openlist:\n    image: openlistteam/openlist:latest\n    ports:\n      - "127.0.0.1:5244:5244"\n    volumes:\n      - ./data:/opt/openlist/data\n'),
          file('devices.json', '常用设备地址', '{\n  "主路由": "192.168.10.1",\n  "NAS": "nas.home.arpa"\n}\n'),
          file('backup.csv', '备份周期', '目录,周期,保留份数\nguides,每天,7\nfiles,每周,4\n'),
        ],
      },
      {
        type: 'cheatsheet', title: '内网服务与设备速查表', icon: 'TableProperties', accent: 'emerald',
        subtitle: '点击带复制图标的单元格即可一键复制',
        tags: ['内网', 'IP', '速查'], ...layout(0, 3, 7, 3, 2, 2, 'regular'),
        viewMode: 'table',
        columns: [
          { id: 'name', label: '服务/设备' },
          { id: 'addr', label: '地址 / 端口', copyable: true, monospace: true },
          { id: 'proto', label: '协议' },
          { id: 'remark', label: '说明' },
        ],
        rows: [
          ['OpenWrt 主路由', '192.168.10.1', 'HTTPS / SSH', '家庭网关'],
          ['NAS WebDAV', 'https://nas.home.arpa:5244/dav', 'WebDAV', 'BentoVault 同步目录'],
          ['Linux 开发主机', '192.168.10.35', 'SSH', '编译机'],
          ['PVE 宿主机', 'https://192.168.10.10:8006', 'WebUI', '虚拟机集群管理'],
        ],
      },
      {
        type: 'shortcuts', title: '快捷入口与一键命令', icon: 'Zap', accent: 'amber',
        subtitle: 'Win / Linux / Android 通用书签与高频指令',
        tags: ['书签', '命令', '效率'], ...layout(7, 3, 5, 3, 3, 2, 'regular'),
        items: [
          { kind: 'url', label: 'WebDAV 管理面板', icon: 'HardDrive', value: 'https://nas.home.arpa:5244' },
          { kind: 'url', label: 'OpenWrt 路由后台', icon: 'Router', value: 'https://192.168.10.1' },
          { kind: 'snippet', label: '查看磁盘空间', icon: 'Terminal', value: 'df -h' },
          { kind: 'snippet', label: '查看 Git 历史', icon: 'GitBranch', value: 'git log --oneline -n 15' },
        ],
      },
    ],
  },
  homelab: {
    name: '家庭机房', icon: 'Server',
    description: '按设备查地址、找配置，检修时对照布线记录。',
    cards: [
      {
        ...table(['设备', '内网地址', '端口', '位置'], 1),
        title: '设备与端口', icon: 'Router', accent: 'teal', tags: ['设备', '内网'],
        ...layout(0, 0, 8, 4, 0, 2, 'tall'),
        rows: [
          ['主路由', '10.0.0.1', '443', '弱电箱'], ['交换机', '10.0.0.2', '443', '机柜 U1'],
          ['存储主机', '10.0.0.8', '5001', '机柜 U3'], ['媒体库', '10.0.0.9', '8096', '客厅'],
          ['打印机', '10.0.0.12', '631', '书房'], ['监控面板', '10.0.0.16', '3000', '机柜 U5'],
        ],
      },
      {
        type: 'fileVault', title: '配置快照', icon: 'HardDrive', accent: 'sky', tags: ['配置', '机房'],
        ...layout(8, 0, 4, 4, 1, 2, 'regular'), sortMode: 'recent',
        files: [
          file('router.conf', '主路由 · 升级前', '[lan]\naddress=10.0.0.1\nnetmask=255.255.255.0\n'),
          file('ports.csv', '交换机端口对照', '端口,设备,位置\n1,主路由,弱电箱\n2,存储主机,机柜 U3\n'),
          file('media.yaml', '媒体库设置', 'media:\n  port: 8096\n  library: /srv/media\n'),
          file('rack.md', '机柜布线图', '# 机柜布线\n\n主路由 → U1 交换机 → U3 存储主机\n'),
          file('leases.csv', '地址保留清单', '设备,内网地址\n存储主机,10.0.0.8\n媒体库,10.0.0.9\n'),
        ],
      },
      {
        type: 'shortcuts', title: '管理入口', icon: 'Globe', accent: 'indigo',
        subtitle: '局域网管理书签', tags: ['管理'], ...layout(0, 4, 5, 2, 2, 1, 'compact'),
        items: [
          { kind: 'url', label: '路由器', icon: 'Router', value: 'https://10.0.0.1' },
          { kind: 'url', label: '存储主机', icon: 'Database', value: 'https://10.0.0.8:5001' },
        ],
      },
      {
        type: 'guide', title: '维护手册', icon: 'Wrench', accent: 'amber',
        subtitle: '布线变更、检查与回退', tags: ['维护'], ...layout(5, 4, 7, 2, 3, 1, 'compact'),
        guides: [{
          title: '更换交换机前的检查', summary: '按端口拍照，核对标签后再切换。', tag: '布线',
          steps: ['拍照记录原有接线', '导出端口对照表', '换线后逐台确认管理地址可用'], attachment: 'ports.csv',
        }],
      },
    ],
  },
  project: {
    name: '项目工作台', icon: 'GitBranch',
    description: '从需求到交付，集中放置项目入口、脚本和交接材料。',
    cards: [
      {
        type: 'shortcuts', title: '项目导航', icon: 'GitBranch', accent: 'sky',
        subtitle: '仓库、任务、设计稿与预览站', tags: ['项目'], ...layout(0, 0, 12, 2, 0, 2, 'compact'),
        items: [
          { kind: 'url', label: '代码仓库', icon: 'GitBranch', value: 'https://git.example.org/atlas' },
          { kind: 'url', label: '任务看板', icon: 'LayoutGrid', value: 'https://issues.example.org/atlas' },
          { kind: 'url', label: '界面设计', icon: 'Layers', value: 'https://design.example.org/atlas' },
          { kind: 'url', label: '预览环境', icon: 'Globe', value: 'https://preview.example.org' },
        ],
      },
      {
        ...table(['任务', '命令', '执行目录'], 1),
        title: '开发脚本', icon: 'TerminalSquare', accent: 'indigo', tags: ['脚本'],
        ...layout(0, 2, 7, 4, 1, 2, 'tall'),
        rows: [
          ['装依赖', 'pnpm install', '根目录'], ['本地启动', 'pnpm dev', 'web'],
          ['类型检查', 'pnpm check', '根目录'], ['组件测试', 'pnpm test', 'ui'],
          ['构建预览', 'pnpm build', 'web'], ['查看改动', 'git diff', '根目录'],
        ],
      },
      {
        type: 'guide', title: '交接笔记', icon: 'BookMarked', accent: 'violet',
        subtitle: '环境准备与首次运行', tags: ['交接'], ...layout(7, 2, 5, 2, 2, 1, 'compact'),
        guides: [{
          title: '新成员首次启动', summary: '复制示例配置，切到本地数据。', tag: '入门',
          steps: ['核对项目指定的 Node 版本', '复制本地示例配置', '启动后用示例数据走通首页'],
          attachment: 'local.example.json',
        }],
      },
      {
        type: 'fileVault', title: '项目附件', icon: 'Box', accent: 'slate', tags: ['接口', '配置'],
        ...layout(7, 4, 5, 2, 3, 1, 'compact'), sortMode: 'name',
        files: [
          file('local.example.json', '本地环境样例', '{\n  "port": 5173,\n  "useMock": true\n}\n'),
          file('api-schema.yaml', '接口约定', 'project:\n  type: object\n  properties:\n    title:\n      type: string\n'),
        ],
      },
    ],
  },
  adventure: {
    name: '冒险手记', icon: 'Gamepad2',
    description: '记住上次探索到哪，按章节找路线、存档和模组。',
    cards: [
      {
        type: 'guide', title: '探索路线', icon: 'Swords', accent: 'rose',
        subtitle: '章节路线、错过的收集品与返回点', tags: ['路线', '收集'],
        ...layout(0, 0, 7, 6, 0, 2, 'tall'),
        guides: [
          {
            title: '第一章 · 风帆港', summary: '从西码头上岸，找到旧灯塔的钥匙。', tag: '主线',
            steps: ['在码头右侧问路', '沿防波堤走到尽头', '回到灯塔底层开门'],
          },
          {
            title: '第二章 · 云松营地', summary: '穿过松林，沿石阶绕到营地后方。', tag: '支线',
            steps: ['营地篝火旁接任务', '沿北坡找三枚松果', '回营地换取滑翔布'], attachment: 'ch02-camp.json',
          },
          {
            title: '第三章 · 暮色山口', summary: '黄昏前抵达山顶，点亮两座信标。', tag: '解谜',
            steps: ['从西坡上山', '依次点亮东、西信标', '沿光桥返回'], attachment: 'ch03-pass.json',
          },
          {
            title: '隐藏路线 · 潮汐洞窟', summary: '退潮后从石拱门下进入，带上提灯。', tag: '收集',
            steps: ['回到风帆港', '等待退潮', '穿过石拱门收集蓝晶'], attachment: 'map-ui.ini',
          },
        ],
      },
      {
        ...table(['素材', '坐标', '区域'], 1),
        title: '素材位置', icon: 'Sparkles', accent: 'amber', tags: ['素材'],
        ...layout(7, 0, 5, 2, 1, 2, 'compact'),
        rows: [['蓝晶', '18, 42', '洞窟'], ['松脂', '36, 07', '营地']],
      },
      {
        type: 'fileVault', title: '章节存档', icon: 'Archive', accent: 'violet', tags: ['存档'],
        ...layout(7, 2, 5, 2, 2, 1, 'compact'), sortMode: 'recent',
        files: [
          file('ch03-pass.json', '进入山口前', '{"chapter": 3, "checkpoint": "暮色山口", "slot": 2}\n'),
          file('ch02-camp.json', '营地支线后', '{"chapter": 2, "checkpoint": "云松营地", "slot": 1}\n'),
        ],
      },
      {
        type: 'fileVault', title: '模组设置', icon: 'Layers', accent: 'slate', tags: ['模组'],
        ...layout(7, 4, 5, 2, 3, 1, 'compact'), sortMode: 'name',
        files: [
          file('load-order.txt', '加载顺序', 'Core\nMapUI\nCampMarkers\n'),
          file('map-ui.ini', '地图缩放', '[Map]\nZoom=1.5\nShowCoordinates=true\n'),
        ],
      },
    ],
  },
  research: {
    name: '论文研读台', icon: 'BookMarked',
    description: '对照研究问题、方法和证据，保留原文与复现实验笔记。',
    cards: [
      {
        ...table(['文献代号', '研究问题', '方法', '证据位置', '待核实'], 0),
        title: '文献对照表', icon: 'TableProperties', accent: 'violet', tags: ['文献', '综述'],
        ...layout(0, 0, 12, 3, 0, 2, 'regular'),
        rows: [
          ['R01', '短时遮挡', '运动预测', '图 4', '遮挡时长'],
          ['R02', '定位噪声', '自适应滤波', '表 2', '传感器频率'],
          ['R03', '平台转向', '轨迹重规划', '图 7', '转弯半径'],
          ['R04', '近地失标', '惯性外推', '附录 B', '终点误差'],
        ],
      },
      {
        type: 'guide', title: '精读与复现', icon: 'BookOpen', accent: 'indigo',
        subtitle: '研究动机、推导与反例实验', tags: ['精读', '复现'], ...layout(0, 3, 7, 3, 1, 2, 'regular'),
        guides: [
          {
            title: 'R01 · 预测能撑过多久？', summary: '固定速度，逐步拉长遮挡时间。', tag: '实验',
            steps: ['固定速度和观测频率', '分别遮挡 5、10、20 帧', '比较恢复观测前的位置误差'],
            attachment: 'benchmark-metrics.csv',
          },
          {
            title: 'R02 · 噪声估计的前提', summary: '把不等间隔采样单独列为一组。', tag: '推导',
            steps: ['列出采样间隔假设', '逐项核对协方差维度', '加一组不规则时间戳测试'],
            attachment: 'timesteps.csv',
          },
        ],
      },
      {
        type: 'fileVault', title: '原文与数据', icon: 'Folder', accent: 'teal', tags: ['论文', '数据'],
        ...layout(7, 3, 5, 3, 2, 2, 'compact'), sortMode: 'name',
        files: [
          file('reading-notes.md', '原文核对清单', '# 待核对\n\n- [ ] R01 遮挡时长\n- [ ] R02 传感器频率\n'),
          file('benchmark-metrics.csv', '待填写的实验记录', '遮挡帧数,位置误差_m,备注\n5,,待测\n10,,待测\n20,,待测\n'),
          file('timesteps.csv', '复现用时间戳示例', 'frame,time_s\n0,0.00\n1,0.04\n2,0.10\n3,0.13\n'),
        ],
      },
    ],
  },
  oncall: {
    name: '值班工具箱', icon: 'TerminalSquare',
    description: '先看系统状态，再查日志位置、排查步骤和交班记录。',
    cards: [
      {
        type: 'shortcuts', title: '只读检查命令', icon: 'Terminal', accent: 'amber',
        subtitle: '复制到终端前请核对运行环境', tags: ['值班', 'Linux'], ...layout(0, 0, 5, 6, 0, 2, 'tall'),
        items: [
          { kind: 'snippet', label: '系统负载', icon: 'Terminal', value: 'uptime' },
          { kind: 'snippet', label: '磁盘余量', icon: 'HardDrive', value: 'df -h' },
          { kind: 'snippet', label: '内存概览', icon: 'Cpu', value: 'free -h' },
          { kind: 'snippet', label: '失败的服务', icon: 'Box', value: 'systemctl --failed' },
          { kind: 'snippet', label: '本次启动警告', icon: 'FileText', value: 'journalctl -b -p warning -n 50' },
          { kind: 'snippet', label: '容器资源快照', icon: 'Layers', value: 'docker stats --no-stream' },
        ],
      },
      {
        ...table(['服务', '日志路径'], 1),
        title: '日志位置', icon: 'Database', accent: 'emerald', tags: ['日志'],
        ...layout(5, 0, 7, 2, 1, 2, 'compact'),
        rows: [['网关', '/var/log/nginx/error.log'], ['应用', '/srv/atlas/logs/app.log']],
      },
      {
        type: 'guide', title: '排查步骤', icon: 'Wrench', accent: 'rose',
        subtitle: '症状、取证与交接要点', tags: ['排查'], ...layout(5, 2, 7, 2, 2, 1, 'compact'),
        guides: [{
          title: '网关返回 502', summary: '先记下请求时间，再对照两端日志。', tag: '网关',
          steps: ['记录时间、路径和请求编号', '比对网关和应用日志', '整理影响范围并交接'], attachment: 'errors-042.csv',
        }],
      },
      {
        type: 'fileVault', title: '交班附件', icon: 'FileText', accent: 'sky', tags: ['交班'],
        ...layout(5, 4, 7, 2, 3, 1, 'compact'), sortMode: 'recent',
        files: [
          file('shift-042.txt', '晚班 · 遗留事项', '待跟进：核对网关 502 发生时间与应用重启时间。\n下一班：补充影响范围。\n'),
          file('errors-042.csv', '脱敏错误样本', 'time,route,status,request_id\n20:15:00,/api/status,502,example-01\n'),
        ],
      },
    ],
  },
});

export function getBoardTemplate(id: BoardTemplateId): BoardTemplate {
  if (!Object.hasOwn(boardTemplates, id)) throw new Error('未知看板模板：' + id);
  return boardTemplates[id];
}

export function buildCardsFromTemplate(
  templateId: BoardTemplateId, boardId: string, { withExamples = false } = {},
): BentoCard[] {
  const { cards } = getBoardTemplate(templateId);
  const now = new Date().toISOString();
  // Resolve attachments before creating guides, regardless of their order in the layout.
  const refs = new Map<string, LinkedFileRef>();
  const modules = cards.map((spec) => {
    const id = createId('card');
    const files: VaultFileItem[] = [];
    if (withExamples && spec.type === 'fileVault') {
      for (const { name, note, textContent } of spec.files) {
        if (refs.has(name)) throw new Error('模板附件名称重复：' + name);
        const fileId = createId('file');
        refs.set(name, { cardId: id, fileId });
        const extension = getFileExtension(name);
        files.push({
          id: fileId, name, note, textContent, relativePath: 'files/' + id + '/' + name,
          extension, category: classifyFileByExtension(name), mimeType: inferMimeType(extension),
          sizeBytes: new TextEncoder().encode(textContent).length, syncState: 'synced',
          pinnedOffline: false, updatedAt: now, tags: [],
        });
      }
    }
    return { id, spec, files };
  });

  return modules.map(({ id, spec, files }): BentoCard => {
    const base = {
      id, boardId, title: spec.title, subtitle: spec.subtitle, icon: spec.icon, accent: spec.accent,
      tags: [...spec.tags], desktopLayout: { ...spec.desktopLayout }, mobileLayout: { ...spec.mobileLayout },
      createdAt: now, updatedAt: now,
    };
    switch (spec.type) {
      case 'guide': {
        const guides = withExamples ? spec.guides.map(({ title, summary, steps, tag, attachment }) => {
          const guideId = createId('guide');
          let markdown = '# ' + title + '\n\n' + steps.map((step) => '- [ ] ' + step).join('\n');
          const linkedFiles: LinkedFileRef[] = [];
          if (attachment) {
            const ref = refs.get(attachment);
            if (!ref) throw new Error('模板附件不存在：' + attachment);
            linkedFiles.push({ ...ref });
            markdown += '\n\n[' + attachment + '](' + formatFileLinkHref(ref.cardId, ref.fileId) + ')';
          }
          return {
            id: guideId, filePath: 'guides/' + guideId + '.md', updatedAt: now,
            title, summary, tags: [tag], markdown, linkedFiles,
          };
        }) : [];
        return { ...base, type: spec.type, data: { guides, activeGuideId: guides[0]?.id } };
      }
      case 'fileVault':
        return { ...base, type: spec.type, data: { folderPath: 'files/' + id, sortMode: spec.sortMode, files } };
      case 'cheatsheet': {
        const columns = spec.columns.map((column) => ({ ...column }));
        const rows = withExamples ? spec.rows.map((values) => ({
          id: createId('row'),
          cells: Object.fromEntries(columns.map((column, i) => [column.id, values[i]])),
        })) : [];
        return {
          ...base, type: spec.type,
          data: { tablePath: 'tables/' + id + '.json', viewMode: spec.viewMode, columns, rows },
        };
      }
      case 'shortcuts': {
        const items = withExamples ? spec.items.map((item) => ({ ...item, id: createId('shortcut') })) : [];
        return { ...base, type: spec.type, data: { items } };
      }
    }
  });
}

export function instantiateBoardTemplate(
  templateId: BoardTemplateId,
  options: Partial<Pick<Board, 'name' | 'description' | 'icon' | 'order'>> & { withExamples?: boolean } = {},
): { board: Board; cards: BentoCard[] } {
  const template = getBoardTemplate(templateId);
  const now = new Date().toISOString();
  const board = {
    id: createId('board'), name: options.name?.trim() || template.name,
    description: options.description ?? template.description, icon: options.icon?.trim() || template.icon,
    order: options.order ?? 0, createdAt: now, updatedAt: now,
  };
  return { board, cards: buildCardsFromTemplate(templateId, board.id, options) };
}

export const EMPTY_BOARD_HINT = '点击右上角「添加模块」自由拼装你的个人工作台';

export function applyTemplateToEmptyBoard(
  snapshot: VaultSnapshot, boardId: string, templateId: BoardTemplateId, options?: { withExamples?: boolean },
): VaultSnapshot {
  const board = snapshot.boards.find((b) => b.id === boardId);
  if (!board || snapshot.activeBoardId !== boardId || snapshot.cards.some((c) => c.boardId === boardId)) {
    return snapshot;
  }
  const description = !board.description?.trim() || board.description === EMPTY_BOARD_HINT
    ? getBoardTemplate(templateId).description
    : board.description;
  return {
    ...snapshot,
    boards: snapshot.boards.map((b) => b.id === boardId
      ? { ...b, description, updatedAt: new Date().toISOString() } : b),
    cards: [...snapshot.cards, ...buildCardsFromTemplate(templateId, boardId, options)],
  };
}
