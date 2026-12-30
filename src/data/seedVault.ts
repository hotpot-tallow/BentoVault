import type { VaultSnapshot } from '@/types/vault';
import { EMPTY_BOARD_HINT } from './boardTemplates';

const SAMPLE_WIRING_SVG = `data:image/svg+xml;utf8,${encodeURIComponent(
  `<svg xmlns="http://www.w3.org/2000/svg" width="840" height="440" viewBox="0 0 840 440">
    <rect width="840" height="440" rx="24" fill="#0F172A"/>
    <text x="44" y="64" fill="#F8FAFC" font-family="system-ui, sans-serif" font-size="24" font-weight="700">家庭 NAS + OpenWrt + 2.5G 拓扑速查图</text>
    <text x="44" y="92" fill="#94A3B8" font-family="system-ui, sans-serif" font-size="14">明文示意图 · 存放在 files/hardware/network-topology.svg</text>
    <rect x="48" y="138" width="190" height="112" rx="16" fill="#1E293B" stroke="#38BDF8" stroke-width="2"/>
    <text x="72" y="176" fill="#38BDF8" font-family="system-ui, sans-serif" font-size="16" font-weight="700">光猫（桥接）</text>
    <text x="72" y="204" fill="#CBD5E1" font-family="monospace" font-size="13">1000M FTTR</text>
    <text x="72" y="228" fill="#94A3B8" font-family="monospace" font-size="12">VLAN 41 / PPPoE</text>
    <line x1="238" y1="194" x2="322" y2="194" stroke="#38BDF8" stroke-width="2.5" stroke-dasharray="6 4"/>
    <rect x="322" y="138" width="204" height="112" rx="16" fill="#1E293B" stroke="#6366F1" stroke-width="2"/>
    <text x="346" y="176" fill="#818CF8" font-family="system-ui, sans-serif" font-size="16" font-weight="700">主路由 OpenWrt</text>
    <text x="346" y="204" fill="#CBD5E1" font-family="monospace" font-size="13">192.168.10.1</text>
    <text x="346" y="228" fill="#94A3B8" font-family="monospace" font-size="12">DHCP + WireGuard</text>
    <line x1="526" y1="194" x2="602" y2="194" stroke="#10B981" stroke-width="2.5"/>
    <rect x="602" y="138" width="190" height="112" rx="16" fill="#1E293B" stroke="#10B981" stroke-width="2"/>
    <text x="626" y="176" fill="#34D399" font-family="system-ui, sans-serif" font-size="16" font-weight="700">自建 NAS / WebDAV</text>
    <text x="626" y="204" fill="#CBD5E1" font-family="monospace" font-size="13">192.168.10.20</text>
    <text x="626" y="228" fill="#94A3B8" font-family="monospace" font-size="12">Alist :5244 / DAV</text>
    <rect x="48" y="294" width="744" height="96" rx="16" fill="#1E293B" stroke="#334155" stroke-width="1.5"/>
    <text x="76" y="330" fill="#F59E0B" font-family="system-ui, sans-serif" font-size="15" font-weight="600">三端同步路径（明文目录）</text>
    <text x="76" y="362" fill="#E2E8F0" font-family="monospace" font-size="13">https://nas.home.arpa:5244/dav/BentoVault/   ←   Windows · Linux · Android</text>
  </svg>`,
)}`;

const NOW = new Date();
const hoursAgo = (h: number) => new Date(NOW.getTime() - h * 3600 * 1000).toISOString();

export function createEmptyVault(rootPath = ''): VaultSnapshot {
  const created = new Date().toISOString();
  return {
    version: 1,
    vaultName: 'BentoVault',
    vaultRootPath: rootPath,
    theme: 'system',
    activeBoardId: 'board-overview',
    boards: [
      {
        id: 'board-overview',
        name: '首页总览',
        icon: 'LayoutGrid',
        description: EMPTY_BOARD_HINT,
        order: 0,
        createdAt: created,
        updatedAt: created,
      },
    ],
    cards: [],
    webdav: {
      enabled: false,
      endpointUrl: '',
      remoteBasePath: '/BentoVault',
      username: '',
      password: '',
      autoSyncOnOpen: true,
      autoPushOnEdit: true,
      allowSelfSignedTls: false,
      largeFileThresholdMb: 100,
    },
    syncStatus: {
      kind: 'offline',
      lastSyncedAt: null,
      pendingUploads: 0,
      message: '本地离线模式（可在设置中连接 WebDAV）',
      conflicts: [],
    },
  };
}

export function createSeedVault(): VaultSnapshot {
  return {
    version: 1,
    vaultName: 'BentoVault',
    vaultRootPath: '~/Documents/BentoVault',
    theme: 'system',
    activeBoardId: 'board-overview',
    boards: [
      {
        id: 'board-overview',
        name: '首页总览',
        icon: 'LayoutGrid',
        description: '高频置顶攻略、常用参数文件、设备速查与快捷指令总控台',
        order: 0,
        createdAt: hoursAgo(240),
        updatedAt: hoursAgo(1),
      },
      {
        id: 'board-hardware',
        name: '硬件与参数',
        icon: 'Cpu',
        description: '路由器、NAS、MCU 调试配置、PID 参数表与固件归档',
        order: 1,
        createdAt: hoursAgo(220),
        updatedAt: hoursAgo(2),
      },
      {
        id: 'board-gaming',
        name: '游戏与攻略',
        icon: 'Gamepad2',
        description: '长图文步骤攻略、配装速查表、Mod 列表与存档备份',
        order: 2,
        createdAt: hoursAgo(180),
        updatedAt: hoursAgo(5),
      },
      {
        id: 'board-toolbox',
        name: '日常工具箱',
        icon: 'Wrench',
        description: '跨平台书签入口、高频命令一键复制与运维速查卡片',
        order: 3,
        createdAt: hoursAgo(150),
        updatedAt: hoursAgo(3),
      },
    ],
    cards: [
      // ===================== Board 1: 首页总览 =====================
      {
        id: 'card-overview-guide',
        boardId: 'board-overview',
        type: 'guide',
        title: '置顶攻略与操作手册',
        subtitle: '常用环境搭建与排错流程，点开直接编辑标准 .md',
        icon: 'BookOpen',
        accent: 'indigo',
        tags: ['置顶', 'NAS', 'WebDAV', 'Linux'],
        createdAt: hoursAgo(120),
        updatedAt: hoursAgo(1),
        desktopLayout: { x: 0, y: 0, w: 6, h: 3 },
        mobileLayout: { order: 0, colSpan: 2, height: 'regular' },
        data: {
          activeGuideId: 'guide-webdav',
          guides: [
            {
              id: 'guide-webdav',
              title: '自建 NAS WebDAV 三端同步配置手册',
              filePath: 'guides/nas-webdav-setup.md',
              summary: 'OpenList / Alist + 反向代理 HTTPS + 局域网/公网分流完整步骤',
              tags: ['NAS', 'WebDAV', '同步'],
              updatedAt: hoursAgo(1),
              linkedFiles: [
                { cardId: 'card-overview-files', fileId: 'file-router-yaml' },
                { cardId: 'card-overview-files', fileId: 'file-topology-svg' },
              ],
              markdown: `# 自建 NAS WebDAV 三端同步配置手册

> 所有笔记、JSON/YAML 参数文件与附件均按**明文原始目录**存放在 \`/dav/BentoVault/\`，脱离软件也可直接查看。部署配置详见 [📎 compose-home-nas.yaml](#bentovault-file/card-overview-files/file-router-yaml) 与拓扑图 [📎 network-topology.svg](#bentovault-file/card-overview-files/file-topology-svg)。

## 一、上线前检查清单

- [x] 在 NAS 启用 Alist / OpenList 并挂载本地数据卷
- [x] 反向代理开启 HTTPS（支持内网自签名证书）
- [x] 在 BentoVault 设置中填入 WebDAV 地址并测试连通性
- [ ] 配置每日快照备份到冷备硬盘

## 二、推荐端口与分层阈值

| 服务项 | 端口 | 同步策略 | 备注 |
| :--- | :--- | :--- | :--- |
| WebDAV 入口 | \`5244\` | 增量同步 | 路径 \`/dav/BentoVault\` |
| 小文件/配置 | — | 全端离线缓存 | 默认 \`≤ 100 MB\` |
| 固件/大包 | — | 按需下载 | 点开自动拉取，可点星标常驻离线 |

## 三、排错要点

\`\`\`bash
# 验证 WebDAV PROPFIND 是否正常响应
curl -i -u admin:yourpass -X PROPFIND -H "Depth: 1" https://nas.home.arpa:5244/dav/BentoVault/
\`\`\`

1. 如果遇到 \`405 Method Not Allowed\`，请检查 Nginx 是否放行了 \`PROPFIND / MKCOL / MOVE\` 方法。
2. 多端同时离线修改同一篇攻略时，软件会保留 \`*.conflict-*.md\` 副本，不会静默覆盖。`,
            },
            {
              id: 'guide-linux-env',
              title: 'Linux 桌面端重装环境速配清单',
              filePath: 'guides/linux-desktop-bootstrap.md',
              summary: 'Arch / Ubuntu 新机初始化、字体渲染、输入法与 SSH 密钥恢复',
              tags: ['Linux', '重装', '效率'],
              updatedAt: hoursAgo(18),
              linkedFiles: [
                { cardId: 'card-hw-files', fileId: 'file-ini-oc' },
              ],
              markdown: `# Linux 桌面端重装环境速配清单

- [x] 配置国内镜像源与基础编译工具链
- [x] 安装中文字体（Noto Sans CJK + JetBrains Mono）
- [ ] 挂载 NAS WebDAV 并同步 \`BentoVault\` 目录
- [ ] 恢复 \`~/.ssh/config\` 与 GPG 公钥

## 常用检查命令

\`\`\`bash
fc-list :lang=zh | head -n 10
systemctl --user status pipewire
\`\`\``,
            },
          ],
        },
      },
      {
        id: 'card-overview-files',
        boardId: 'board-overview',
        type: 'fileVault',
        title: '高频参数文件库',
        subtitle: 'JSON / YAML / INI / CSV 点开直接高亮或表格直览并编辑',
        icon: 'FolderKanban',
        accent: 'sky',
        tags: ['参数', '配置', '高频'],
        createdAt: hoursAgo(110),
        updatedAt: hoursAgo(2),
        desktopLayout: { x: 6, y: 0, w: 6, h: 3 },
        mobileLayout: { order: 1, colSpan: 2, height: 'tall' },
        data: {
          folderPath: 'files/core-params',
          sortMode: 'frequent',
          files: [
            {
              id: 'file-router-yaml',
              name: 'compose-home-nas.yaml',
              relativePath: 'files/core-params/compose-home-nas.yaml',
              extension: 'yaml',
              category: 'config',
              mimeType: 'application/x-yaml',
              sizeBytes: 1184,
              note: '家庭 NAS 核心容器编排（Alist WebDAV + Caddy 反代）',
              tags: ['NAS', 'Docker', 'YAML'],
              updatedAt: hoursAgo(2),
              syncState: 'synced',
              pinnedOffline: true,
              pinnedTop: true,
              openCount: 18,
              lastOpenedAt: hoursAgo(0.5),
              textContent: `services:
  openlist:
    image: openlistteam/openlist:latest
    container_name: openlist-webdav
    restart: unless-stopped
    ports:
      - "5244:5244"
    volumes:
      - /mnt/nvme/openlist:/opt/openlist/data
      - /mnt/data/BentoVault:/vault
    environment:
      PUID: 1000
      PGID: 1000
      TZ: Asia/Shanghai

  caddy:
    image: caddy:2-alpine
    restart: unless-stopped
    ports:
      - "443:443"
    volumes:
      - ./Caddyfile:/etc/caddy/Caddyfile:ro
`,
            },
            {
              id: 'file-device-json',
              name: 'servo-pid-tuning.json',
              relativePath: 'files/core-params/servo-pid-tuning.json',
              extension: 'json',
              category: 'config',
              mimeType: 'application/json',
              sizeBytes: 742,
              note: '云台电机最终稳定版 PID 闭环参数（2026-12 实测）',
              tags: ['PID', '硬件', 'JSON'],
              updatedAt: hoursAgo(6),
              syncState: 'synced',
              pinnedOffline: true,
              openCount: 11,
              lastOpenedAt: hoursAgo(3),
              textContent: `{
  "profile": "gimbal-v3-stable",
  "sampleRateHz": 1000,
  "axes": {
    "pitch": { "kp": 14.8, "ki": 0.42, "kd": 1.15, "maxOutput": 0.85 },
    "roll":  { "kp": 12.2, "ki": 0.35, "kd": 0.96, "maxOutput": 0.80 },
    "yaw":   { "kp": 18.5, "ki": 0.50, "kd": 1.40, "maxOutput": 0.90 }
  },
  "filters": {
    "gyroLowPassHz": 95,
    "notchFilterHz": 210
  }
}`,
            },
            {
              id: 'file-volt-csv',
              name: 'battery-discharge-curve.csv',
              relativePath: 'files/core-params/battery-discharge-curve.csv',
              extension: 'csv',
              category: 'csv',
              mimeType: 'text/csv',
              sizeBytes: 512,
              note: '4S 锂电池 2C 放电电压/剩余电量对照参数表',
              tags: ['电池', 'CSV', '测试'],
              updatedAt: hoursAgo(12),
              syncState: 'synced',
              pinnedOffline: false,
              openCount: 6,
              lastOpenedAt: hoursAgo(9),
              textContent: `剩余电量(%),单节电压(V),4S总压(V),内阻参考(mΩ),建议动作
100%,4.20,16.80,14.2,满电可用
80%,4.02,16.08,14.5,正常运行
50%,3.84,15.36,15.1,标准巡航
25%,3.74,14.96,16.4,准备返航/保存
10%,3.65,14.60,19.8,立即告警降载
0%,3.50,14.00,24.0,保护截断`,
            },
            {
              id: 'file-topology-svg',
              name: 'network-topology.svg',
              relativePath: 'files/core-params/network-topology.svg',
              extension: 'svg',
              category: 'image',
              mimeType: 'image/svg+xml',
              sizeBytes: 3420,
              note: '家庭 2.5G 拓扑与 WebDAV 同步链路示意图',
              tags: ['网络', '示意图'],
              updatedAt: hoursAgo(20),
              syncState: 'synced',
              pinnedOffline: false,
              openCount: 3,
              lastOpenedAt: hoursAgo(15),
              previewDataUrl: SAMPLE_WIRING_SVG,
            },
          ],
        },
      },
      {
        id: 'card-overview-cheatsheet',
        boardId: 'board-overview',
        type: 'cheatsheet',
        title: '内网服务与设备速查表',
        subtitle: '点击带复制图标的单元格即可一键复制',
        icon: 'TableProperties',
        accent: 'emerald',
        tags: ['内网', 'IP', '速查'],
        createdAt: hoursAgo(100),
        updatedAt: hoursAgo(3),
        desktopLayout: { x: 0, y: 3, w: 7, h: 3 },
        mobileLayout: { order: 2, colSpan: 2, height: 'regular' },
        data: {
          tablePath: 'tables/homelab-services.json',
          viewMode: 'table',
          columns: [
            { id: 'name', label: '服务/设备' },
            { id: 'addr', label: '地址 / 端口', copyable: true, monospace: true },
            { id: 'proto', label: '协议' },
            { id: 'remark', label: '说明' },
          ],
          rows: [
            {
              id: 'r1',
              cells: {
                name: 'OpenWrt 主路由',
                addr: '192.168.10.1',
                proto: 'HTTPS / SSH',
                remark: 'PPPoE 拨号 + WireGuard',
              },
              tags: ['网络'],
            },
            {
              id: 'r2',
              cells: {
                name: 'NAS WebDAV',
                addr: 'https://nas.home.arpa:5244/dav',
                proto: 'WebDAV',
                remark: 'BentoVault 同步目录',
              },
              tags: ['NAS', 'WebDAV'],
            },
            {
              id: 'r3',
              cells: {
                name: 'Linux 开发主机',
                addr: 'ssh dev@192.168.10.35',
                proto: 'SSH',
                remark: 'Arch Linux · 编译机',
              },
              tags: ['Linux'],
            },
            {
              id: 'r4',
              cells: {
                name: 'PVE 宿主机',
                addr: 'https://192.168.10.10:8006',
                proto: 'WebUI',
                remark: '虚拟机集群管理',
              },
              tags: ['PVE'],
            },
          ],
        },
      },
      {
        id: 'card-overview-shortcuts',
        boardId: 'board-overview',
        type: 'shortcuts',
        title: '快捷入口与一键命令',
        subtitle: 'Win / Linux / Android 通用书签与高频指令',
        icon: 'Zap',
        accent: 'amber',
        tags: ['书签', '命令', '效率'],
        createdAt: hoursAgo(90),
        updatedAt: hoursAgo(1),
        desktopLayout: { x: 7, y: 3, w: 5, h: 3 },
        mobileLayout: { order: 3, colSpan: 2, height: 'regular' },
        data: {
          items: [
            {
              id: 'sc-1',
              kind: 'url',
              label: 'Alist WebDAV 管理面板',
              value: 'https://nas.home.arpa:5244',
              note: '检查文件与存储挂载状态',
              icon: 'HardDrive',
              tags: ['NAS'],
            },
            {
              id: 'sc-2',
              kind: 'url',
              label: 'OpenWrt 路由后台',
              value: 'http://192.168.10.1',
              note: 'DHCP 租约与防火墙规则',
              icon: 'Router',
              tags: ['网络'],
            },
            {
              id: 'sc-3',
              kind: 'snippet',
              label: 'SSH 连接编译机（附端口转发）',
              value: 'ssh -L 5173:127.0.0.1:5173 dev@192.168.10.35',
              note: '一键复制终端命令',
              icon: 'Terminal',
              tags: ['SSH', 'Linux'],
            },
            {
              id: 'sc-4',
              kind: 'snippet',
              label: 'FFmpeg 无损裁切片段模板',
              value: 'ffmpeg -ss 00:01:15 -to 00:02:40 -i input.mp4 -c copy clip.mp4',
              note: '攻略视频截取常用命令',
              icon: 'Scissors',
              tags: ['FFmpeg'],
            },
          ],
        },
      },

      // ===================== Board 2: 硬件与参数 =====================
      {
        id: 'card-hw-files',
        boardId: 'board-hardware',
        type: 'fileVault',
        title: '固件、配置与工程归档',
        subtitle: '包含小文件离线直览与 >100MB 大文件按需懒加载示例',
        icon: 'HardDriveDownload',
        accent: 'teal',
        tags: ['固件', 'INI', '硬件'],
        createdAt: hoursAgo(200),
        updatedAt: hoursAgo(4),
        desktopLayout: { x: 0, y: 0, w: 7, h: 4 },
        mobileLayout: { order: 0, colSpan: 2, height: 'tall' },
        data: {
          folderPath: 'files/hardware',
          sortMode: 'frequent',
          files: [
            {
              id: 'file-ini-oc',
              name: 'gpu-undervolt-profile.ini',
              relativePath: 'files/hardware/gpu-undervolt-profile.ini',
              extension: 'ini',
              category: 'config',
              mimeType: 'text/plain',
              sizeBytes: 428,
              note: 'RTX 4070 Ti 降压超频稳定档位参数（满载降 45W）',
              tags: ['超频', 'INI', 'PC'],
              updatedAt: hoursAgo(8),
              syncState: 'synced',
              pinnedOffline: true,
              pinnedTop: true,
              openCount: 9,
              lastOpenedAt: hoursAgo(4),
              textContent: `[Profile_Quiet_Daily]
CoreClockMHz = 2745
VoltageMV = 965
MemoryOffsetMHz = +1000
PowerLimitPct = 85
FanCurve = 40:30,55:42,68:58,76:75

[Profile_Benchmark]
CoreClockMHz = 2895
VoltageMV = 1050
MemoryOffsetMHz = +1400
PowerLimitPct = 100`,
            },
            {
              id: 'file-fw-bin',
              name: 'openwrt-24.10-x86-64-squashfs.img.gz',
              relativePath: 'files/hardware/openwrt-24.10-x86-64-squashfs.img.gz',
              extension: 'gz',
              category: 'binary',
              mimeType: 'application/gzip',
              sizeBytes: 50960793, // ~48.6 MB -> triggers tiered lazy sync demo!
              note: '稳定版软路由自编译镜像（含 WireGuard + PassWall + 2.5G 驱动）',
              tags: ['固件', 'OpenWrt', '大文件'],
              updatedAt: hoursAgo(30),
              syncState: 'remote-only',
              pinnedOffline: false,
              openCount: 2,
              lastOpenedAt: hoursAgo(28),
            },
            {
              id: 'file-cad-zip',
              name: 'nas-enclosure-v2-step.zip',
              relativePath: 'files/hardware/nas-enclosure-v2-step.zip',
              extension: 'zip',
              category: 'binary',
              mimeType: 'application/zip',
              sizeBytes: 18454937, // ~17.6 MB
              note: '4 盘位 3D 打印机箱 STEP 结构文件与螺丝清单',
              tags: ['CAD', '3D打印', '压缩包'],
              updatedAt: hoursAgo(50),
              syncState: 'remote-only',
              pinnedOffline: false,
              openCount: 1,
              lastOpenedAt: hoursAgo(48),
            },
          ],
        },
      },
      {
        id: 'card-hw-cheatsheet',
        boardId: 'board-hardware',
        type: 'cheatsheet',
        title: 'ESP32-S3 引脚定义速查',
        subtitle: '常用外设接线对照，避免踩 Strapping 引脚坑',
        icon: 'CircuitBoard',
        accent: 'violet',
        tags: ['ESP32', 'GPIO', '嵌入式'],
        createdAt: hoursAgo(190),
        updatedAt: hoursAgo(10),
        desktopLayout: { x: 7, y: 0, w: 5, h: 4 },
        mobileLayout: { order: 1, colSpan: 2, height: 'regular' },
        data: {
          tablePath: 'tables/esp32s3-pins.json',
          viewMode: 'kv',
          columns: [
            { id: 'pin', label: '引脚', copyable: true, monospace: true },
            { id: 'func', label: '推荐用途' },
            { id: 'warn', label: '注意事项' },
          ],
          rows: [
            { id: 'p1', cells: { pin: 'GPIO 8 / 9', func: 'I2C SDA / SCL', warn: '安全通用，支持内部上拉' } },
            { id: 'p2', cells: { pin: 'GPIO 10~13', func: 'SPI CS / MOSI / CLK / MISO', warn: '高速 OLED / SD 卡首选' } },
            { id: 'p3', cells: { pin: 'GPIO 0 / 45 / 46', func: 'Strapping 引导脚', warn: '避免外接强上/下拉' } },
            { id: 'p4', cells: { pin: 'GPIO 19 / 20', func: '原生 USB D- / D+', warn: '串口调试保留占用' } },
          ],
        },
      },

      // ===================== Board 3: 游戏与攻略 =====================
      {
        id: 'card-game-guide',
        boardId: 'board-gaming',
        type: 'guide',
        title: '黑神话 / 魂系高周目 Boss 攻略笔记',
        subtitle: '图文要点、阶段机制与逃课配装记录',
        icon: 'Swords',
        accent: 'rose',
        tags: ['攻略', 'Boss', '游戏'],
        createdAt: hoursAgo(160),
        updatedAt: hoursAgo(5),
        desktopLayout: { x: 0, y: 0, w: 7, h: 4 },
        mobileLayout: { order: 0, colSpan: 2, height: 'tall' },
        data: {
          activeGuideId: 'guide-boss-1',
          guides: [
            {
              id: 'guide-boss-1',
              title: '二郎显圣真君 · 稳定破盾轴攻略',
              filePath: 'guides/boss-erlang-strategy.md',
              summary: '芭蕉扇 + 禁字法/安身法双路线循环，稳定四段破盾',
              tags: ['Boss', '配装', '攻略'],
              updatedAt: hoursAgo(5),
              linkedFiles: [
                { cardId: 'card-game-saves', fileId: 'file-engine-ini' },
                { cardId: 'card-game-saves', fileId: 'file-save-zip' },
              ],
              markdown: `# 二郎显圣真君 · 稳定破盾轴攻略

## 战前准备清单

- [x] 法宝佩戴 **芭蕉扇**（核心破盾）
- [x] 精魄选 **幽魂** 或 **百目真人**（增伤）
- [x] 珍玩堆满 **气力恢复 + 棍势积攒**
- [ ] 备好 2 颗九转还魂丹防二阶段容错

## 四阶段循环节奏

1. **开局 100% 血量**：直接吹芭蕉扇削空第一条护盾，趁硬直打满轻棍攒三段蓄力重击。
2. **75% 飞天斧劈**：不要提前翻滚，盯紧斧头落地闪光瞬间侧闪，接定身补满棍势。
3. **50% 激光与剑雨**：绕圈疾跑躲激光，剑雨收尾红光闪避后继续开扇子。
4. **25% 斩杀期**：留满元气用大头撞击收尾。`,
            },
          ],
        },
      },
      {
        id: 'card-game-build',
        boardId: 'board-gaming',
        type: 'cheatsheet',
        title: '毕业配装与词条速查表',
        subtitle: '随时对照替换套装与伤害收益',
        icon: 'Sparkles',
        accent: 'amber',
        tags: ['配装', '数值', '游戏'],
        createdAt: hoursAgo(155),
        updatedAt: hoursAgo(7),
        desktopLayout: { x: 7, y: 0, w: 5, h: 2 },
        mobileLayout: { order: 1, colSpan: 2, height: 'regular' },
        data: {
          tablePath: 'tables/game-builds.json',
          viewMode: 'table',
          columns: [
            { id: 'slot', label: '部位' },
            { id: 'item', label: '装备' },
            { id: 'effect', label: '核心效果' },
          ],
          rows: [
            { id: 'g1', cells: { slot: '法宝', item: '芭蕉扇', effect: '持续削韧 + 破盾' } },
            { id: 'g2', cells: { slot: '套装', item: '金身四件套', effect: '暴击快速充能元气' } },
            { id: 'g3', cells: { slot: '酒食', item: '龙膏 + 紫纹缃核', effect: '增伤 + 减伤保命' } },
          ],
        },
      },
      {
        id: 'card-game-saves',
        boardId: 'board-gaming',
        type: 'fileVault',
        title: '存档与 Mod 配置备份',
        subtitle: '防止更新坏档，按日期留存备份与 INI 参数',
        icon: 'Archive',
        accent: 'slate',
        tags: ['存档', 'Mod', '备份'],
        createdAt: hoursAgo(150),
        updatedAt: hoursAgo(14),
        desktopLayout: { x: 7, y: 2, w: 5, h: 2 },
        mobileLayout: { order: 2, colSpan: 2, height: 'compact' },
        data: {
          folderPath: 'files/gaming',
          sortMode: 'frequent',
          files: [
            {
              id: 'file-engine-ini',
              name: 'Engine.ini',
              relativePath: 'files/gaming/Engine.ini',
              extension: 'ini',
              category: 'config',
              mimeType: 'text/plain',
              sizeBytes: 312,
              note: '关闭色差与动态模糊，帧率提升约 12%',
              tags: ['画质', 'INI'],
              updatedAt: hoursAgo(14),
              syncState: 'synced',
              pinnedOffline: true,
              openCount: 7,
              lastOpenedAt: hoursAgo(6),
              textContent: `[SystemSettings]
r.SceneColorFringeQuality=0
r.MotionBlurQuality=0
r.DepthOfFieldQuality=0
r.Tonemapper.Sharpen=0.6`,
            },
            {
              id: 'file-save-zip',
              name: 'ng-plus-chapter6-backup.sav',
              relativePath: 'files/gaming/ng-plus-chapter6-backup.sav',
              extension: 'sav',
              category: 'binary',
              mimeType: 'application/octet-stream',
              sizeBytes: 2457600,
              note: '二周目第六回隐藏 Boss 前干净存档',
              tags: ['存档'],
              updatedAt: hoursAgo(16),
              syncState: 'synced',
              pinnedOffline: true,
              openCount: 2,
              lastOpenedAt: hoursAgo(14),
            },
          ],
        },
      },

      // ===================== Board 4: 日常工具箱 =====================
      {
        id: 'card-tool-shortcuts',
        boardId: 'board-toolbox',
        type: 'shortcuts',
        title: '高频命令与运维书签',
        subtitle: '点一下直接复制，不用反复翻历史记录',
        icon: 'TerminalSquare',
        accent: 'indigo',
        tags: ['命令', 'Git', 'Docker'],
        createdAt: hoursAgo(140),
        updatedAt: hoursAgo(3),
        desktopLayout: { x: 0, y: 0, w: 6, h: 3 },
        mobileLayout: { order: 0, colSpan: 2, height: 'regular' },
        data: {
          items: [
            {
              id: 't1',
              kind: 'snippet',
              label: 'Docker 清理悬空镜像与缓存',
              value: 'docker system prune -af --volumes',
              note: '释放磁盘空间前先确认无停止态重要容器',
              icon: 'Trash2',
              tags: ['Docker'],
            },
            {
              id: 't2',
              kind: 'snippet',
              label: 'Git 优雅查看近 15 条分支图',
              value: 'git log --oneline --graph --decorate -n 15',
              note: '跨平台通用命令',
              icon: 'GitBranch',
              tags: ['Git'],
            },
            {
              id: 't3',
              kind: 'url',
              label: 'Tauri v2 官方文档',
              value: 'https://v2.tauri.app/',
              note: 'Phase 2 桌面与 Android 构建参考',
              icon: 'BookMarked',
              tags: ['开发'],
            },
          ],
        },
      },
      {
        id: 'card-tool-cheatsheet',
        boardId: 'board-toolbox',
        type: 'cheatsheet',
        title: '常用正则表达式与快捷键',
        subtitle: '日常编辑和日志排查速查',
        icon: 'Command',
        accent: 'sky',
        tags: ['正则', '快捷键'],
        createdAt: hoursAgo(135),
        updatedAt: hoursAgo(9),
        desktopLayout: { x: 6, y: 0, w: 6, h: 3 },
        mobileLayout: { order: 1, colSpan: 2, height: 'regular' },
        data: {
          tablePath: 'tables/quick-regex.json',
          viewMode: 'table',
          columns: [
            { id: 'scene', label: '场景' },
            { id: 'pattern', label: '表达式 / 快捷键', copyable: true, monospace: true },
            { id: 'desc', label: '用途' },
          ],
          rows: [
            { id: 'rx1', cells: { scene: '全局索引搜索', pattern: 'Ctrl + K', desc: '秒搜看板、卡片、文件名与速查表' } },
            { id: 'rx2', cells: { scene: '匹配 IPv4', pattern: '\\b(?:\\d{1,3}\\.){3}\\d{1,3}\\b', desc: '日志快速提取 IP' } },
            { id: 'rx3', cells: { scene: '去除空行', pattern: '^\\s*$\\n', desc: '整理配置文件冗余空白' } },
          ],
        },
      },
    ],
    webdav: {
      enabled: true,
      endpointUrl: 'https://nas.home.arpa:5244/dav',
      remoteBasePath: '/BentoVault',
      username: 'vault-sync',
      password: '',
      autoSyncOnOpen: true,
      autoPushOnEdit: true,
      allowSelfSignedTls: true,
      largeFileThresholdMb: 100,
    },
    syncStatus: {
      kind: 'conflict',
      lastSyncedAt: hoursAgo(0.25),
      pendingUploads: 0,
      message: '已连接自建 WebDAV · 检测到 1 个多端冲突副本待确认',
      conflicts: [
        {
          id: 'conflict-1',
          relativePath: 'guides/nas-webdav-setup.md',
          cardId: 'card-overview-guide',
          boardId: 'board-overview',
          title: '自建 NAS WebDAV 三端同步配置手册',
          localDevice: 'Windows-PC',
          remoteDevice: 'Android-Phone',
          localUpdatedAt: hoursAgo(1),
          remoteUpdatedAt: hoursAgo(0.4),
          localPreview: `- [x] 在 BentoVault 设置中填入 WebDAV 地址并测试连通性\n- [ ] 配置每日快照备份到冷备硬盘\n\n> 本地修改：补充了 Nginx PROPFIND 405 排错说明。`,
          remotePreview: `- [x] 在 BentoVault 设置中填入 WebDAV 地址并测试连通性\n- [x] 配置每日快照备份到冷备硬盘（已于手机端验收完成）\n\n> 手机端补充：外网 5G 下测速稳定 18MB/s，大文件建议阈值保持 100MB。`,
          conflictCopyPath: 'guides/nas-webdav-setup.conflict-Android-Phone.md',
        },
      ],
    },
  };
}
