import DOMPurify from 'dompurify';
import { marked } from 'marked';
import TurndownService from 'turndown';

export function richHtml(markdown: string) {
  const fragment = DOMPurify.sanitize(marked.parse(markdown, { async: false }), {
    RETURN_DOM_FRAGMENT: true,
  });
  if (!fragment) return '';
  for (const box of fragment.querySelectorAll<HTMLInputElement>('li input[type=checkbox]')) {
    const li = box.closest('li')!;
    li.setAttribute('data-type', 'taskItem');
    li.setAttribute('data-checked', String(box.checked));
    li.parentElement?.setAttribute('data-type', 'taskList');
    box.remove();
  }
  const div = document.createElement('div');
  div.append(fragment);
  return div.innerHTML;
}

const converter = new TurndownService({
  headingStyle: 'atx',
  bulletListMarker: '-',
  codeBlockStyle: 'fenced',
  emDelimiter: '*',
});
converter.addRule('task', {
  filter: (n) => n.nodeName === 'LI' && n.getAttribute('data-type') === 'taskItem',
  replacement: (content, n) => {
    const checked = (n as HTMLElement).getAttribute('data-checked') === 'true';
    return '- [' + (checked ? 'x' : ' ') + '] ' + content.trim().replace(/\n/g, '\n    ') + '\n';
  },
});
converter.addRule('table', {
  filter: 'table',
  replacement: (_, node) => {
    const rows = Array.from((node as HTMLTableElement).rows);
    if (!rows.length) return '';
    const lines = rows.map(
      (row) =>
        '| ' +
        Array.from(row.cells, (c) =>
          converter.turndown(c.innerHTML).replace(/\|/g, '\\|').replace(/\n+/g, '<br>'),
        ).join(' | ') +
        ' |',
    );
    lines.splice(1, 0, '| ' + Array.from(rows[0].cells, () => '---').join(' | ') + ' |');
    return '\n\n' + lines.join('\n') + '\n\n';
  },
});
export function toMarkdown(html: string) {
  return converter.turndown(html);
}
