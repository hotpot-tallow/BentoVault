import fs from 'node:fs';
import path from 'node:path';

const repo = process.argv[2]?.trim().replace(/^https?:\/\/github\.com\//i, '').replace(/\.git$/i, '').replace(/^\/+|\/+$/g, '');
if (!repo || !/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(repo)) {
  console.error('用法: npm run set-repo -- <GitHub用户名>/<仓库名>  例如: npm run set-repo -- yourname/bentovault');
  process.exit(1);
}

const root = process.cwd();
const endpoint = `https://github.com/${repo}/releases/latest/download/latest.json`;

// 1. src-tauri/tauri.conf.json
const tauriConfPath = path.join(root, 'src-tauri', 'tauri.conf.json');
const tauriConf = JSON.parse(fs.readFileSync(tauriConfPath, 'utf8'));
tauriConf.plugins = tauriConf.plugins || {};
tauriConf.plugins.updater = tauriConf.plugins.updater || {};
tauriConf.plugins.updater.endpoints = [endpoint];
fs.writeFileSync(tauriConfPath, JSON.stringify(tauriConf, null, 2) + '\n', 'utf8');

// 2. src/lib/updater.ts
const updaterPath = path.join(root, 'src', 'lib', 'updater.ts');
const updater = fs.readFileSync(updaterPath, 'utf8');
const nextUpdater = updater.replace(
  /export const RELEASE_REPO = '[^']+';/,
  `export const RELEASE_REPO = '${repo}';`,
);
fs.writeFileSync(updaterPath, nextUpdater, 'utf8');

console.log(`已绑定自动更新发布仓库: ${repo}`);
console.log(`更新清单地址: ${endpoint}`);
