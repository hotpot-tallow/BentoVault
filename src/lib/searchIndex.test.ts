import { describe, expect, it } from 'vitest';
import { createSeedVault } from '@/data/seedVault';
import {
  classifyFileByExtension,
  collectAllVaultFiles,
  filterGuides,
  filterVaultFiles,
  findGuidesLinkingFile,
  formatFileLinkHref,
  parseFileLinkHref,
  parseIniLikeConfig,
  sortVaultFiles,
} from '@/lib/fileUtils';
import { LightweightSearchIndex } from '@/lib/searchIndex';

describe('LightweightSearchIndex', () => {
  it('finds boards, cards, files, cheatsheet fields, tags, and shortcuts', () => {
    const vault = createSeedVault();
    const index = new LightweightSearchIndex(vault);

    const yamlHits = index.search('compose-home-nas');
    expect(yamlHits.some((h) => h.kind === 'file' && h.title === 'compose-home-nas.yaml')).toBe(true);

    const ipHits = index.search('192.168.10.1');
    expect(ipHits.some((h) => h.kind === 'cheatsheet-row')).toBe(true);

    const tagHits = index.search('', { tag: 'WebDAV' });
    expect(tagHits.length).toBeGreaterThan(0);
    expect(tagHits.every((h) => h.tags.includes('WebDAV'))).toBe(true);
  });

  it('strictly avoids full-text scanning long markdown bodies and raw config contents', () => {
    const vault = createSeedVault();
    // Inject unique sentinel strings ONLY inside raw guide markdown and raw config file contents
    const guideCard = vault.cards.find((c) => c.type === 'guide');
    if (guideCard && guideCard.type === 'guide') {
      guideCard.data.guides[0].markdown += '\nSENTINEL_ONLY_IN_BODY_XYZ987';
    }
    const fileCard = vault.cards.find((c) => c.type === 'fileVault');
    if (fileCard && fileCard.type === 'fileVault') {
      fileCard.data.files[0].textContent = `${fileCard.data.files[0].textContent}\n# SENTINEL_ONLY_IN_FILE_CONTENT_ABC654`;
    }

    const index = new LightweightSearchIndex(vault);
    expect(index.search('SENTINEL_ONLY_IN_BODY_XYZ987')).toHaveLength(0);
    expect(index.search('SENTINEL_ONLY_IN_FILE_CONTENT_ABC654')).toHaveLength(0);
  });
});

describe('fileUtils', () => {
  it('classifies parameter, office, media, and binary files cleanly', () => {
    expect(classifyFileByExtension('router.yaml')).toBe('config');
    expect(classifyFileByExtension('Engine.ini')).toBe('config');
    expect(classifyFileByExtension('battery.csv')).toBe('csv');
    expect(classifyFileByExtension('manual.docx')).toBe('word');
    expect(classifyFileByExtension('sheet.xlsx')).toBe('excel');
    expect(classifyFileByExtension('firmware.bin')).toBe('binary');
  });

  it('parses INI sections into structured rows', () => {
    const rows = parseIniLikeConfig('[Profile]\nCoreClock=2745\n# comment\nVoltage=965');
    expect(rows).toEqual([
      { section: 'Profile', key: 'CoreClock', value: '2745' },
      { section: 'Profile', key: 'Voltage', value: '965' },
    ]);
  });

  it('sorts files by pinnedTop first, then openCount/recency or name', () => {
    const vault = createSeedVault();
    const fileCard = vault.cards.find((c) => c.id === 'card-overview-files');
    expect(fileCard?.type).toBe('fileVault');
    if (fileCard?.type !== 'fileVault') return;

    const frequent = sortVaultFiles(fileCard.data.files, 'frequent');
    expect(frequent.map((f) => f.id)).toEqual([
      'file-router-yaml',
      'file-device-json',
      'file-volt-csv',
      'file-topology-svg',
    ]);

    const boosted = fileCard.data.files.map((f) =>
      f.id === 'file-volt-csv' ? { ...f, openCount: 99 } : f,
    );
    const boostedOrder = sortVaultFiles(boosted, 'frequent');
    // pinnedTop ('file-router-yaml') stays first, followed by highest openCount ('file-volt-csv')
    expect(boostedOrder[0].id).toBe('file-router-yaml');
    expect(boostedOrder[1].id).toBe('file-volt-csv');

    const byName = sortVaultFiles(fileCard.data.files, 'name');
    expect(byName[0].id).toBe('file-router-yaml');
    expect(byName[1].id).toBe('file-volt-csv');
  });

  it('filters guides & files and round-trips cross-vault file links + backrefs', () => {
    const vault = createSeedVault();
    const guideCard = vault.cards.find((c) => c.id === 'card-overview-guide');
    const fileCard = vault.cards.find((c) => c.id === 'card-overview-files');
    expect(guideCard?.type).toBe('guide');
    expect(fileCard?.type).toBe('fileVault');
    if (guideCard?.type !== 'guide' || fileCard?.type !== 'fileVault') return;

    expect(filterGuides(guideCard.data.guides, 'WebDAV')).toHaveLength(1);
    expect(filterGuides(guideCard.data.guides, 'Arch')).toHaveLength(1);
    expect(filterVaultFiles(fileCard.data.files, 'PID JSON')).toHaveLength(1);

    const href = formatFileLinkHref('card-overview-files', 'file-router-yaml');
    expect(parseFileLinkHref(href)).toEqual({
      cardId: 'card-overview-files',
      fileId: 'file-router-yaml',
    });
    expect(parseFileLinkHref('https://example.com')).toBeNull();

    const catalog = collectAllVaultFiles(vault);
    expect(catalog.length).toBeGreaterThanOrEqual(9);

    const backrefs = findGuidesLinkingFile(vault, 'card-overview-files', 'file-router-yaml');
    expect(backrefs.some((b) => b.guide.id === 'guide-webdav')).toBe(true);
  });
});
