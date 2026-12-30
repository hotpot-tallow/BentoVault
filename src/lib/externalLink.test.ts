import { describe, expect, it } from 'vitest';
import { classifyGuideLink, isOpenableExternalUrl } from './externalLink';

describe('externalLink helpers', () => {
  it('validates only safe http, https, and mailto URLs as openable', () => {
    expect(isOpenableExternalUrl('https://wiki.metacubex.one/config/rules/')).toBe(true);
    expect(isOpenableExternalUrl('http://192.168.10.1:8080/status')).toBe(true);
    expect(isOpenableExternalUrl('mailto:dev@example.com')).toBe(true);

    expect(isOpenableExternalUrl('t3-thread://v2/b70a6dab/a599df7e')).toBe(false);
    expect(isOpenableExternalUrl('javascript:alert(1)')).toBe(false);
    expect(isOpenableExternalUrl('file:///C:/Windows/System32/calc.exe')).toBe(false);
    expect(isOpenableExternalUrl('')).toBe(false);
    expect(isOpenableExternalUrl('mailto:')).toBe(false);
    expect(isOpenableExternalUrl('https://')).toBe(false);
  });

  it('classifies vault file links, web links, mailto links, and private app schemes cleanly', () => {
    expect(classifyGuideLink('#bentovault-file/card-1/file-2')).toEqual({
      kind: 'vault-file',
      href: '#bentovault-file/card-1/file-2',
      ref: { cardId: 'card-1', fileId: 'file-2' },
    });

    expect(classifyGuideLink('https://wiki.metacubex.one/config/inbound/tun/')).toEqual({
      kind: 'web',
      href: 'https://wiki.metacubex.one/config/inbound/tun/',
      display: 'wiki.metacubex.one/config/inbound/tun/',
    });

    expect(classifyGuideLink('mailto:ops@home.arpa')).toEqual({
      kind: 'mailto',
      href: 'mailto:ops@home.arpa',
      display: 'ops@home.arpa',
    });

    expect(classifyGuideLink('t3-thread://v2/workspace/thread-1')).toEqual({
      kind: 'other',
      href: 't3-thread://v2/workspace/thread-1',
      scheme: 't3-thread://',
      display: 't3-thread://v2/workspace/thread-1',
    });

    expect(classifyGuideLink('')).toEqual({
      kind: 'other',
      href: '',
      scheme: null,
      display: '（链接地址为空或非网页协议）',
    });
  });
});
