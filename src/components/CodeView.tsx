import { useEffect, useState } from 'react';
import CodeMirror, { type Extension } from '@uiw/react-codemirror';
import { oneDark } from '@codemirror/theme-one-dark';
import { useVault } from './shared';

async function language(extension: string): Promise<Extension[]> {
  switch (extension) {
    case 'json':
    case 'jsonc':
      return [(await import('@codemirror/lang-json')).json()];
    case 'yml':
    case 'yaml':
      return [(await import('@codemirror/lang-yaml')).yaml()];
    case 'py':
      return [(await import('@codemirror/lang-python')).python()];
    case 'html':
    case 'xml':
      return [(await import('@codemirror/lang-xml')).xml()];
    case 'md':
    case 'markdown':
      return [(await import('@codemirror/lang-markdown')).markdown()];
    case 'js':
    case 'jsx':
    case 'mjs':
    case 'cjs':
    case 'ts':
    case 'tsx':
      return [
        (await import('@codemirror/lang-javascript')).javascript({
          typescript: extension.startsWith('t'),
          jsx: extension.endsWith('x'),
        }),
      ];
    default:
      return [];
  }
}

export default function CodeView({
  extension,
  value,
  update,
}: {
  extension: string;
  value: string;
  update: (v: string) => void;
}) {
  const { dark, notify } = useVault();
  const [extensions, setExtensions] = useState<Extension[]>([]);
  useEffect(() => {
    let active = true;
    language(extension).then(
      (next) => {
        if (active) setExtensions(next);
      },
      () => {
        if (active) notify('语法高亮加载失败，仍可编辑纯文本');
      },
    );
    return () => {
      active = false;
    };
  }, [extension, notify]);
  return (
    <CodeMirror
      className="code-view"
      height="auto"
      minHeight="340px"
      value={value}
      extensions={extensions}
      theme={dark ? oneDark : 'light'}
      onChange={update}
    />
  );
}
