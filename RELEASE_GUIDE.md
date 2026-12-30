# BentoVault 三端自动更新与发版指南

桌面端（Windows / Linux）已集成 Tauri 官方 `tauri-plugin-updater` + `tauri-plugin-process`（启动静默检查、顶栏温和徽章、签名校验下载、一键安装重启）；Android 端同步读取同一份 `latest.json` 检测新版本并跳转下载新版 APK 覆盖安装。

---

## 首次配置（仅需 3 步）

### 第 1 步：创建 GitHub 公开仓库并绑定更新地址
> 公开仓库仅存放程序源码与安装包，**绝不包含你的任何笔记、参数文件或 WebDAV 账号密码**。

在项目根目录运行一条命令，把你的 GitHub 仓库地址写入 `tauri.conf.json` 和前端更新模块：

```powershell
npm run set-repo -- 你的GitHub用户名/bentovault
```

### 第 2 步：在 GitHub 仓库配置签名密钥（Secrets）
打开 GitHub 仓库 → **Settings → Secrets and variables → Actions → New repository secret**：

1. **桌面端自动更新私钥（必填，否则 `tauri-plugin-updater` 无法签名）**
   - Secret 名称：`TAURI_SIGNING_PRIVATE_KEY`
   - Secret 内容：打开本机仓库外安全目录中的 `C:\Users\Administrator\.bentovault-keys\tauri-updater.key`，完整复制里面的全部内容粘贴进去（**切勿把此文件放进代码仓库**）。
   - 对应的公钥已经自动写入 `src-tauri/tauri.conf.json`。
2. **Android 固定覆盖升级签名（强烈推荐，一次配置，以后所有新 APK 都能直接覆盖升级不丢数据）**
   - 在本机（或任意有 JDK `keytool` 的环境）生成一次固定证书：
     ```powershell
     keytool -genkey -v -keystore "$env:USERPROFILE\.bentovault-keys\android-release.jks" -keyalg RSA -keysize 2048 -validity 10000 -alias bentovault
     ```
   - 将证书转为 Base64 并填入以下 4 个 GitHub Secrets：
     - `ANDROID_KEYSTORE_BASE64`：`[Convert]::ToBase64String([IO.File]::ReadAllBytes("$env:USERPROFILE\.bentovault-keys\android-release.jks"))`
     - `ANDROID_KEYSTORE_PASSWORD`：你设置的 keystore 密码
     - `ANDROID_KEY_ALIAS`：`bentovault`
     - `ANDROID_KEY_PASSWORD`：你设置的 key 密码
   - *（若暂不填这 4 项，CI 仍会正常产出可安装的 APK，只是后续换签名时需先卸载再装。）*

### 第 3 步：推送代码并触发首次三端发版

```powershell
git add -A
git commit -m "chore: initial BentoVault v0.1.0 with auto-updater"
git remote add origin https://github.com/你的GitHub用户名/bentovault.git
git push -u origin main
git tag v0.1.0
git push origin v0.1.0
```

推送标签后，GitHub Actions 会自动编译并发布：
- Windows：NSIS 安装包（`.exe` + `.sig`）、MSI 安装包
- Linux：`AppImage`（+ `.sig`）、`.deb`
- Android：`BentoVault_0.1.0_android.apk`
- 统一更新清单：`latest.json`

---

## 本地构建 Android

每次重新生成 Android 工程后，在项目根目录运行安全区补丁，再构建 APK。补丁可重复运行，GitHub Actions 已自动执行。不要直接修改会被重新生成的 `src-tauri/gen`。

```powershell
npx tauri android init --ci
node scripts/patch-android-insets.mjs
npx tauri android build --apk --target aarch64
```

## 日常发版流程（以后每次更新只需 2 步）

改完代码后：

```powershell
# 1. 一键同步 4 处版本号（package.json / tauri.conf.json / Cargo.toml / updater.ts）
npm run bump -- 0.2.0

# 2. 提交并推标签，GitHub Actions 自动构建三端并发布 Release + latest.json
git add -A
git commit -m "release: v0.2.0"
git tag v0.2.0
git push origin main --tags
```

发版完成几分钟后：
- **Windows / Linux**：打开软件自动在顶栏出现「新版本 v0.2.0」徽章（也可在设置页点「检查更新」），点「立即下载并重启」即可原地无缝升级。
- **Android**：顶栏或设置页提示新版本，点「下载新版 APK」直接覆盖安装。
