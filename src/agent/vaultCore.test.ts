import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  normalizeRelPath,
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
});
