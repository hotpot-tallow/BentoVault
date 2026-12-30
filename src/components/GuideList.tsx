import { useVaultDeletion } from '@/lib/vaultDeletion';
import { Fragment, useMemo } from 'react';
import { BookOpen, ChevronRight, Paperclip, Trash2 } from 'lucide-react';
import { collectAllVaultFiles, filterGuides } from '@/lib/fileUtils';
import type { GuideBentoCard } from '@/types/vault';
import type { Page } from '@/lib/vaultContext';
import { Empty, IconButton, now, useVault } from './shared';

// Count actual Markdown tasks, ignoring examples inside fenced code.
export function checklist(markdown: string) {
  const tasks: { line: number; checked: boolean; label: string }[] = [];
  let fence = '';
  markdown.split(/\r?\n/).forEach((line, index) => {
    const marker = line.trimStart().match(/^(`{3,}|~{3,})/)?.[1];
    if (marker && !fence) {
      fence = marker;
      return;
    }
    if (fence) {
      if (marker?.startsWith(fence)) fence = '';
      return;
    }
    const match = line.match(/^\s*[-*+] \[([ xX])\]\s+(.*)/);
    if (match)
      tasks.push({ line: index, checked: match[1] !== ' ', label: match[2].replace(/\*\*|`/g, '') });
  });
  return tasks;
}

export function guideCover(filePath: string): string | null {
  return filePath.includes('nas-webdav-setup')
    ? 'nas'
    : filePath.includes('linux-desktop')
      ? 'linux'
      : filePath.includes('boss-erlang')
        ? 'mountains'
        : null;
}

export function GuideList({
  card,
  query = '',
  tag,
  detail = false,
  from = null,
}: {
  card: GuideBentoCard;
  query?: string;
  tag?: string;
  detail?: boolean;
  from?: Page | null;
}) {
  const { vault, open, save, mobile } = useVault();
  const remove = useVaultDeletion();
  const detailPage = (item: string) => open({ kind: 'detail', id: card.id, item, from });

  const fileIndex = useMemo(() => {
    const map = new Map<string, string>();
    for (const entry of collectAllVaultFiles(vault)) {
      map.set(`${entry.cardId}:${entry.file.id}`, entry.file.name);
    }
    return map;
  }, [vault]);

  const filtered = filterGuides(card.data.guides, query).filter(
    (g) => !tag || g.tags.includes(tag),
  );

  const expanded =
    !detail &&
    !query &&
    card.data.guides.length === 1 &&
    (mobile ? card.mobileLayout.height === 'tall' : card.desktopLayout.h >= 4);

  if (!card.data.guides.length)
    return (
      <Empty action={() => detailPage('new')} label="新建攻略">
        从第一篇笔记开始
      </Empty>
    );

  if (!filtered.length) return <Empty>没有匹配当前筛选条件的攻略笔记</Empty>;

  return (
    <div className={detail ? 'guide-grid-expanded' : 'guide-list'}>
      {filtered.map((g) => {
        const tasks = checklist(g.markdown);
        const done = tasks.filter((t) => t.checked).length;
        const cover = guideCover(g.filePath);
        const linkedNames = (g.linkedFiles ?? [])
          .map((ref) => fileIndex.get(`${ref.cardId}:${ref.fileId}`))
          .filter((name): name is string => Boolean(name));

        function toggle(line: number, checked: boolean) {
          const lines = g.markdown.split('\n');
          lines[line] = lines[line].replace(/\[[ xX]\]/, checked ? '[x]' : '[ ]');
          save({
            ...card,
            data: {
              ...card.data,
              guides: card.data.guides.map((v) =>
                v.id === g.id ? { ...v, markdown: lines.join('\n'), updatedAt: now() } : v,
              ),
            },
          });
        }

        return (
          <Fragment key={g.id}>
            <div className={detail ? 'guide-card-wrap' : 'guide-entry-wrap'}>
              <button
                className={detail ? 'guide-card-expanded' : 'guide-entry'}
                onClick={() => detailPage(g.id)}
                title={g.filePath}
              >
                {cover ? (
                  <img src={'/' + cover + '.svg'} alt="" />
                ) : (
                  <span className="placeholder-cover">
                    <BookOpen size={32} />
                  </span>
                )}
                <span className="guide-copy">
                  <b className="truncate">{g.title}</b>
                  <small className={detail ? 'guide-summary-clamp' : 'truncate'}>
                    {g.summary || g.filePath}
                  </small>
                  <span className="line wrap">
                    {g.tags.slice(0, detail ? 5 : 3).map((t) => (
                      <span className="tag" key={t}>
                        {t}
                      </span>
                    ))}
                    {linkedNames.length > 0 && (
                      <span
                        className="link-count-pill"
                        title={'关联文件：' + linkedNames.join('、')}
                      >
                        <Paperclip size={11} />
                        {detail
                          ? linkedNames.slice(0, 2).join(' · ') +
                            (linkedNames.length > 2 ? ` +${linkedNames.length - 2}` : '')
                          : `${linkedNames.length} 个关联文件`}
                      </span>
                    )}
                    {tasks.length > 0 && (
                      <span
                        className="progress"
                        aria-label={'已完成 ' + done + ' 项，共 ' + tasks.length + ' 项'}
                      >
                        <svg width="14" height="14" viewBox="0 0 16 16">
                          <circle
                            cx="8"
                            cy="8"
                            r="6"
                            fill="none"
                            stroke="currentColor"
                            opacity=".17"
                            strokeWidth="2.4"
                          />
                          <circle
                            cx="8"
                            cy="8"
                            r="6"
                            fill="none"
                            stroke="currentColor"
                            strokeWidth="2.4"
                            pathLength="100"
                            strokeDasharray={(100 * done) / tasks.length + ' 100'}
                            transform="rotate(-90 8 8)"
                          />
                        </svg>
                        {done}/{tasks.length}
                      </span>
                    )}
                    <code className="guide-path truncate">{g.filePath}</code>
                  </span>
                </span>
                {!detail && <ChevronRight className="row-arrow" size={17} />}
              </button>
              <IconButton
                className="danger row-delete"
                title="删除攻略"
                onClick={(e) => {
                  e.stopPropagation();
                  void remove({ kind: 'guide', cardId: card.id, itemId: g.id, label: g.title });
                }}
              >
                <Trash2 size={15} />
              </IconButton>
            </div>
            {expanded && !!tasks.length && (
              <div className="checklist">
                {tasks.map((t) => (
                  <label key={t.line} className="line">
                    <input
                      type="checkbox"
                      checked={t.checked}
                      onChange={(e) => toggle(t.line, e.target.checked)}
                    />
                    <span className="truncate">{t.label}</span>
                  </label>
                ))}
              </div>
            )}
          </Fragment>
        );
      })}
    </div>
  );
}
