import fs from 'node:fs';
import path from 'node:path';

const raw = process.argv[2]?.trim().replace(/^v/i, '');
if (!raw || !/^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/.test(raw)) {
  console.error('用法: npm run bump -- <版本号>  例如: npm run bump -- 0.2.0');
  process.exit(1);
}

const root = process.cwd();

// 1. package.json
const pkgPath = path.join(root, 'package.json');
const pkg = JSON.parse(fs.readFileSync(pkgPath, 'utf8'));
pkg.version = raw;
fs.writeFileSync(pkgPath, JSON.stringify(pkg, null, 2) + '\n', 'utf8');

// 2. src-tauri/tauri.conf.json
const tauriConfPath = path.join(root, 'src-tauri', 'tauri.conf.json');
const tauriConf = JSON.parse(fs.readFileSync(tauriConfPath, 'utf8'));
tauriConf.version = raw;
fs.writeFileSync(tauriConfPath, JSON.stringify(tauriConf, null, 2) + '\n', 'utf8');

// 3. src-tauri/Cargo.toml
const cargoPath = path.join(root, 'src-tauri', 'Cargo.toml');
const cargo = fs.readFileSync(cargoPath, 'utf8');
const nextCargo = cargo.replace(/^version\s*=\s*"[^"]+"/m, `version = "${raw}"`);
fs.writeFileSync(cargoPath, nextCargo, 'utf8');

// 4. src/lib/updater.ts
const updaterPath = path.join(root, 'src', 'lib', 'updater.ts');
const updater = fs.readFileSync(updaterPath, 'utf8');
const nextUpdater = updater.replace(
  /export const APP_VERSION = '[^']+';/,
  `export const APP_VERSION = '${raw}';`,
);
fs.writeFileSync(updaterPath, nextUpdater, 'utf8');

// 5. src/agent/mcpServer.ts
const mcpPath = path.join(root, 'src', 'agent', 'mcpServer.ts');
if (fs.existsSync(mcpPath)) {
  const mcp = fs.readFileSync(mcpPath, 'utf8');
  const nextMcp = mcp.replace(
    /(name:\s*'bentovault',\s*\r?\n\s*version:\s*')[^']+(')/,
    `$1${raw}$2`,
  );
  fs.writeFileSync(mcpPath, nextMcp, 'utf8');
}

// 6. package-lock.json (root project entry)
const pkgLockPath = path.join(root, 'package-lock.json');
if (fs.existsSync(pkgLockPath)) {
  const lock = JSON.parse(fs.readFileSync(pkgLockPath, 'utf8'));
  lock.version = raw;
  if (lock.packages && lock.packages['']) {
    lock.packages[''].version = raw;
  }
  fs.writeFileSync(pkgLockPath, JSON.stringify(lock, null, 2) + '\n', 'utf8');
}

// 7. src-tauri/Cargo.lock (bentovault package entry)
const cargoLockPath = path.join(root, 'src-tauri', 'Cargo.lock');
if (fs.existsSync(cargoLockPath)) {
  const cargoLock = fs.readFileSync(cargoLockPath, 'utf8');
  const nextCargoLock = cargoLock.replace(
    /(name = "bentovault"\r?\nversion = ")[^"]+(")/,
    `$1${raw}$2`,
  );
  fs.writeFileSync(cargoLockPath, nextCargoLock, 'utf8');
}

console.log(`已同步版本号为 v${raw}:`);
console.log('  - package.json');
console.log('  - package-lock.json');
console.log('  - src-tauri/tauri.conf.json');
console.log('  - src-tauri/Cargo.toml');
console.log('  - src-tauri/Cargo.lock');
console.log('  - src/lib/updater.ts');
console.log('  - src/agent/mcpServer.ts');
console.log('');
console.log('下一步发布三端自动更新版本：');
console.log(`  git add -A && git commit -m "release: v${raw}"`);
console.log(`  git tag v${raw} && git push origin main --tags`);
