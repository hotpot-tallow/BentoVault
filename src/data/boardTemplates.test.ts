import { describe, expect, it } from 'vitest';
import { icons } from '@/components/shared';
import { classifyFileByExtension, formatFileLinkHref, isEditableTextCategory } from '@/lib/fileUtils';
import { intersects } from '@/lib/layout';
import type { BentoCard } from '@/types/vault';
import {
  applyTemplateToEmptyBoard, boardTemplateIds, boardTemplates, buildCardsFromTemplate,
  getBoardTemplate, instantiateBoardTemplate,
} from './boardTemplates';
import { createEmptyVault, createSeedVault } from './seedVault';

function entries(card: BentoCard) {
  switch (card.type) {
    case 'guide': return card.data.guides;
    case 'fileVault': return card.data.files;
    case 'cheatsheet': return card.data.rows;
    case 'shortcuts': return card.data.items;
  }
}

function paths(card: BentoCard) {
  switch (card.type) {
    case 'guide': return card.data.guides.map((g) => g.filePath);
    case 'fileVault': return [card.data.folderPath, ...card.data.files.map((f) => f.relativePath)];
    case 'cheatsheet': return [card.data.tablePath];
    case 'shortcuts': return [];
  }
}

it('offers the six approved boards and matches the original overview', () => {
  expect(Object.keys(boardTemplates)).toEqual(boardTemplateIds);
  expect(boardTemplateIds).toEqual(['overview', 'homelab', 'project', 'adventure', 'research', 'oncall']);
  expect(boardTemplateIds.map((id) => getBoardTemplate(id).name)).toEqual([
    '首页总览', '家庭机房', '项目工作台', '冒险手记', '论文研读台', '值班工具箱',
  ]);
  const seed = createSeedVault();
  const { board, cards } = instantiateBoardTemplate('overview');
  const original = seed.boards[0];
  expect(board).toMatchObject({ name: original.name, icon: original.icon, description: original.description });
  expect(cards).toHaveLength(4);
  seed.cards.filter((c) => c.boardId === original.id).forEach((c, i) => {
    const { title, type, icon, accent, tags, subtitle, desktopLayout, mobileLayout } = c;
    expect(cards[i]).toMatchObject({ title, type, icon, accent, tags, subtitle, desktopLayout, mobileLayout });
    if (c.type === 'cheatsheet') {
      expect(cards[i].data).toMatchObject({ viewMode: c.data.viewMode, columns: c.data.columns });
    }
    if (c.type === 'fileVault') expect(cards[i].data).toMatchObject({ sortMode: 'frequent' });
  });
});

describe.each(boardTemplateIds)('%s', (id) => {
  const template = getBoardTemplate(id);

  it('has valid icons and non-overlapping desktop and mobile layouts', () => {
    expect(icons[template.icon]).toBeDefined();
    expect(template.cards).toHaveLength(id === 'research' ? 3 : 4);
    template.cards.forEach((c, i) => {
      expect(icons[c.icon]).toBeDefined();
      if (c.type === 'shortcuts') {
        for (const item of c.items) expect(icons[item.icon!]).toBeDefined();
      }
      const { x, y, w, h } = c.desktopLayout;
      expect([x, y, w, h].every(Number.isInteger)).toBe(true);
      expect(x).toBeGreaterThanOrEqual(0);
      expect(y).toBeGreaterThanOrEqual(0);
      expect(w).toBeGreaterThanOrEqual(2);
      expect(x + w).toBeLessThanOrEqual(12);
      expect(h).toBeGreaterThanOrEqual(1);
      expect(h).toBeLessThanOrEqual(6);
      for (const before of template.cards.slice(0, i)) {
        expect(intersects(c.desktopLayout, before.desktopLayout)).toBe(false);
      }
      expect(c.mobileLayout.order).toBe(i);
      expect([1, 2]).toContain(c.mobileLayout.colSpan);
      expect(['compact', 'regular', 'tall']).toContain(c.mobileLayout.height);
    });
  });

  it('builds only the skeleton by default and detaches mutable fields', () => {
    const cards = buildCardsFromTemplate(id, 'existing');
    expect(cards).toHaveLength(template.cards.length);
    cards.forEach((card, i) => {
      const spec = template.cards[i];
      const { title, type, icon, accent, tags, subtitle, desktopLayout, mobileLayout } = spec;
      expect(card).toMatchObject({
        boardId: 'existing', title, type, icon, accent, tags, subtitle, desktopLayout, mobileLayout,
      });
      expect(Object.isFrozen(spec.desktopLayout)).toBe(true);
      expect(card.desktopLayout).not.toBe(desktopLayout);
      expect(card.mobileLayout).not.toBe(mobileLayout);
      expect(card.tags).not.toBe(tags);
      expect(entries(card)).toEqual([]);
      if (card.type === 'guide') expect(card.data.activeGuideId).toBeUndefined();
      if (spec.type === 'cheatsheet' && card.type === 'cheatsheet') {
        expect(card.data).toMatchObject({
          tablePath: 'tables/' + card.id + '.json', columns: spec.columns, viewMode: spec.viewMode,
        });
        expect(card.data.columns[0]).not.toBe(spec.columns[0]);
      }
      if (spec.type === 'fileVault') {
        expect(card.data).toMatchObject({ folderPath: 'files/' + card.id, sortMode: spec.sortMode });
      }
    });
  });

  it('creates editable UTF-8 examples and resolves guide links within this instance', () => {
    const { board, cards } = instantiateBoardTemplate(id, { withExamples: true });
    const hrefs = new Set<string>();
    for (const card of cards) {
      expect(card.boardId).toBe(board.id);
      expect(entries(card).length).toBeGreaterThan(0);
      if (card.type === 'cheatsheet') {
        for (const row of card.data.rows) {
          expect(Object.keys(row.cells)).toEqual(card.data.columns.map((column) => column.id));
          expect(Object.values(row.cells).every(Boolean)).toBe(true);
        }
      }
      if (card.type !== 'fileVault') continue;
      for (const f of card.data.files) {
        expect(f.relativePath).toBe('files/' + card.id + '/' + f.name);
        expect(f.textContent?.trim()).toBeTruthy();
        expect(f.sizeBytes).toBe(new TextEncoder().encode(f.textContent).length);
        expect(f.syncState).toBe('synced');
        expect(f.category).toBe(classifyFileByExtension(f.name));
        expect(isEditableTextCategory(f.category)).toBe(true);
        if (f.extension === 'json') expect(() => JSON.parse(f.textContent!)).not.toThrow();
        hrefs.add(formatFileLinkHref(card.id, f.id));
      }
    }
    let linkCount = 0;
    for (const card of cards) {
      if (card.type !== 'guide') continue;
      expect(card.data.activeGuideId).toBe(card.data.guides[0].id);
      for (const guide of card.data.guides) {
        expect(guide.filePath).toBe('guides/' + guide.id + '.md');
        const linked = (guide.linkedFiles ?? []).map((ref) => formatFileLinkHref(ref.cardId, ref.fileId));
        const inline = guide.markdown.match(/#bentovault-file\/[^)\s]+/g) ?? [];
        expect(inline).toEqual(linked);
        for (const href of linked) expect(hrefs.has(href)).toBe(true);
        linkCount += linked.length;
      }
    }
    expect(linkCount).toBeGreaterThan(0);
  });

  it('allocates disjoint ids and paths for repeated creations and accepts board overrides', () => {
    const fields = { name: '自定义', icon: 'Star', order: 42, description: '' };
    const a = instantiateBoardTemplate(id, { ...fields, withExamples: true });
    const b = instantiateBoardTemplate(id, { withExamples: true });
    expect(a.board).toMatchObject(fields);
    expect(a.board).not.toHaveProperty('templateId');
    const cards = [...a.cards, ...b.cards];
    const ids = [a.board.id, b.board.id, ...cards.flatMap((c) => [c.id, ...entries(c).map((e) => e.id)])];
    expect(new Set(ids).size).toBe(ids.length);
    const allPaths = cards.flatMap(paths);
    expect(new Set(allPaths).size).toBe(allPaths.length);
  });
});

describe('applying to an empty board', () => {
  it.each([undefined, '', '  ', createEmptyVault().boards[0].description, '我的描述'])(
    'preserves identity and replaces only an empty description or the default hint (%s)',
    (description) => {
      const s = createEmptyVault();
      const board = s.boards[0];
      Object.assign(board, { name: '我的看板', icon: 'Cpu', description });
      const next = applyTemplateToEmptyBoard(s, board.id, 'homelab');
      expect(next.boards[0]).toMatchObject({
        id: board.id, name: '我的看板', icon: 'Cpu',
        description: description === '我的描述' ? description : getBoardTemplate('homelab').description,
      });
      expect(s.cards).toHaveLength(0);
      expect(next.cards).toHaveLength(4);
      expect(next.cards.every((c) => c.boardId === board.id && !entries(c).length)).toBe(true);
      expect(applyTemplateToEmptyBoard(next, board.id, 'research')).toBe(next);
    },
  );

  it('rejects stale targets and can include examples on request', () => {
    const s = createEmptyVault();
    expect(applyTemplateToEmptyBoard(s, 'missing', 'research')).toBe(s);
    const stale = { ...s, activeBoardId: 'other' };
    expect(applyTemplateToEmptyBoard(stale, s.activeBoardId, 'research')).toBe(stale);
    const next = applyTemplateToEmptyBoard(s, s.activeBoardId, 'research', { withExamples: true });
    expect(next.cards.every((c) => entries(c).length > 0)).toBe(true);
  });
});
