import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  normalizeRelPath,
  loadVaultSnapshotFromDisk,
  saveVaultSnapshotNonDestructive,
  VaultAgentCore,
} from '@/agent/vaultCore';
import { createSeedVault } from '@/data/seedVault';

const tempDirs: string[] = [];

function createTempVaultDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bentovault-agent-test-'));
  tempDirs.push(dir);
  const seed = createSeedVault();
  seed.vaultRootPath = dir;
  saveVaultSnapshotNonDestructive(dir, seed);
  return dir;
}

afterEach(() => {
  while (tempDirs.length) {
    const dir = tempDirs.pop()!;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe('VaultAgentCore (MCP + CLI shared engine)', () => {
  it('creates a detached homelab skeleton and reloads the empty table and modules', () => {
    const dir = createTempVaultDir();
    const core = new VaultAgentCore(dir);
    const board = core.createBoard({ templateId: 'homelab' });
    expect(board).toMatchObject({ name: '家庭机房', icon: 'Server', order: 4, createdCards: 4 });
    const reloaded = core.listBoards().find((b) => b.id === board.id)!;
    expect(reloaded.cards.map((c) => c.itemCount)).toEqual([0, 0, 0, 0]);
    const disk = loadVaultSnapshotFromDisk(dir);
    const cards = disk.cards.filter((c) => c.boardId === board.id);
    expect(cards.map((c) => c.title)).toEqual(['设备与端口', '配置快照', '管理入口', '维护手册']);
    expect(disk.boards.at(-1)).not.toHaveProperty('templateId');
    expect(disk.boards.at(-1)).not.toHaveProperty('createdCards');
    const table = JSON.parse(fs.readFileSync(path.join(dir, 'tables', cards[0].id + '.json'), 'utf8'));
    expect(table.rows).toEqual([]);
    expect(table.columns).toHaveLength(4);
    expect(cards[1].data).toMatchObject({ folderPath: 'files/' + cards[1].id, files: [] });
  });

  it('persists the overview starter files, Markdown and tables and reloads their contents', () => {
    const dir = createTempVaultDir();
    const core = new VaultAgentCore(dir);
    const board = core.createBoard({ templateId: 'overview', withExamples: true });
    expect(board).toMatchObject({ name: '首页总览', createdCards: 4 });
    const reloaded = core.listBoards().find((b) => b.id === board.id)!;
    expect(reloaded.cards).toHaveLength(4);
    expect(reloaded.cards.every((c) => c.itemCount > 0)).toBe(true);
    const cards = loadVaultSnapshotFromDisk(dir).cards.filter((c) => c.boardId === board.id);
    expect(cards.map((c) => c.type)).toEqual(['guide', 'fileVault', 'cheatsheet', 'shortcuts']);
    for (const card of cards) {
      if (card.type === 'guide') {
        for (const guide of card.data.guides) {
          const text = fs.readFileSync(path.join(dir, guide.filePath), 'utf8');
          expect(text).toContain(guide.title);
          expect(text).toBe(guide.markdown);
          expect(guide.filePath).toBe('guides/' + guide.id + '.md');
        }
      } else if (card.type === 'fileVault') {
        for (const file of card.data.files) {
          const bytes = fs.readFileSync(path.join(dir, file.relativePath));
          expect(bytes.length).toBeGreaterThan(0);
          expect(bytes.length).toBe(file.sizeBytes);
          expect(bytes.toString('utf8')).toBe(file.textContent);
          expect(file.relativePath).toBe('files/' + card.id + '/' + file.name);
        }
      } else if (card.type === 'cheatsheet') {
        const table = JSON.parse(fs.readFileSync(path.join(dir, card.data.tablePath), 'utf8'));
        expect(table).toEqual({ viewMode: 'table', columns: card.data.columns, rows: card.data.rows });
        expect(table.rows[0].cells.addr).toBe('192.168.10.1');
      }
    }
  });

  it('rejects unknown templates and missing names and respects explicit board fields', () => {
    const core = new VaultAgentCore(createTempVaultDir());
    expect(() => core.createBoard({ name: ' ' })).toThrow('看板名称不能为空');
    expect(() => core.createBoard({ templateId: 'constructor' as never })).toThrow('未知看板模板');
    expect(core.listBoards()).toHaveLength(4);
    const board = core.createBoard({ templateId: 'project', name: ' ', description: '', icon: 'Star' });
    expect(board).toMatchObject({ name: '项目工作台', description: '', icon: 'Star' });
    expect(core.createBoard({ name: '空白' })).not.toHaveProperty('createdCards');
  });

  it('rejects unregistered import and text targets and respects the desktop writer lock', () => {
    const dir = createTempVaultDir();
    const core = new VaultAgentCore(dir);
    const cardId = 'card-overview-files';
    const sourcePath = path.join(dir, 'free.txt');
    const target = path.join(dir, 'files/core-params/free.txt');
    fs.writeFileSync(sourcePath, 'import');
    fs.writeFileSync(target, 'unregistered');
    expect(() => core.importLocalFile({ cardId, sourcePath })).toThrow(/未登记/);
    expect(() => core.upsertTextFile({ cardId, name: 'free.txt', content: 'text' })).toThrow(/未登记/);
    expect(fs.readFileSync(target, 'utf8')).toBe('unregistered');
    const lock = path.join(dir, '.bentovault/write.lock');
    fs.writeFileSync(lock, 'desktop', { flag: 'wx' });
    expect(() => core.upsertTextFile({ cardId, name: 'new.txt', content: 'new' })).toThrow(/正在写入/);
    expect(fs.existsSync(path.join(dir, 'files/core-params/new.txt'))).toBe(false);
    expect(fs.readFileSync(lock, 'utf8')).toBe('desktop');
  });

  it('preflights metadata again before publishing imported bytes', () => {
    const dir = createTempVaultDir();
    const core = new VaultAgentCore(dir);
    const cardId = 'card-overview-files';
    const sourcePath = path.join(dir, 'sample.bin');
    fs.writeFileSync(sourcePath, 'original');
    const { file } = core.importLocalFile({ cardId, sourcePath });
    fs.writeFileSync(sourcePath, 'replacement');
    const board = path.join(dir, 'boards/board-overview.json');
    const read = fs.readFileSync;
    let reads = 0;
    const spy = vi.spyOn(fs, 'readFileSync').mockImplementation(((p: fs.PathOrFileDescriptor, ...args: unknown[]) => {
      if (p === board && ++reads === 2) fs.writeFileSync(board, '{bad');
      return Reflect.apply(read, fs, [p, ...args]);
    }) as typeof fs.readFileSync);
    try {
      expect(() => core.importLocalFile({ cardId, sourcePath })).toThrow(/看板文件 JSON 损坏/);
    } finally {
      spy.mockRestore();
    }
    expect(fs.readFileSync(path.join(dir, file.relativePath), 'utf8')).toBe('original');
  });

  it('validates JSON before publishing any guide and preserves concurrently updated tags', () => {
    const dir = createTempVaultDir();
    const base = loadVaultSnapshotFromDisk(dir);
    const next = structuredClone(base);
    const card = next.cards.find(c => c.id === 'card-overview-guide');
    if (card?.type !== 'guide') throw new Error('missing guide');
    const guide = card.data.guides[0];
    const body = path.join(dir, guide.filePath);
    const previous = fs.readFileSync(body, 'utf8');
    guide.markdown = '# agent';
    guide.title = 'Agent title';
    const board = path.join(dir, 'boards/board-overview.json');
    const data = JSON.parse(fs.readFileSync(board, 'utf8'));
    fs.writeFileSync(board, '{bad');
    expect(() => saveVaultSnapshotNonDestructive(dir, next, base)).toThrow(/看板文件 JSON 损坏/);
    expect(fs.readFileSync(body, 'utf8')).toBe(previous);
    data.cards.find((c: { id: string }) => c.id === card.id).data.guides[0].tags = ['desktop'];
    fs.writeFileSync(board, JSON.stringify(data));
    const table = path.join(dir, 'tables/homelab-services.json');
    const previousTable = fs.readFileSync(table, 'utf8');
    fs.writeFileSync(table, '{}');
    expect(() => saveVaultSnapshotNonDestructive(dir, next, base)).toThrow(/速查表 JSON 损坏/);
    expect(fs.readFileSync(body, 'utf8')).toBe(previous);
    fs.writeFileSync(table, previousTable);
    saveVaultSnapshotNonDestructive(dir, next, base);
    const merged = loadVaultSnapshotFromDisk(dir).cards.find(c => c.id === card.id);
    if (merged?.type !== 'guide') throw new Error('missing guide');
    expect(merged.data.guides[0]).toMatchObject({ title: 'Agent title', tags: ['desktop'], markdown: '# agent' });
  });

  it('preserves two insertions with the same ID and detects a new edit after reading a table', () => {
    const dir = createTempVaultDir();
    const base = loadVaultSnapshotFromDisk(dir);
    const next = structuredClone(base);
    const card = next.cards.find(c => c.id === 'card-overview-cheatsheet');
    if (card?.type !== 'cheatsheet') throw new Error('missing table');
    const table = path.join(dir, card.data.tablePath);
    const original = JSON.parse(fs.readFileSync(table, 'utf8'));
    card.data.rows.push({ id: 'shared', cells: { name: 'agent' } });
    original.rows.push({ id: 'shared', cells: { name: 'desktop' } });
    const changed = JSON.stringify(original);
    const read = fs.readFileSync;
    let reads = 0;
    const spy = vi.spyOn(fs, 'readFileSync').mockImplementation(((p: fs.PathOrFileDescriptor, ...args: unknown[]) => {
      if (p === table && ++reads === 2) fs.writeFileSync(table, changed);
      return Reflect.apply(read, fs, [p, ...args]);
    }) as typeof fs.readFileSync);
    try {
      expect(() => saveVaultSnapshotNonDestructive(dir, next, base)).toThrow(/提交前/);
    } finally {
      spy.mockRestore();
    }
    expect(fs.readFileSync(table, 'utf8')).toBe(changed);
    saveVaultSnapshotNonDestructive(dir, next, base);
    const rows = JSON.parse(fs.readFileSync(table, 'utf8')).rows as typeof card.data.rows;
    expect(rows.map(row => row.cells.name)).toEqual(expect.arrayContaining(['desktop', 'agent']));
    expect(new Set(rows.map(row => row.id)).size).toBe(rows.length);
  });

  it('reads vault overview, searches metadata, and creates boards & Bento cards cleanly', () => {
    const dir = createTempVaultDir();
    const core = new VaultAgentCore(dir);

    const info = core.getVaultInfo();
    expect(info.boardCount).toBe(4);
    expect(info.cardCount).toBeGreaterThanOrEqual(9);

    const search = core.searchVault('compose-home-nas');
    expect(search.hits.some((h) => h.title === 'compose-home-nas.yaml')).toBe(true);

    const board = core.createBoard({ name: 'AI 自动化', icon: 'Cpu', description: '由 Agent 维护' });
    const guideCard = core.createCard({
      boardId: board.id,
      type: 'guide',
      title: 'Agent 攻略库',
    });
    const fileCard = core.createCard({
      boardId: board.id,
      type: 'fileVault',
      title: 'Agent 参数库',
    });

    expect(guideCard.desktopLayout.x).toBe(0);
    expect(fileCard.desktopLayout.x).toBe(6);
    expect(fileCard.mobileLayout.order).toBe(1);
    expect(fs.existsSync(path.join(dir, 'boards', `${board.id}.json`))).toBe(true);
  });

  it('upserts guides, text parameter files, imports local files, links them, and updates sheets/shortcuts', () => {
    const dir = createTempVaultDir();
    const core = new VaultAgentCore(dir);

    // 1. Upsert text config file
    const fileRes = core.upsertTextFile({
      cardId: 'card-overview-files',
      name: 'agent-proxy.yaml',
      content: 'listen: 127.0.0.1:7890\nmode: rule\n',
      note: '代理核心配置',
      tags: ['代理', 'YAML'],
      pinnedTop: true,
    });
    expect(fileRes.action).toBe('created');
    expect(
      fs.readFileSync(path.join(dir, fileRes.file.relativePath), 'utf8'),
    ).toContain('127.0.0.1:7890');

    // 2. Import an external local binary file
    const externalBin = path.join(dir, 'external-sample.bin');
    fs.writeFileSync(externalBin, Buffer.from([1, 2, 3, 4, 5]));
    const imported = core.importLocalFile({
      cardId: 'card-overview-files',
      sourcePath: externalBin,
      note: '外部导入固件样例',
      tags: ['固件'],
    });
    expect(imported.file.sizeBytes).toBe(5);
    expect(fs.existsSync(path.join(dir, imported.file.relativePath))).toBe(true);

    // 3. Create guide & link parameter file with inline link
    const guideRes = core.upsertGuide({
      cardId: 'card-overview-guide',
      title: 'Agent 自动生成的部署笔记',
      summary: '由 MCP 工具自动整理',
      tags: ['AI', '部署'],
      markdown: '# 部署流程\n\n第一步检查配置。',
    });
    expect(guideRes.action).toBe('created');

    const linkRes = core.linkFilesToGuide({
      cardId: 'card-overview-guide',
      guideId: guideRes.guide.id,
      fileRefs: [{ cardId: 'card-overview-files', fileId: fileRes.file.id }],
      insertInlineLinks: true,
    });
    expect(linkRes.linkedCount).toBe(1);

    const readBack = core.readGuide({ guideId: guideRes.guide.id });
    expect(readBack.guide.markdown).toContain('#bentovault-file/card-overview-files/');
    expect(readBack.resolvedLinkedFiles[0].name).toBe('agent-proxy.yaml');

    // 4. Append to guide
    core.upsertGuide({
      cardId: 'card-overview-guide',
      guideId: guideRes.guide.id,
      title: 'Agent 自动生成的部署笔记',
      markdown: '## 补充说明\n\n追加段落。',
      append: true,
    });
    expect(core.readGuide({ guideId: guideRes.guide.id }).guide.markdown).toContain('追加段落');

    // 5. Upsert cheatsheet row & add shortcut
    const sheetRes = core.upsertCheatsheetRows({
      cardId: 'card-overview-cheatsheet',
      rows: [{ cells: { name: 'MCP 节点', addr: 'stdio://bentovault', proto: 'MCP', remark: '本地直连' } }],
    });
    expect(sheetRes.createdCount).toBe(1);

    const scRes = core.addShortcut({
      cardId: 'card-overview-shortcuts',
      kind: 'snippet',
      label: '检查 BentoVault 状态',
      value: 'npm run cli -- info',
    });
    expect(scRes.item.label).toBe('检查 BentoVault 状态');
  });

  it('enforces path-traversal protection and non-destructive disk writes', () => {
    const dir = createTempVaultDir();
    // Place an untouched user file inside files/
    const untouched = path.join(dir, 'files', 'core-params', 'keep-me-safe.txt');
    fs.writeFileSync(untouched, 'important-user-data', 'utf8');

    const core = new VaultAgentCore(dir);
    core.createBoard({ name: '新测试看板' });

    // Non-destructive save must NEVER delete pre-existing files on disk
    expect(fs.existsSync(untouched)).toBe(true);
    expect(fs.readFileSync(untouched, 'utf8')).toBe('important-user-data');

    expect(() => normalizeRelPath('../outside.md')).toThrow();
    expect(() => normalizeRelPath('guides/../../secret.txt')).toThrow();
  });

  it('handles Rust-serialized null fields without corrupting binary attachments and updates overwritten imports', () => {
    const dir = createTempVaultDir();

    // Simulate a Rust-written board JSON containing explicit `null` optional fields and a real binary file on disk
    const binRel = 'files/core-params/calibration.bin';
    const binPath = path.join(dir, binRel);
    const binPayload = Buffer.from([0xde, 0xad, 0xbe, 0xef, 0x01, 0x02]);
    fs.writeFileSync(binPath, binPayload);

    const boardPath = path.join(dir, 'boards', 'board-overview.json');
    const boardJson = JSON.parse(fs.readFileSync(boardPath, 'utf8'));
    const fvCard = boardJson.cards.find((c: { id: string }) => c.id === 'card-overview-files');
    fvCard.data.files.push({
      id: 'file-rust-bin',
      name: 'calibration.bin',
      relativePath: binRel,
      extension: 'bin',
      category: 'binary',
      mimeType: 'application/octet-stream',
      sizeBytes: binPayload.length,
      note: 'Rust saved binary',
      tags: ['固件'],
      updatedAt: new Date().toISOString(),
      syncState: 'synced',
      pinnedOffline: true,
      pinnedTop: false,
      openCount: 1,
      lastOpenedAt: null,
      textContent: null,
      previewDataUrl: null,
      binaryBase64: null,
    });
    fs.writeFileSync(boardPath, JSON.stringify(boardJson, null, 2), 'utf8');

    const core = new VaultAgentCore(dir);
    // Triggering a save via upsertGuide must NOT crash on `null` textContent or touch calibration.bin
    core.upsertGuide({
      cardId: 'card-overview-guide',
      title: '二进制兼容验证',
      markdown: '# OK',
    });
    expect(fs.readFileSync(binPath)).toEqual(binPayload);

    // Overwriting an existing same-name text file via importLocalFile must persist the NEW content
    const newYamlSrc = path.join(dir, 'incoming-nas.yaml');
    fs.writeFileSync(newYamlSrc, 'services:\n  updated: true\n', 'utf8');
    const reimported = core.importLocalFile({
      cardId: 'card-overview-files',
      sourcePath: newYamlSrc,
      targetName: 'compose-home-nas.yaml',
    });
    expect(reimported.action).toBe('updated');
    expect(
      fs.readFileSync(path.join(dir, 'files/core-params/compose-home-nas.yaml'), 'utf8'),
    ).toBe('services:\n  updated: true\n');
  });

  it('aborts strictly when a registered cheatsheet JSON is corrupt instead of overwriting with empty rows (P0-E)', () => {
    const dir = createTempVaultDir();
    const tblPath = path.join(dir, 'tables', 'homelab-services.json');
    const brokenRaw = '{"viewMode": "table", "columns": [';
    fs.writeFileSync(tblPath, brokenRaw, 'utf8');

    const core = new VaultAgentCore(dir);
    expect(() => core.createBoard({ name: '不应该成功写入' })).toThrow(/速查表文件 JSON 损坏/);
    // The original partially-written cheatsheet file on disk must remain untouched!
    expect(fs.readFileSync(tblPath, 'utf8')).toBe(brokenRaw);
  });

  it('preserves concurrent Desktop edits to untouched guides and cards during Agent writes (P0-3 reverse)', () => {
    const dir = createTempVaultDir();
    const baseSnap = createSeedVault();
    baseSnap.vaultRootPath = dir;
    const baseGuideCard = baseSnap.cards.find((c) => c.id === 'card-overview-guide')!;
    if (baseGuideCard.type !== 'guide') throw new Error('expected guide card');
    const firstGuidePath = path.join(dir, baseGuideCard.data.guides[0].filePath);
    const secondGuidePath = path.join(dir, baseGuideCard.data.guides[1].filePath);
    const diskBoardPath = path.join(dir, 'boards', 'board-overview.json');

    // Agent prepares an edit to the first guide ONLY (based on baseSnap)
    const agentSnap = structuredClone(baseSnap);
    const guideCard = agentSnap.cards.find((c) => c.id === 'card-overview-guide')!;
    if (guideCard.type !== 'guide') throw new Error('expected guide card');
    guideCard.data.guides[0].markdown = '# Agent 修改了第一篇攻略';

    // Desktop concurrently edits the second guide AND adds a new shortcut card to board-overview.json
    fs.writeFileSync(secondGuidePath, '# 桌面端并发编辑的第二篇攻略', 'utf8');
    const diskBoard = JSON.parse(fs.readFileSync(diskBoardPath, 'utf8'));
    diskBoard.cards.push({
      id: 'card-desktop-concurrent',
      boardId: 'board-overview',
      type: 'shortcuts',
      title: '桌面端并发新建卡片',
      icon: 'Zap',
      accent: 'amber',
      tags: [],
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
      desktopLayout: { x: 0, y: 6, w: 6, h: 2 },
      mobileLayout: { order: 9, colSpan: 2, height: 'compact' },
      data: { items: [] },
    });
    fs.writeFileSync(diskBoardPath, JSON.stringify(diskBoard, null, 2), 'utf8');

    // Agent commits with its loaded baseline -> MUST keep Desktop's second guide AND card-desktop-concurrent!
    saveVaultSnapshotNonDestructive(dir, agentSnap, baseSnap);

    expect(fs.readFileSync(firstGuidePath, 'utf8')).toBe('# Agent 修改了第一篇攻略');
    expect(fs.readFileSync(secondGuidePath, 'utf8')).toBe('# 桌面端并发编辑的第二篇攻略');
    const mergedBoard = JSON.parse(fs.readFileSync(diskBoardPath, 'utf8'));
    expect(
      mergedBoard.cards.some((c: { id: string }) => c.id === 'card-desktop-concurrent'),
    ).toBe(true);
  });

  it('3-way merges same-table concurrent rows, preserves same-guide conflicts, and aborts on post-load JSON corruption (P0-C)', () => {
    const dir = createTempVaultDir();
    const baseSnap = createSeedVault();
    baseSnap.vaultRootPath = dir;

    const sheetCard = baseSnap.cards.find((c) => c.id === 'card-overview-cheatsheet')!;
    if (sheetCard.type !== 'cheatsheet') throw new Error('expected cheatsheet card');
    const tblPath = path.join(dir, sheetCard.data.tablePath);
    const guideCard = baseSnap.cards.find((c) => c.id === 'card-overview-guide')!;
    if (guideCard.type !== 'guide') throw new Error('expected guide card');
    const guidePath = path.join(dir, guideCard.data.guides[0].filePath);

    // 1. Desktop concurrently appends row 'row-desktop' to the table AND edits guide[0]
    const diskTbl = JSON.parse(fs.readFileSync(tblPath, 'utf8'));
    diskTbl.rows.push({ id: 'row-desktop', cells: { name: 'Desktop Row' } });
    fs.writeFileSync(tblPath, JSON.stringify(diskTbl, null, 2), 'utf8');
    fs.writeFileSync(guidePath, '# Desktop concurrent edit', 'utf8');

    // Agent (from stale baseSnap) appends row 'row-agent' to the SAME table AND edits SAME guide[0]
    const agentSnap = structuredClone(baseSnap);
    const agentSheet = agentSnap.cards.find((c) => c.id === 'card-overview-cheatsheet')!;
    if (agentSheet.type !== 'cheatsheet') throw new Error('expected cheatsheet');
    agentSheet.data.rows.push({ id: 'row-agent', cells: { name: 'Agent Row' } });
    const agentGuide = agentSnap.cards.find((c) => c.id === 'card-overview-guide')!;
    if (agentGuide.type !== 'guide') throw new Error('expected guide');
    agentGuide.data.guides[0].markdown = '# Agent concurrent edit';

    saveVaultSnapshotNonDestructive(dir, agentSnap, baseSnap);

    // BOTH 'row-desktop' AND 'row-agent' MUST survive!
    const mergedTbl = JSON.parse(fs.readFileSync(tblPath, 'utf8'));
    const rowIds = mergedTbl.rows.map((r: { id: string }) => r.id);
    expect(rowIds).toContain('row-desktop');
    expect(rowIds).toContain('row-agent');

    // Same-guide concurrent edit MUST preserve Desktop's content as a conflict copy!
    expect(fs.readFileSync(guidePath, 'utf8')).toBe('# Agent concurrent edit');
    const mergedBoard = JSON.parse(
      fs.readFileSync(path.join(dir, 'boards', 'board-overview.json'), 'utf8'),
    );
    const mergedGuideCard = mergedBoard.cards.find(
      (c: { id: string }) => c.id === 'card-overview-guide',
    );
    const conflictGuide = mergedGuideCard.data.guides.find((g: { filePath: string }) =>
      g.filePath.includes('.conflict-local-'),
    );
    expect(conflictGuide).toBeDefined();
    expect(fs.readFileSync(path.join(dir, conflictGuide.filePath), 'utf8')).toBe(
      '# Desktop concurrent edit',
    );

    // 2. Corrupting vault.json or board JSON AFTER load MUST throw instead of overwriting!
    const corruptBoardPath = path.join(dir, 'boards', 'board-overview.json');
    fs.writeFileSync(corruptBoardPath, '{ broken-board', 'utf8');
    const agentSnap2 = structuredClone(baseSnap);
    agentSnap2.cards.find((c) => c.id === 'card-overview-shortcuts')!.title = '尝试写坏看板';
    expect(() => saveVaultSnapshotNonDestructive(dir, agentSnap2, baseSnap)).toThrow(
      /看板文件 JSON 损坏/,
    );
    expect(fs.readFileSync(corruptBoardPath, 'utf8')).toBe('{ broken-board');

    const corruptMetaPath = path.join(dir, 'vault.json');
    fs.writeFileSync(corruptMetaPath, '{ broken-meta', 'utf8');
    const agentSnap3 = structuredClone(baseSnap);
    agentSnap3.theme = 'dark';
    expect(() => saveVaultSnapshotNonDestructive(dir, agentSnap3, baseSnap)).toThrow(
      /vault\.json 损坏/,
    );
    expect(fs.readFileSync(corruptMetaPath, 'utf8')).toBe('{ broken-meta');
  });
});
