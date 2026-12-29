import type {
  BentoCard,
  Board,
  ModuleType,
  SearchFilters,
  SearchHit,
  VaultSnapshot,
} from '@/types/vault';

interface IndexedDocument {
  id: string;
  kind: SearchHit['kind'];
  boardId: string;
  boardName: string;
  cardId?: string;
  cardTitle?: string;
  moduleType?: ModuleType;
  itemId?: string;
  title: string;
  subtitle: string;
  tags: string[];
  fields: Array<{ name: string; text: string; weight: number }>;
}

/**
 * Lightweight metadata-only index.
 * Strictly follows user requirement (Round 5 A3):
 * indexes board names, card titles/subtitles, filenames, tags, notes,
 * cheatsheet fields, and shortcut titles — deliberately NOT scanning
 * long markdown bodies or raw parameter file contents.
 */
export class LightweightSearchIndex {
  private docs: IndexedDocument[] = [];
  private tagSet: Set<string> = new Set();

  constructor(snapshot?: VaultSnapshot) {
    if (snapshot) {
      this.rebuild(snapshot);
    }
  }

  public rebuild(snapshot: VaultSnapshot): void {
    const boardMap = new Map<string, Board>();
    const docs: IndexedDocument[] = [];
    const tags = new Set<string>();

    const collectTags = (list?: string[]) => {
      if (!list) return;
      for (const t of list) {
        const clean = t.trim();
        if (clean) tags.add(clean);
      }
    };

    for (const board of snapshot.boards) {
      boardMap.set(board.id, board);
      docs.push({
        id: `board:${board.id}`,
        kind: 'board',
        boardId: board.id,
        boardName: board.name,
        title: board.name,
        subtitle: board.description ?? '看板页签',
        tags: [],
        fields: [
          { name: '看板名', text: board.name, weight: 10 },
          ...(board.description ? [{ name: '备注', text: board.description, weight: 4 }] : []),
        ],
      });
    }

    for (const card of snapshot.cards) {
      const boardName = boardMap.get(card.boardId)?.name ?? '未分类看板';
      collectTags(card.tags);
      this.indexCard(card, boardName, docs, collectTags);
    }

    this.docs = docs;
    this.tagSet = tags;
  }

  private indexCard(
    card: BentoCard,
    boardName: string,
    docs: IndexedDocument[],
    collectTags: (list?: string[]) => void,
  ): void {
    docs.push({
      id: `card:${card.id}`,
      kind: 'card',
      boardId: card.boardId,
      boardName,
      cardId: card.id,
      cardTitle: card.title,
      moduleType: card.type,
      title: card.title,
      subtitle: card.subtitle ?? `${boardName} · 模块卡片`,
      tags: card.tags,
      fields: [
        { name: '卡片标题', text: card.title, weight: 10 },
        ...(card.subtitle ? [{ name: '备注', text: card.subtitle, weight: 5 }] : []),
        ...(card.tags.length > 0 ? [{ name: '标签', text: card.tags.join(' '), weight: 7 }] : []),
      ],
    });

    if (card.type === 'guide') {
      for (const guide of card.data.guides) {
        collectTags(guide.tags);
        const mergedTags = Array.from(new Set([...card.tags, ...guide.tags]));
        docs.push({
          id: `guide:${card.id}:${guide.id}`,
          kind: 'guide',
          boardId: card.boardId,
          boardName,
          cardId: card.id,
          cardTitle: card.title,
          moduleType: 'guide',
          itemId: guide.id,
          title: guide.title,
          subtitle: guide.summary || guide.filePath,
          tags: mergedTags,
          fields: [
            { name: '攻略标题', text: guide.title, weight: 10 },
            { name: '文件名', text: guide.filePath, weight: 5 },
            ...(guide.summary ? [{ name: '备注', text: guide.summary, weight: 6 }] : []),
            ...(mergedTags.length > 0 ? [{ name: '标签', text: mergedTags.join(' '), weight: 7 }] : []),
          ],
        });
      }
      return;
    }

    if (card.type === 'fileVault') {
      for (const file of card.data.files) {
        collectTags(file.tags);
        const mergedTags = Array.from(new Set([...card.tags, ...file.tags]));
        docs.push({
          id: `file:${card.id}:${file.id}`,
          kind: 'file',
          boardId: card.boardId,
          boardName,
          cardId: card.id,
          cardTitle: card.title,
          moduleType: 'fileVault',
          itemId: file.id,
          title: file.name,
          subtitle: file.note || file.relativePath,
          tags: mergedTags,
          fields: [
            { name: '文件名', text: file.name, weight: 11 },
            { name: '路径', text: file.relativePath, weight: 4 },
            ...(file.note ? [{ name: '备注', text: file.note, weight: 7 }] : []),
            ...(mergedTags.length > 0 ? [{ name: '标签', text: mergedTags.join(' '), weight: 7 }] : []),
          ],
        });
      }
      return;
    }

    if (card.type === 'cheatsheet') {
      const colLabels = card.data.columns.map((c) => c.label).join(' ');
      for (const row of card.data.rows) {
        collectTags(row.tags);
        const mergedTags = Array.from(new Set([...card.tags, ...(row.tags ?? [])]));
        const orderedValues = card.data.columns
          .map((c) => row.cells[c.id] ?? '')
          .filter(Boolean);
        const primary = orderedValues[0] ?? '未命名条目';
        const rest = orderedValues.slice(1).join(' · ');
        docs.push({
          id: `row:${card.id}:${row.id}`,
          kind: 'cheatsheet-row',
          boardId: card.boardId,
          boardName,
          cardId: card.id,
          cardTitle: card.title,
          moduleType: 'cheatsheet',
          itemId: row.id,
          title: primary,
          subtitle: rest || row.note || card.title,
          tags: mergedTags,
          fields: [
            { name: '速查表字段', text: orderedValues.join(' '), weight: 10 },
            { name: '列名', text: colLabels, weight: 3 },
            ...(row.note ? [{ name: '备注', text: row.note, weight: 6 }] : []),
            ...(mergedTags.length > 0 ? [{ name: '标签', text: mergedTags.join(' '), weight: 7 }] : []),
          ],
        });
      }
      return;
    }

    if (card.type === 'shortcuts') {
      for (const item of card.data.items) {
        collectTags(item.tags);
        const mergedTags = Array.from(new Set([...card.tags, ...(item.tags ?? [])]));
        docs.push({
          id: `shortcut:${card.id}:${item.id}`,
          kind: 'shortcut',
          boardId: card.boardId,
          boardName,
          cardId: card.id,
          cardTitle: card.title,
          moduleType: 'shortcuts',
          itemId: item.id,
          title: item.label,
          subtitle: item.note || item.value,
          tags: mergedTags,
          fields: [
            { name: '快捷标题', text: item.label, weight: 10 },
            ...(item.note ? [{ name: '备注', text: item.note, weight: 6 }] : []),
            ...(mergedTags.length > 0 ? [{ name: '标签', text: mergedTags.join(' '), weight: 7 }] : []),
          ],
        });
      }
    }
  }

  public getAllTags(): string[] {
    return Array.from(this.tagSet).sort((a, b) => a.localeCompare(b, 'zh-CN'));
  }

  public search(rawQuery: string, filters: SearchFilters = {}, limit = 30): SearchHit[] {
    const query = rawQuery.trim().toLowerCase();
    const tokens = query ? query.split(/\s+/).filter(Boolean) : [];
    const results: SearchHit[] = [];

    for (const doc of this.docs) {
      if (filters.boardId && doc.boardId !== filters.boardId) continue;
      if (filters.moduleTypes && filters.moduleTypes.length > 0) {
        if (!doc.moduleType || !filters.moduleTypes.includes(doc.moduleType)) continue;
      }
      if (filters.tag && !doc.tags.includes(filters.tag)) continue;

      if (tokens.length === 0) {
        results.push({
          id: doc.id,
          kind: doc.kind,
          boardId: doc.boardId,
          boardName: doc.boardName,
          cardId: doc.cardId,
          cardTitle: doc.cardTitle,
          moduleType: doc.moduleType,
          itemId: doc.itemId,
          title: doc.title,
          subtitle: doc.subtitle,
          matchedFields: [],
          tags: doc.tags,
          score: doc.kind === 'board' ? 2 : doc.kind === 'card' ? 3 : 1,
        });
        continue;
      }

      let totalScore = 0;
      const matchedFieldNames = new Set<string>();
      let allTokensMatched = true;

      for (const token of tokens) {
        let tokenBest = 0;
        for (const field of doc.fields) {
          const lower = field.text.toLowerCase();
          const idx = lower.indexOf(token);
          if (idx >= 0) {
            matchedFieldNames.add(field.name);
            const bonus = idx === 0 ? 1.5 : 1;
            const score = field.weight * bonus;
            if (score > tokenBest) tokenBest = score;
          }
        }
        if (tokenBest === 0) {
          allTokensMatched = false;
          break;
        }
        totalScore += tokenBest;
      }

      if (allTokensMatched && totalScore > 0) {
        results.push({
          id: doc.id,
          kind: doc.kind,
          boardId: doc.boardId,
          boardName: doc.boardName,
          cardId: doc.cardId,
          cardTitle: doc.cardTitle,
          moduleType: doc.moduleType,
          itemId: doc.itemId,
          title: doc.title,
          subtitle: doc.subtitle,
          matchedFields: Array.from(matchedFieldNames),
          tags: doc.tags,
          score: totalScore,
        });
      }
    }

    results.sort((a, b) => b.score - a.score || a.title.localeCompare(b.title, 'zh-CN'));
    return results.slice(0, limit);
  }
}
