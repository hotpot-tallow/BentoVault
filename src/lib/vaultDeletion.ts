import { useVault } from './vaultContext';
import type { BentoCard, LinkedFileRef, VaultSnapshot } from '@/types/vault';

type Target =
  | { kind: 'card'; cardId: string; label: string }
  | { kind: BentoCard['type']; cardId: string; itemId: string; label: string };

// Only prune structured links to the removed files. Markdown belongs to the author.
export function removeFileLinks(cards: BentoCard[], removed: (ref: LinkedFileRef) => boolean) {
  const updatedAt = new Date().toISOString();
  return cards.map((card): BentoCard => {
    if (card.type !== 'guide') return card;
    let changed = false;
    const guides = card.data.guides.map((guide) => {
      if (!guide.linkedFiles?.some(removed)) return guide;
      changed = true;
      return { ...guide, updatedAt, linkedFiles: guide.linkedFiles.filter((ref) => !removed(ref)) };
    });
    return changed ? { ...card, updatedAt, data: { ...card.data, guides } } : card;
  });
}

export function deleteFromSnapshot(s: VaultSnapshot, target: Target): VaultSnapshot {
  const card = s.cards.find((c) => c.id === target.cardId);
  if (!card) return s;
  if (target.kind === 'card') {
    const cards = s.cards.filter((c) => c.id !== card.id);
    return { ...s, cards: removeFileLinks(cards, (ref) => ref.cardId === card.id) };
  }
  if (card.type !== target.kind) return s;
  const keep = (item: { id: string }) => item.id !== target.itemId;
  const updatedAt = new Date().toISOString();
  let next: BentoCard;
  switch (card.type) {
    case 'guide': {
      const guides = card.data.guides.filter(keep);
      if (guides.length === card.data.guides.length) return s;
      const activeGuideId = card.data.activeGuideId === target.itemId
        ? guides[0]?.id : card.data.activeGuideId;
      next = { ...card, updatedAt, data: { ...card.data, guides, activeGuideId } };
      break;
    }
    case 'fileVault': {
      const files = card.data.files.filter(keep);
      if (files.length === card.data.files.length) return s;
      next = { ...card, updatedAt, data: { ...card.data, files } };
      break;
    }
    case 'cheatsheet': {
      const rows = card.data.rows.filter(keep);
      if (rows.length === card.data.rows.length) return s;
      next = { ...card, updatedAt, data: { ...card.data, rows } };
      break;
    }
    case 'shortcuts': {
      const items = card.data.items.filter(keep);
      if (items.length === card.data.items.length) return s;
      next = { ...card, updatedAt, data: { ...card.data, items } };
    }
  }
  const cards = s.cards.map((c) => c === card ? next : c);
  return {
    ...s,
    cards: card.type === 'fileVault'
      ? removeFileLinks(cards, (ref) => ref.cardId === card.id && ref.fileId === target.itemId)
      : cards,
  };
}

export function useVaultDeletion() {
  const { change, confirm, notify, vault } = useVault();
  return async (target: Target) => {
    const name = '「' + target.label + '」';
    const [title, message] = {
      card: ['删除模块', '删除' + name + '及其中的所有内容？此操作无法恢复。'],
      guide: ['删除攻略', '确认删除攻略' + name + '？此操作无法恢复。'],
      fileVault: ['删除文件', '确认从归档中删除' + name + '？'],
      cheatsheet: ['删除条目', target.label ? '确定删除条目' + name + '？' : '确定删除此条目？'],
      shortcuts: ['删除快捷项', '删除' + name + '？'],
    }[target.kind];
    const ok = await confirm({ title, message, confirmLabel: '确认删除', tone: 'danger' });
    if (!ok) return false;
    const deleted = change((s) =>
      s.vaultRootPath === vault.vaultRootPath ? deleteFromSnapshot(s, target) : s,
    );
    if (deleted) notify(target.kind === 'cheatsheet' ? '已删除条目' : '已删除' + name);
    return deleted;
  };
}
