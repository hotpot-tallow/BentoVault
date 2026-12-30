import DOMPurify from 'dompurify';
import { Marked } from 'marked';
import TurndownService from 'turndown';
import { markdownFence } from './codeBlock';

const marked = new Marked({
  renderer: {
    code({ text, lang }) {
      // Marked normally adds a trailing newline, which becomes an editable extra line.
      const code = document.createElement('code');
      const language = lang?.match(/^\S+/)?.[0];
      if (language) code.className = 'language-' + language;
      code.textContent = text;
      return '<pre>' + code.outerHTML + '</pre>\n';
    },
  },
});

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

function fencedCode(pre: HTMLElement) {
  const code = pre.firstElementChild!;
  const language = code.className.match(/(?:^|\s)language-(\S+)/)?.[1] ?? '';
  return '\n\n' + markdownFence(code.textContent ?? '', language) + '\n\n';
}

function isCodeBlock(node: HTMLElement) {
  return node.nodeName === 'PRE' && node.firstElementChild?.nodeName === 'CODE';
}

const converter = new TurndownService({
  headingStyle: 'atx',
  bulletListMarker: '-',
  codeBlockStyle: 'fenced',
  emDelimiter: '*',
  // Turndown checks blank nodes before its fenced rule, even for empty typed blocks.
  blankReplacement: (_, node) => {
    if (isCodeBlock(node)) return fencedCode(node);
    return 'isBlock' in node && node.isBlock ? '\n\n' : '';
  },
});
converter.addRule('codeBlock', {
  filter: isCodeBlock,
  replacement: (_, node) => fencedCode(node),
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
