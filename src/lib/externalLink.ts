import { invoke } from '@tauri-apps/api/core';
import { isTauriRuntime } from '@/services/mockVaultService';
import { parseFileLinkHref } from './fileUtils';
import type { LinkedFileRef } from '@/types/vault';

export type ClassifiedGuideLink =
  | { kind: 'vault-file'; href: string; ref: LinkedFileRef }
  | { kind: 'web'; href: string; display: string }
  | { kind: 'mailto'; href: string; display: string }
  | { kind: 'other'; href: string; scheme: string | null; display: string };

export function isOpenableExternalUrl(raw: string | null | undefined): boolean {
  const value = raw?.trim() ?? '';
  if (!value) return false;
  if (/^mailto:/i.test(value)) {
    return value.length > 'mailto:'.length && !/\s/.test(value);
  }
  if (!/^https?:\/\//i.test(value)) return false;
  try {
    const parsed = new URL(value);
    return (parsed.protocol === 'http:' || parsed.protocol === 'https:') && Boolean(parsed.hostname);
  } catch {
    return false;
  }
}

export function classifyGuideLink(raw: string | null | undefined): ClassifiedGuideLink {
  const href = raw?.trim() ?? '';
  const vaultFile = parseFileLinkHref(href);
  if (vaultFile) {
    return { kind: 'vault-file', href, ref: vaultFile };
  }
  if (/^https?:\/\//i.test(href) && isOpenableExternalUrl(href)) {
    try {
      const parsed = new URL(href);
      const path = parsed.pathname === '/' && !parsed.search && !parsed.hash ? '' : parsed.pathname + parsed.search + parsed.hash;
      return { kind: 'web', href, display: parsed.host + path };
    } catch {
      // fall through
    }
  }
  if (/^mailto:/i.test(href) && isOpenableExternalUrl(href)) {
    return { kind: 'mailto', href, display: href.slice('mailto:'.length) };
  }
  const schemeMatch = href.match(/^([a-z][a-z0-9+.-]*):/i);
  const scheme = schemeMatch ? `${schemeMatch[1].toLowerCase()}://` : null;
  return {
    kind: 'other',
    href,
    scheme,
    display: href || '（链接地址为空或非网页协议）',
  };
}

export async function openExternalLink(url: string): Promise<void> {
  const trimmed = url.trim();
  if (!isOpenableExternalUrl(trimmed)) {
    throw new Error('仅支持打开 HTTP、HTTPS 或邮件链接');
  }
  if (isTauriRuntime()) {
    await invoke('open_external_url_native', { url: trimmed });
    return;
  }
  if (/^mailto:/i.test(trimmed)) {
    window.location.href = trimmed;
    return;
  }
  window.open(trimmed, '_blank', 'noopener,noreferrer');
}
