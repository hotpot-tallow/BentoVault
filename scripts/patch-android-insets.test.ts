import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { afterEach, beforeEach, expect, it } from 'vitest';

// From @tauri-apps/cli 2.13.1, with this app's generated package.
const stock = `package app.bentovault.desktop

import android.os.Bundle
import androidx.activity.enableEdgeToEdge

class MainActivity : TauriActivity() {
  override fun onCreate(savedInstanceState: Bundle?) {
    enableEdgeToEdge()
    super.onCreate(savedInstanceState)
  }
}
`;
const theme = `<resources xmlns:tools="http://schemas.android.com/tools">
    <style name="Theme.bentovault" parent="Theme.Material3.DayNight.NoActionBar">
        <!-- Customize your theme here. -->
    </style>
</resources>`;
let cwd: string;
let activity: string;

beforeEach(() => {
  cwd = mkdtempSync(join(tmpdir(), 'bentovault-android-'));
  const main = join(cwd, 'src-tauri/gen/android/app/src/main');
  const pkg = join(main, 'java/app/bentovault/desktop');
  mkdirSync(pkg, { recursive: true });
  activity = join(pkg, 'MainActivity.kt');
  for (const variant of ['values', 'values-night']) {
    const dir = join(main, 'res', variant);
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, 'themes.xml'), theme);
  }
});

afterEach(() => rmSync(cwd, { recursive: true, force: true }));

function patch() {
  return spawnSync(process.execPath, [resolve('scripts/patch-android-insets.mjs')], {
    cwd, encoding: 'utf8',
  });
}

it('patches the stock activity once and preserves the package and DayNight themes', () => {
  writeFileSync(activity, stock.replaceAll('\n', '\r\n'));
  const first = patch();
  expect(first.status, first.stderr).toBe(0);
  expect(first.stdout).toContain('Patched');
  const kotlin = readFileSync(activity, 'utf8');
  expect(kotlin).toMatch(/^package app\.bentovault\.desktop\n\n(import [\w.]+\n)+\nclass MainActivity : TauriActivity\(\)/);
  for (const name of ['ViewCompat', 'WindowCompat', 'WindowInsetsCompat']) {
    expect(kotlin).toContain(`import androidx.core.view.${name}\n`);
  }
  for (const name of ['systemBars', 'displayCutout', 'ime']) {
    expect(kotlin).toContain(`WindowInsetsCompat.Type.${name}()`);
  }
  expect(kotlin).toContain('ViewCompat.setOnApplyWindowInsetsListener(content)');
  expect(kotlin).toContain('view.setPadding(safe.left, safe.top, safe.right, safe.bottom)');
  expect(kotlin).toContain('WindowInsetsCompat.CONSUMED');
  expect(kotlin).toContain('SOFT_INPUT_ADJUST_RESIZE');
  expect(kotlin).toContain('override fun onConfigurationChanged');
  expect(kotlin).toContain('Configuration.UI_MODE_NIGHT_YES');
  expect(kotlin).toContain('isAppearanceLightStatusBars = !dark');
  expect(kotlin).toContain('isAppearanceLightNavigationBars = !dark');
  const second = patch();
  expect(second.status, second.stderr).toBe(0);
  expect(second.stdout).toContain('already applied');
  expect(readFileSync(activity, 'utf8')).toBe(kotlin);
  for (const variant of ['values', 'values-night']) {
    expect(readFileSync(join(cwd, 'src-tauri/gen/android/app/src/main/res', variant, 'themes.xml'), 'utf8')).toBe(theme);
  }
});

it('fails loudly when the generated activity is missing', () => {
  const result = patch();
  expect(result.status).not.toBe(0);
  expect(result.stderr).toMatch(/MainActivity\.kt.*tauri android init/);
});

it('does not overwrite a customized or unexpected activity', () => {
  const custom = stock.replace('enableEdgeToEdge()', 'customSetup()');
  writeFileSync(activity, custom);
  const result = patch();
  expect(result.status).not.toBe(0);
  expect(result.stderr).toContain('Unexpected MainActivity.kt');
  expect(readFileSync(activity, 'utf8')).toBe(custom);
});
