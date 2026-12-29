use reqwest::Client;
use serde::{Deserialize, Serialize};
use std::collections::HashMap;
use std::time::Duration;

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ManifestUpdateInfo {
    pub current_version: String,
    pub latest_version: String,
    pub has_update: bool,
    pub notes: String,
    pub pub_date: Option<String>,
    pub download_url: Option<String>,
    pub release_url: Option<String>,
}

#[derive(Debug, Deserialize)]
struct LatestJsonPlatform {
    url: String,
}

#[derive(Debug, Deserialize)]
struct LatestJsonPayload {
    version: String,
    #[serde(default)]
    notes: String,
    #[serde(default)]
    pub_date: Option<String>,
    #[serde(default)]
    release_url: Option<String>,
    #[serde(default)]
    android: Option<LatestJsonPlatform>,
    #[serde(default)]
    platforms: HashMap<String, LatestJsonPlatform>,
}

fn parse_semver_triple(v: &str) -> Option<(u64, u64, u64, Option<String>)> {
    let trimmed = v.trim().trim_start_matches(['v', 'V']);
    let without_build = trimmed.split_once('+').map(|(a, _)| a).unwrap_or(trimmed);
    let (core, pre) = match without_build.split_once('-') {
        Some((c, p)) if !p.is_empty() => (c, Some(p.to_string())),
        _ => (without_build, None),
    };
    let mut parts = core.split('.');
    let major = parts.next()?.parse::<u64>().ok()?;
    let minor = parts.next().unwrap_or("0").parse::<u64>().ok()?;
    let patch = parts.next().unwrap_or("0").parse::<u64>().ok()?;
    Some((major, minor, patch, pre))
}

fn compare_prerelease(a: &str, b: &str) -> std::cmp::Ordering {
    let a_parts: Vec<&str> = a.split('.').collect();
    let b_parts: Vec<&str> = b.split('.').collect();
    for (pa, pb) in a_parts.iter().zip(b_parts.iter()) {
        if pa == pb {
            continue;
        }
        match (pa.parse::<u64>(), pb.parse::<u64>()) {
            (Ok(na), Ok(nb)) => return na.cmp(&nb),
            (Ok(_), Err(_)) => return std::cmp::Ordering::Less,
            (Err(_), Ok(_)) => return std::cmp::Ordering::Greater,
            (Err(_), Err(_)) => return pa.cmp(pb),
        }
    }
    a_parts.len().cmp(&b_parts.len())
}

pub fn is_newer_version(current: &str, latest: &str) -> bool {
    let (Some(c), Some(l)) = (parse_semver_triple(current), parse_semver_triple(latest)) else {
        return false;
    };
    if (l.0, l.1, l.2) != (c.0, c.1, c.2) {
        return (l.0, l.1, l.2) > (c.0, c.1, c.2);
    }
    match (&c.3, &l.3) {
        (Some(_), None) => true,
        (None, Some(_)) | (None, None) => false,
        (Some(cp), Some(lp)) => compare_prerelease(lp, cp) == std::cmp::Ordering::Greater,
    }
}

pub fn parse_latest_manifest(current: &str, raw_json: &str) -> Result<ManifestUpdateInfo, String> {
    let payload: LatestJsonPayload =
        serde_json::from_str(raw_json).map_err(|e| format!("更新清单 latest.json 格式无效: {}", e))?;
    let latest_clean = payload.version.trim().trim_start_matches(['v', 'V']).to_string();
    let android_url = payload
        .android
        .map(|a| a.url)
        .or_else(|| payload.platforms.get("android").map(|p| p.url.clone()))
        .or_else(|| payload.platforms.get("android-aarch64").map(|p| p.url.clone()));

    Ok(ManifestUpdateInfo {
        current_version: current.to_string(),
        latest_version: latest_clean.clone(),
        has_update: is_newer_version(current, &latest_clean),
        notes: payload.notes,
        pub_date: payload.pub_date,
        download_url: android_url,
        release_url: payload.release_url,
    })
}

pub async fn fetch_manifest_update(endpoint_url: &str) -> Result<ManifestUpdateInfo, String> {
    let current = env!("CARGO_PKG_VERSION");
    if endpoint_url.contains("/OWNER/") {
        return Err("尚未配置 GitHub 仓库地址（请运行 npm run set-repo -- 你的用户名/bentovault）".to_string());
    }
    let client = Client::builder()
        .timeout(Duration::from_secs(15))
        .user_agent(format!("BentoVault/{}", current))
        .build()
        .map_err(|e| format!("初始化更新检查客户端失败: {}", e))?;

    let resp = client
        .get(endpoint_url)
        .send()
        .await
        .map_err(|e| format!("无法连接更新源: {}", e))?;

    if !resp.status().is_success() {
        return Err(format!("获取更新清单失败（HTTP {}）", resp.status().as_u16()));
    }
    let text = resp.text().await.map_err(|e| e.to_string())?;
    parse_latest_manifest(current, &text)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn compares_semver_versions_accurately() {
        assert!(is_newer_version("0.1.0", "0.2.0"));
        assert!(is_newer_version("0.1.0", "v0.1.1"));
        assert!(is_newer_version("0.1.0-beta.1", "0.1.0"));
        assert!(is_newer_version("0.1.0-beta.1", "0.1.0-beta.2"));
        assert!(is_newer_version("0.1.0-beta.2", "0.1.0-beta.10"));
        assert!(is_newer_version("0.1.0-alpha.1", "0.1.0-beta.1"));
        assert!(!is_newer_version("0.1.0-beta.2", "0.1.0-beta.1"));
        assert!(!is_newer_version("0.2.0", "0.2.0"));
        assert!(!is_newer_version("0.2.0", "0.1.9"));
        assert!(!is_newer_version("0.2.0", "0.2.0-rc.1"));
    }

    #[test]
    fn parses_unified_latest_json_for_android_and_desktop() {
        let json = r#"{
          "version": "0.2.0",
          "notes": "新增自动更新与多端同步优化",
          "pub_date": "2026-12-30T10:00:00Z",
          "release_url": "https://github.com/demo/bentovault/releases/tag/v0.2.0",
          "android": {
            "url": "https://github.com/demo/bentovault/releases/download/v0.2.0/BentoVault-0.2.0-android.apk"
          },
          "platforms": {
            "windows-x86_64": { "url": "https://example.com/setup.exe", "signature": "sig" }
          }
        }"#;
        let info = parse_latest_manifest("0.1.0", json).unwrap();
        assert!(info.has_update);
        assert_eq!(info.latest_version, "0.2.0");
        assert!(info.download_url.unwrap().ends_with(".apk"));
    }
}
