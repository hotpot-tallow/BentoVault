import { existsSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { basename, join } from 'node:path';

const root = 'src-tauri/gen/android/app/src/main';
const activities = existsSync(root)
  ? readdirSync(root, { recursive: true }).filter((file) => basename(file) === 'MainActivity.kt')
  : [];
if (activities.length !== 1) {
  throw new Error(`Expected one MainActivity.kt under ${root}, found ${activities.length}. Run npx tauri android init --ci first.`);
}

const file = join(root, activities[0]);
const source = readFileSync(file, 'utf8').replaceAll('\r\n', '\n');
const packageLine = source.match(/^package [\w.\x60]+$/m)?.[0];
const template = readFileSync(new URL('./android/MainActivity.kt', import.meta.url), 'utf8')
  .replaceAll('\r\n', '\n');
const patched = `${packageLine}\n\n${template}`;

// Only replace the stock Tauri 2.13 activity. Refuse to overwrite local edits or a changed template.
const stock = `${packageLine}

import android.os.Bundle
import androidx.activity.enableEdgeToEdge

class MainActivity : TauriActivity() {
  override fun onCreate(savedInstanceState: Bundle?) {
    enableEdgeToEdge()
    super.onCreate(savedInstanceState)
  }
}`;
if (packageLine && source === patched) {
  console.log(`Android insets already applied to ${file}`);
} else if (packageLine && source.trim() === stock) {
  writeFileSync(file, patched);
  console.log(`Patched ${file} for system bars, display cutouts and keyboard insets`);
} else {
  throw new Error(`Unexpected MainActivity.kt template in ${file}. Check the Tauri CLI template and local edits before patching.`);
}
