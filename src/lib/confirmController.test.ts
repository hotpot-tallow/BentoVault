import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { ConfirmController } from './confirmController';
import type { ConfirmOptions } from './vaultContext';

function collectSourceFiles(dir: string): string[] {
  const results: string[] = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      results.push(...collectSourceFiles(full));
    } else if (/\.(ts|tsx)$/.test(entry.name) && !/\.test\.(ts|tsx)$/.test(entry.name)) {
      results.push(full);
    }
  }
  return results;
}

describe('ConfirmController', () => {
  it('waits for explicit user decision and does not resolve synchronously', async () => {
    const seen: Array<ConfirmOptions | null> = [];
    const ctrl = new ConfirmController((req) => seen.push(req));

    let settled = false;
    const pending = ctrl
      .request({
        title: '删除看板',
        message: '删除「项目工作台」？',
        tone: 'danger',
      })
      .then((value) => {
        settled = true;
        return value;
      });

    await Promise.resolve();
    expect(settled).toBe(false);
    expect(ctrl.getActiveRequest()?.title).toBe('删除看板');
    expect(seen).toHaveLength(1);

    ctrl.resolve(false);
    expect(await pending).toBe(false);
    expect(ctrl.getActiveRequest()).toBeNull();
    expect(seen).toHaveLength(2);
    expect(seen[1]).toBeNull();
  });

  it('resolves true only when user explicitly accepts and ignores duplicate settles', async () => {
    const ctrl = new ConfirmController(() => {});
    const pending = ctrl.request({ message: '确认删除？', tone: 'danger' });

    ctrl.resolve(true);
    ctrl.resolve(false);
    expect(await pending).toBe(true);
    expect(ctrl.getActiveRequest()).toBeNull();
  });

  it('rejects re-entrant concurrent requests as false without clobbering the active dialog', async () => {
    const ctrl = new ConfirmController(() => {});
    const first = ctrl.request({ title: '删除看板', message: '第一次请求' });
    const second = ctrl.request({ title: '重复触发', message: '第二次请求' });

    expect(await second).toBe(false);
    expect(ctrl.getActiveRequest()?.title).toBe('删除看板');

    ctrl.resolve(true);
    expect(await first).toBe(true);
  });

  it('resolves pending confirmation as false on dispose/unmount', async () => {
    const ctrl = new ConfirmController(() => {});
    const pending = ctrl.request({ message: '确认删除？', tone: 'danger' });

    ctrl.dispose();
    expect(await pending).toBe(false);
    expect(ctrl.getActiveRequest()).toBeNull();
  });
});

describe('Tauri v2 window.confirm safety invariant', () => {
  it('forbids native window.confirm / alert and synchronous string confirm() calls across src/', () => {
    const srcDir = path.resolve(__dirname, '..');
    const files = collectSourceFiles(srcDir);
    expect(files.length).toBeGreaterThan(10);

    const violations: string[] = [];
    for (const file of files) {
      const content = fs.readFileSync(file, 'utf8');
      const rel = path.relative(srcDir, file).replace(/\\/g, '/');

      if (/\b(?:window|globalThis)\.(?:confirm|alert|prompt)\s*\(/.test(content)) {
        violations.push(`${rel}: calls window/globalThis.confirm, alert, or prompt`);
      }
      if (/\b(?:alert|prompt)\s*\(/.test(content)) {
        violations.push(`${rel}: calls bare alert() or prompt()`);
      }
      // Every confirm(...) call must use the async ConfirmOptions object API, never a string or sync if (!confirm(...))
      if (/(?:^|[^\w.])confirm\s*\(\s*['"`]/.test(content)) {
        violations.push(`${rel}: passes a string to confirm() instead of async ConfirmOptions`);
      }
      if (/\bif\s*\([^)]*!?\bconfirm\s*\(/.test(content) && !/\bawait\s+confirm\s*\(/.test(content)) {
        violations.push(`${rel}: calls confirm() synchronously inside if(...) without await`);
      }
    }

    expect(violations).toEqual([]);
  });
});
