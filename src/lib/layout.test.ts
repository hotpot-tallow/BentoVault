import { describe, expect, it } from 'vitest';
import { createSeedVault } from '@/data/seedVault';
import { intersects, nextLayout, placeDesktop, placeMobile, reorderBoards } from './layout';
const initial = createSeedVault().cards.filter((c) => c.boardId === 'board-overview');

describe('independent Bento grids', () => {
  it('swaps neighbors and leaves mobile unchanged', () => {
    const next = placeDesktop(initial, initial[0].id, { x: 6 });
    expect(next[1].desktopLayout).toEqual(initial[0].desktopLayout);
    expect(next.map((c) => c.mobileLayout)).toEqual(initial.map((c) => c.mobileLayout));
  });
  it('constrains positions, relocates collisions and finds free space', () => {
    let next = initial;
    for (let i = 0; i < 50; i++) {
      next = placeDesktop(next, next[i % 4].id, {
        x: (i % 14) - 1,
        y: (i % 7) - 1,
        w: (i % 13) + 1,
        h: i % 8,
      });
      const rects = [...next.map((c) => c.desktopLayout), nextLayout(next).desktopLayout];
      rects.forEach((r, i) => {
        expect(r.x >= 0 && r.x + r.w <= 12 && r.y >= 0 && r.h >= 1 && r.h <= 6).toBe(true);
        expect(rects.slice(i + 1).some((t) => intersects(r, t))).toBe(false);
      });
    }
  });
  it('orders half-width and tall cards without touching desktop', () => {
    const result = placeMobile(initial, initial[0].id, { order: 3, colSpan: 1, height: 'tall' });
    expect(result.map((c) => c.mobileLayout.order)).toEqual([0, 1, 2, 3]);
    expect(result[3].mobileLayout).toEqual({ order: 3, colSpan: 1, height: 'tall' });
    result.forEach((c) =>
      expect(c.desktopLayout).toBe(initial.find((v) => v.id === c.id)?.desktopLayout),
    );
  });
});

describe('board tab reordering', () => {
  it('reorders boards forward and backward and normalizes sequential order values', () => {
    const boards = createSeedVault().boards;
    const movedLeft = reorderBoards(boards, 'board-gaming', 0);
    expect(movedLeft.map((b) => b.id)).toEqual([
      'board-gaming',
      'board-overview',
      'board-hardware',
      'board-toolbox',
    ]);
    expect(movedLeft.map((b) => b.order)).toEqual([0, 1, 2, 3]);

    const movedRight = reorderBoards(movedLeft, 'board-gaming', 99);
    expect(movedRight.map((b) => b.id)).toEqual([
      'board-overview',
      'board-hardware',
      'board-toolbox',
      'board-gaming',
    ]);
    expect(movedRight.map((b) => b.order)).toEqual([0, 1, 2, 3]);
  });

  it('returns the original array reference when the order does not change or id is missing', () => {
    const boards = createSeedVault().boards;
    expect(reorderBoards(boards, 'board-hardware', 1)).toBe(boards);
    expect(reorderBoards(boards, 'board-nonexistent', 0)).toBe(boards);
  });
});
