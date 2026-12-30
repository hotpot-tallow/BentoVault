import { expect, it, vi } from 'vitest';
import { invoke } from '@tauri-apps/api/core';
import { createSeedVault } from '@/data/seedVault';
import { TauriVaultService } from './tauriVaultService';

vi.mock('@tauri-apps/api/core', () => ({ invoke: vi.fn() }));
vi.mock('@tauri-apps/plugin-dialog', () => ({ open: async () => ['backup.csv'] }));

it('only acknowledges completed imports on subsequent saves and retries the receipt after failure', async () => {
  const service = new TauriVaultService();
  const vault = createSeedVault();
  let finish!: (files: { id: string }[]) => void;
  const pending = new Promise<{ id: string }[]>((resolve) => { finish = resolve; });
  const ipc = vi.mocked(invoke);
  ipc.mockResolvedValue(undefined).mockReturnValueOnce(pending);
  const batch = service.importLocalFiles('files/params', []);
  await Promise.resolve();
  const older = service.saveSnapshot(vault);
  finish([{ id: 'native-1' }]);
  await batch;
  await older;
  expect(ipc).toHaveBeenLastCalledWith('save_vault_snapshot', { snapshot: vault, importedIds: [] });
  ipc.mockRejectedValueOnce(new Error('locked'));
  await expect(service.saveSnapshot(vault)).rejects.toThrow('locked');
  await service.syncAndReload(vault);
  expect(ipc).toHaveBeenLastCalledWith('trigger_webdav_sync', { snapshot: vault, importedIds: ['native-1'] });
  await service.saveSnapshot(vault);
  expect(ipc).toHaveBeenLastCalledWith('save_vault_snapshot', { snapshot: vault, importedIds: [] });
});
