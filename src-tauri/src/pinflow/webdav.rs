// ===============================================================================================
// PinFlow 坚果云 / 通用 WebDAV 增量双向同步引擎 (pinflow/webdav)
// ===============================================================================================
// 职责：
// 1. 将 WebDAV 凭据隔离保存在本机应用配置目录（webdav.json），绝不进入 workspace/ 或云端；
// 2. 与安卓端 MdReader 的 PinFlowSyncManager 保持 100% 协议与冲突策略对称；
// 3. 结合 ETag + SHA-256 增量对比与 8 秒防抖 + 60 秒限流冷却，彻底避开坚果云免费版频率限制。

use super::workspace::{
    is_plan_data_empty, is_valid_day_str, list_plan_days, load_plan_data_for_day,
    migrate_legacy_todos_if_needed, notes_dir_path, plan_file_path, prune_plan_files_for_today,
    save_plan_data_for_day, today_day_str, SyncedPlanData,
};
use chrono::Local;
use regex::Regex;
use reqwest::blocking::Client;
use reqwest::header::{HeaderValue, CONTENT_TYPE};
use reqwest::Method;
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use std::collections::{BTreeSet, HashMap};
use std::fs;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Mutex, OnceLock};
use std::time::{Duration, SystemTime, UNIX_EPOCH};

const DEFAULT_JIANGUOYUN_URL: &str = "https://dav.jianguoyun.com/dav/";
const DEFAULT_REMOTE_DIR: &str = "PinFlow";
const WEBDAV_CONFIG_FILE: &str = "webdav.json";
const WEBDAV_STATE_FILE: &str = "webdav_sync_state.json";

#[cfg(any(target_os = "macos", target_os = "windows"))]
const CONFIG_DIR_NAME: &str = "com.orivale.Arolia";
#[cfg(not(any(target_os = "macos", target_os = "windows")))]
const CONFIG_DIR_NAME: &str = "com.orivale.arolia";

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase", default)]
pub struct WebDavConfig {
    pub enabled: bool,
    pub server_url: String,
    pub remote_dir: String,
    pub username: String,
    pub password: String,
}

impl Default for WebDavConfig {
    fn default() -> Self {
        Self {
            enabled: false,
            server_url: DEFAULT_JIANGUOYUN_URL.to_string(),
            remote_dir: DEFAULT_REMOTE_DIR.to_string(),
            username: String::new(),
            password: String::new(),
        }
    }
}

impl WebDavConfig {
    pub fn normalized(&self) -> Self {
        let server_url = self.server_url.trim();
        let remote_dir = self.remote_dir.trim().trim_matches('/');
        Self {
            enabled: self.enabled,
            server_url: if server_url.is_empty() {
                DEFAULT_JIANGUOYUN_URL.to_string()
            } else {
                server_url.to_string()
            },
            remote_dir: if remote_dir.is_empty() {
                DEFAULT_REMOTE_DIR.to_string()
            } else {
                remote_dir.to_string()
            },
            username: self.username.trim().to_string(),
            password: self.password.trim().to_string(),
        }
    }

    pub fn is_configured(&self) -> bool {
        !self.server_url.trim().is_empty()
            && !self.username.trim().is_empty()
            && !self.password.trim().is_empty()
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct WebDavSyncStatus {
    pub kind: String, // "idle" | "syncing" | "success" | "rate_limited" | "error"
    pub message: String,
    pub last_sync_ms: u64,
}

impl Default for WebDavSyncStatus {
    fn default() -> Self {
        Self {
            kind: "idle".to_string(),
            message: "未开启云同步".to_string(),
            last_sync_ms: 0,
        }
    }
}

#[derive(Debug, Clone, Default)]
pub struct SyncRunOutput {
    pub summary: String,
    pub updated_plan_days: Vec<String>,
    pub updated_note_days: Vec<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize, Default)]
struct SyncFileMeta {
    last_synced_hash: String,
    last_remote_etag: String,
    last_synced_at: u64,
}

#[derive(Debug, Clone, Serialize, Deserialize, Default)]
struct SyncStateStore {
    files: HashMap<String, SyncFileMeta>,
}

#[derive(Debug, Clone, PartialEq)]
pub struct RemoteDavEntry {
    pub name: String,
    pub is_directory: bool,
    pub etag: String,
    pub size_bytes: u64,
}

pub struct WebDavRuntime {
    pub config_dir: PathBuf,
    pub sync_lock: Mutex<()>,
    pub status: Mutex<WebDavSyncStatus>,
    pub cooldown_until_ms: AtomicU64,
    pub debounce_gen: AtomicU64,
}

impl WebDavRuntime {
    pub fn new(config_base_dir: Option<PathBuf>) -> Self {
        let dir = config_base_dir
            .map(|b| b.join(CONFIG_DIR_NAME))
            .unwrap_or_else(|| PathBuf::from("."));
        let initial_cfg = load_webdav_config_from_dir(&dir);
        let initial_status = if initial_cfg.enabled && initial_cfg.is_configured() {
            WebDavSyncStatus {
                kind: "idle".to_string(),
                message: "坚果云已就绪".to_string(),
                last_sync_ms: 0,
            }
        } else {
            WebDavSyncStatus::default()
        };
        Self {
            config_dir: dir,
            sync_lock: Mutex::new(()),
            status: Mutex::new(initial_status),
            cooldown_until_ms: AtomicU64::new(0),
            debounce_gen: AtomicU64::new(0),
        }
    }

    pub fn get_status(&self) -> WebDavSyncStatus {
        self.status
            .lock()
            .map(|g| g.clone())
            .unwrap_or_default()
    }

    pub fn set_status(&self, kind: &str, message: impl Into<String>, last_sync_ms: Option<u64>) -> WebDavSyncStatus {
        let mut guard = self.status.lock().expect("webdav status lock");
        guard.kind = kind.to_string();
        guard.message = message.into();
        if let Some(ts) = last_sync_ms {
            guard.last_sync_ms = ts;
        }
        guard.clone()
    }
}

fn now_ms() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis() as u64)
        .unwrap_or(0)
}

fn sha256_hex(content: &str) -> String {
    let normalized = content.replace("\r\n", "\n");
    let mut hasher = Sha256::new();
    hasher.update(normalized.as_bytes());
    let out = hasher.finalize();
    let mut hex = String::with_capacity(out.len() * 2);
    for b in out {
        hex.push_str(&format!("{b:02x}"));
    }
    hex
}

/// 当出现“本地变动且远端 ETag 变化/缺失”时，结合上次同步哈希判断远端内容是否真的被另一端修改。
fn is_remote_truly_modified(meta: Option<&SyncFileMeta>, remote_hash: &str) -> bool {
    match meta {
        Some(m) if !m.last_synced_hash.is_empty() => m.last_synced_hash != remote_hash,
        _ => true,
    }
}

fn atomic_write_text(path: &Path, content: &str) -> Result<(), String> {
    if let Some(parent) = path.parent() {
        fs::create_dir_all(parent).map_err(|e| format!("创建目录失败: {e}"))?;
    }
    let tmp = path.with_extension("dav.tmp");
    fs::write(&tmp, content).map_err(|e| format!("写入临时文件失败: {e}"))?;
    fs::rename(&tmp, path).map_err(|e| {
        let _ = fs::remove_file(&tmp);
        format!("替换文件失败: {e}")
    })
}

pub fn load_webdav_config_from_dir(config_dir: &Path) -> WebDavConfig {
    let path = config_dir.join(WEBDAV_CONFIG_FILE);
    fs::read_to_string(&path)
        .ok()
        .and_then(|raw| serde_json::from_str::<WebDavConfig>(&raw).ok())
        .map(|c| c.normalized())
        .unwrap_or_default()
}

pub fn save_webdav_config_to_dir(config_dir: &Path, config: &WebDavConfig) -> Result<WebDavConfig, String> {
    let clean = config.normalized();
    let path = config_dir.join(WEBDAV_CONFIG_FILE);
    let json = serde_json::to_string_pretty(&clean).map_err(|e| format!("序列化 WebDAV 配置失败: {e}"))?;
    atomic_write_text(&path, &json)?;
    Ok(clean)
}

fn load_sync_state(config_dir: &Path) -> SyncStateStore {
    let path = config_dir.join(WEBDAV_STATE_FILE);
    fs::read_to_string(&path)
        .ok()
        .and_then(|raw| serde_json::from_str::<SyncStateStore>(&raw).ok())
        .unwrap_or_default()
}

fn save_sync_state(config_dir: &Path, store: &SyncStateStore) {
    let path = config_dir.join(WEBDAV_STATE_FILE);
    if let Ok(json) = serde_json::to_string_pretty(store) {
        let _ = atomic_write_text(&path, &json);
    }
}

fn build_http_client() -> Result<Client, String> {
    Client::builder()
        .connect_timeout(Duration::from_secs(12))
        .timeout(Duration::from_secs(28))
        .build()
        .map_err(|e| format!("初始化 HTTP 客户端失败: {e}"))
}

fn build_url(config: &WebDavConfig, relative_path: &str) -> String {
    let base = config.server_url.trim().trim_end_matches('/');
    let root = config.remote_dir.trim().trim_matches('/');
    let rel = relative_path.trim().trim_start_matches('/');
    let mut parts = Vec::new();
    if !root.is_empty() {
        parts.extend(root.split('/').filter(|s| !s.is_empty()));
    }
    if !rel.is_empty() {
        parts.extend(rel.split('/').filter(|s| !s.is_empty()));
    }
    if parts.is_empty() {
        format!("{base}/")
    } else {
        format!("{base}/{}", parts.join("/"))
    }
}

#[derive(Debug)]
enum DavError {
    RateLimited(String),
    Other(String),
}

impl DavError {
    fn into_message(self) -> String {
        match self {
            DavError::RateLimited(m) | DavError::Other(m) => m,
        }
    }
}

fn check_status_code(status: u16, action: &str) -> Result<(), DavError> {
    match status {
        401 | 403 => Err(DavError::Other(format!(
            "{action} 鉴权失败（HTTP {status}），请检查坚果云邮箱与应用密码"
        ))),
        429 | 503 => Err(DavError::RateLimited(format!(
            "坚果云请求频率受限（HTTP {status}），已暂停并稍后重试"
        ))),
        _ => Ok(()),
    }
}

fn ensure_remote_dir(client: &Client, config: &WebDavConfig, relative_dir: &str) -> Result<(), DavError> {
    let base = config.server_url.trim().trim_end_matches('/');
    let root_segs: Vec<&str> = config
        .remote_dir
        .trim()
        .trim_matches('/')
        .split('/')
        .filter(|s| !s.is_empty())
        .collect();
    let sub_segs: Vec<&str> = relative_dir
        .trim()
        .trim_matches('/')
        .split('/')
        .filter(|s| !s.is_empty())
        .collect();
    let mkcol = Method::from_bytes(b"MKCOL").map_err(|e| DavError::Other(e.to_string()))?;

    let mut acc = Vec::new();
    for seg in root_segs.into_iter().chain(sub_segs.into_iter()) {
        acc.push(seg);
        let url = format!("{base}/{}/", acc.join("/"));
        let resp = client
            .request(mkcol.clone(), &url)
            .basic_auth(&config.username, Some(&config.password))
            .send()
            .map_err(|e| DavError::Other(format!("连接坚果云失败: {e}")))?;
        let code = resp.status().as_u16();
        check_status_code(code, &format!("创建目录 {seg}"))?;
        if !matches!(code, 200 | 201 | 204 | 301 | 405) {
            return Err(DavError::Other(format!("创建目录 {seg} 失败（HTTP {code}）")));
        }
    }
    Ok(())
}

fn list_remote_dir(
    client: &Client,
    config: &WebDavConfig,
    relative_dir: &str,
) -> Result<Vec<RemoteDavEntry>, DavError> {
    let dir_url = format!("{}/", build_url(config, relative_dir).trim_end_matches('/'));
    let propfind = Method::from_bytes(b"PROPFIND").map_err(|e| DavError::Other(e.to_string()))?;
    let body = r#"<?xml version="1.0" encoding="utf-8"?>
<d:propfind xmlns:d="DAV:">
  <d:prop>
    <d:resourcetype/>
    <d:getetag/>
    <d:getlastmodified/>
    <d:getcontentlength/>
  </d:prop>
</d:propfind>"#;

    let resp = client
        .request(propfind, &dir_url)
        .basic_auth(&config.username, Some(&config.password))
        .header("Depth", "1")
        .header(CONTENT_TYPE, HeaderValue::from_static("application/xml; charset=utf-8"))
        .body(body)
        .send()
        .map_err(|e| DavError::Other(format!("列举远端目录失败: {e}")))?;

    let code = resp.status().as_u16();
    if code == 404 {
        return Ok(Vec::new());
    }
    check_status_code(code, &format!("列举目录 {relative_dir}"))?;
    if !(200..300).contains(&code) {
        return Err(DavError::Other(format!("PROPFIND 失败（HTTP {code}）")));
    }
    let xml = resp.text().map_err(|e| DavError::Other(e.to_string()))?;
    Ok(parse_multistatus_xml(&xml, &dir_url))
}

fn get_remote_text(
    client: &Client,
    config: &WebDavConfig,
    relative_path: &str,
) -> Result<(String, String), DavError> {
    let url = build_url(config, relative_path);
    let resp = client
        .get(&url)
        .basic_auth(&config.username, Some(&config.password))
        .send()
        .map_err(|e| DavError::Other(format!("下载 {relative_path} 失败: {e}")))?;
    let code = resp.status().as_u16();
    check_status_code(code, &format!("下载 {relative_path}"))?;
    if !(200..300).contains(&code) {
        return Err(DavError::Other(format!("下载失败（HTTP {code}）")));
    }
    let etag = resp
        .headers()
        .get("ETag")
        .and_then(|v| v.to_str().ok())
        .map(normalize_etag)
        .unwrap_or_default();
    let text = resp
        .text()
        .map_err(|e| DavError::Other(e.to_string()))?
        .trim_start_matches('\u{feff}')
        .to_string();
    Ok((text, etag))
}

fn put_remote_text(
    client: &Client,
    config: &WebDavConfig,
    relative_path: &str,
    content: &str,
    content_type: &'static str,
) -> Result<String, DavError> {
    let url = build_url(config, relative_path);
    let resp = client
        .put(&url)
        .basic_auth(&config.username, Some(&config.password))
        .header(CONTENT_TYPE, HeaderValue::from_static(content_type))
        .body(content.as_bytes().to_vec())
        .send()
        .map_err(|e| DavError::Other(format!("上传 {relative_path} 失败: {e}")))?;
    let code = resp.status().as_u16();
    check_status_code(code, &format!("上传 {relative_path}"))?;
    if !(200..300).contains(&code) {
        return Err(DavError::Other(format!("上传失败（HTTP {code}）")));
    }
    let etag = resp
        .headers()
        .get("ETag")
        .and_then(|v| v.to_str().ok())
        .map(normalize_etag)
        .unwrap_or_default();
    Ok(etag)
}

fn delete_remote_file(
    client: &Client,
    config: &WebDavConfig,
    relative_path: &str,
) -> Result<(), DavError> {
    let url = build_url(config, relative_path);
    let resp = client
        .delete(&url)
        .basic_auth(&config.username, Some(&config.password))
        .send()
        .map_err(|e| DavError::Other(format!("删除远端 {relative_path} 失败: {e}")))?;
    let code = resp.status().as_u16();
    if code == 404 {
        return Ok(());
    }
    check_status_code(code, &format!("删除 {relative_path}"))?;
    if !(200..300).contains(&code) {
        return Err(DavError::Other(format!("删除失败（HTTP {code}）")));
    }
    Ok(())
}

pub fn normalize_etag(raw: &str) -> String {
    let mut s = raw.trim();
    if let Some(rest) = s.strip_prefix("W/").or_else(|| s.strip_prefix("w/")) {
        s = rest;
    }
    s.trim_matches('"').replace("&quot;", "").trim().to_string()
}

fn percent_decode(input: &str) -> String {
    let bytes = input.as_bytes();
    let mut out = Vec::with_capacity(bytes.len());
    let mut i = 0;
    while i < bytes.len() {
        if bytes[i] == b'%' && i + 2 < bytes.len() {
            if let Ok(hex) = std::str::from_utf8(&bytes[i + 1..i + 3]) {
                if let Ok(val) = u8::from_str_radix(hex, 16) {
                    out.push(val);
                    i += 3;
                    continue;
                }
            }
        }
        out.push(bytes[i]);
        i += 1;
    }
    String::from_utf8_lossy(&out).into_owned()
}

fn extract_url_path(raw: &str) -> String {
    if let Ok(parsed) = reqwest::Url::parse(raw) {
        return percent_decode(parsed.path()).trim_end_matches('/').to_string();
    }
    percent_decode(raw).trim_end_matches('/').to_string()
}

pub fn parse_multistatus_xml(xml: &str, request_dir_url: &str) -> Vec<RemoteDavEntry> {
    static RESP_RE: OnceLock<Regex> = OnceLock::new();
    static HREF_RE: OnceLock<Regex> = OnceLock::new();
    static ETAG_RE: OnceLock<Regex> = OnceLock::new();
    static LEN_RE: OnceLock<Regex> = OnceLock::new();
    static COL_RE: OnceLock<Regex> = OnceLock::new();

    let resp_re = RESP_RE.get_or_init(|| {
        Regex::new(r"(?is)<(?:\w+:)?response\b[^>]*>(.*?)</(?:\w+:)?response>").unwrap()
    });
    let href_re = HREF_RE.get_or_init(|| {
        Regex::new(r"(?is)<(?:\w+:)?href\b[^>]*>(.*?)</(?:\w+:)?href>").unwrap()
    });
    let etag_re = ETAG_RE.get_or_init(|| {
        Regex::new(r"(?is)<(?:\w+:)?getetag\b[^>]*>(.*?)</(?:\w+:)?getetag>").unwrap()
    });
    let len_re = LEN_RE.get_or_init(|| {
        Regex::new(r"(?is)<(?:\w+:)?getcontentlength\b[^>]*>(.*?)</(?:\w+:)?getcontentlength>").unwrap()
    });
    let col_re = COL_RE.get_or_init(|| Regex::new(r"(?i)<(?:\w+:)?collection\b").unwrap());

    let req_path = extract_url_path(request_dir_url);
    let mut entries = Vec::new();
    for cap in resp_re.captures_iter(xml) {
        let block = &cap[1];
        let Some(href_cap) = href_re.captures(block) else {
            continue;
        };
        let raw_href = href_cap[1].trim();
        if raw_href.is_empty() {
            continue;
        }
        let href_path = extract_url_path(raw_href);
        if href_path.eq_ignore_ascii_case(&req_path) {
            continue;
        }
        let name = href_path.rsplit('/').next().unwrap_or("").trim().to_string();
        if name.is_empty() {
            continue;
        }
        let is_directory = col_re.is_match(block) || raw_href.ends_with('/');
        let etag = etag_re
            .captures(block)
            .map(|c| normalize_etag(&c[1]))
            .unwrap_or_default();
        let size_bytes = len_re
            .captures(block)
            .and_then(|c| c[1].trim().parse::<u64>().ok())
            .unwrap_or(0);
        entries.push(RemoteDavEntry {
            name,
            is_directory,
            etag,
            size_bytes,
        });
    }
    entries
}

pub fn test_webdav_connection(config: &WebDavConfig) -> Result<String, String> {
    let clean = config.normalized();
    if !clean.is_configured() {
        return Err("请填写完整的服务器地址、账号邮箱和应用密码".to_string());
    }
    let client = build_http_client()?;
    ensure_remote_dir(&client, &clean, "").map_err(DavError::into_message)?;
    ensure_remote_dir(&client, &clean, "plans").map_err(DavError::into_message)?;
    ensure_remote_dir(&client, &clean, "notes").map_err(DavError::into_message)?;
    Ok("连接成功，远端 PinFlow 目录已就绪".to_string())
}

pub fn run_webdav_sync(
    rt: &WebDavRuntime,
    workspace_dir: &Path,
    force: bool,
) -> Result<SyncRunOutput, String> {
    let config = load_webdav_config_from_dir(&rt.config_dir);
    if !config.is_configured() {
        if force {
            rt.set_status("idle", "请先填写坚果云账号与应用密码", None);
        }
        return Err("未配置坚果云账号与应用密码".to_string());
    }
    // 自动开关仅拦截非手动（自动）同步；用户主动点击「立即同步」(force=true) 随时放行
    if !force && !config.enabled {
        return Err("自动同步已关闭".to_string());
    }

    let now = now_ms();
    if !force && now < rt.cooldown_until_ms.load(Ordering::SeqCst) {
        return Err("坚果云限流冷却中，稍后自动重试".to_string());
    }

    let _guard = rt.sync_lock.lock().map_err(|_| "同步锁异常".to_string())?;
    rt.set_status("syncing", "正在与坚果云同步...", None);

    let result = sync_workspace_inner(&rt.config_dir, workspace_dir, &config);
    match result {
        Ok(out) => {
            rt.set_status("success", out.summary.clone(), Some(now_ms()));
            Ok(out)
        }
        Err(DavError::RateLimited(msg)) => {
            rt.cooldown_until_ms.store(now_ms() + 60_000, Ordering::SeqCst);
            rt.set_status("rate_limited", msg.clone(), None);
            Err(msg)
        }
        Err(DavError::Other(msg)) => {
            rt.set_status("error", msg.clone(), None);
            Err(msg)
        }
    }
}

fn sync_workspace_inner(
    config_dir: &Path,
    workspace_dir: &Path,
    config: &WebDavConfig,
) -> Result<SyncRunOutput, DavError> {
    let client = build_http_client().map_err(DavError::Other)?;
    let mut state = load_sync_state(config_dir);

    ensure_remote_dir(&client, config, "plans")?;
    ensure_remote_dir(&client, config, "notes")?;

    let mut uploaded = 0usize;
    let mut downloaded = 0usize;
    let mut conflicts = 0usize;
    let mut output = SyncRunOutput::default();

    // 1. 同步 plans/YYYY-MM-DD.json（历史最多保留 2 个非空日 + 今天 + 明天，清理过期与空计划）
    let today = today_day_str();
    migrate_legacy_todos_if_needed(workspace_dir, &today);
    let _ = prune_plan_files_for_today(workspace_dir, &today);

    let remote_plans: HashMap<String, RemoteDavEntry> = list_remote_dir(&client, config, "plans")?
        .into_iter()
        .filter_map(|e| {
            if e.is_directory {
                return None;
            }
            let stem = e.name.strip_suffix(".json")?;
            if is_valid_day_str(stem) {
                Some((stem.to_string(), e))
            } else {
                None
            }
        })
        .collect();

    let local_plan_days: BTreeSet<String> = list_plan_days(workspace_dir).into_iter().collect();
    let mut all_plan_days = BTreeSet::new();
    all_plan_days.extend(remote_plans.keys().cloned());
    all_plan_days.extend(local_plan_days.iter().cloned());

    // 先同步所有候选按天计划（超出 2 天历史窗口的更早远端日期直接远端清理，避免旧文件回流）
    let mut history_seen = 0usize;
    let mut plans_need_etag_refresh = false;
    let mut days_desc: Vec<String> = all_plan_days.into_iter().collect();
    days_desc.reverse();

    for day in days_desc {
        if day.as_str() < today.as_str() {
            if history_seen >= super::workspace::MAX_HISTORY_PLAN_DAYS {
                // 超出 2 天历史窗口：清理远端和本地，防止回流
                if remote_plans.contains_key(&day) {
                    let key = format!("plans/{day}.json");
                    let _ = delete_remote_file(&client, config, &key);
                    state.files.remove(&key);
                }
                if let Ok(lp) = plan_file_path(workspace_dir, &day) {
                    let _ = fs::remove_file(lp);
                }
                continue;
            }
        }

        let (u, d, changed_local, need_refresh) =
            sync_daily_plan_file(&client, config, workspace_dir, &mut state, &day, remote_plans.get(&day))?;
        uploaded += u;
        downloaded += d;
        if changed_local {
            output.updated_plan_days.push(day.clone());
        }
        if need_refresh {
            plans_need_etag_refresh = true;
        }

        // 若该历史日确实非空，计入已保留的历史配额；空文件会被清掉，不占用 2 天配额
        if day.as_str() < today.as_str() {
            if let Ok(lp) = plan_file_path(workspace_dir, &day) {
                if lp.exists() {
                    let plan = load_plan_data_for_day(workspace_dir, &day);
                    if !is_plan_data_empty(&plan) {
                        history_seen += 1;
                    }
                }
            }
        }
    }

    // 同步后再做一次本地清理，若删掉了空文件或超期文件，一并清理云端
    let pruned_days = prune_plan_files_for_today(workspace_dir, &today);
    for day in pruned_days {
        let key = format!("plans/{day}.json");
        if remote_plans.contains_key(&day) {
            let _ = delete_remote_file(&client, config, &key);
        }
        state.files.remove(&key);
    }

    if plans_need_etag_refresh {
        if let Ok(fresh_plans) = list_remote_dir(&client, config, "plans") {
            for entry in fresh_plans {
                if !entry.is_directory && !entry.etag.is_empty() {
                    let key = format!("plans/{}", entry.name);
                    if let Some(meta) = state.files.get_mut(&key) {
                        meta.last_remote_etag = entry.etag;
                    }
                }
            }
        }
    }

    // 2. 同步 notes/*.md
    let remote_notes: HashMap<String, RemoteDavEntry> = list_remote_dir(&client, config, "notes")?
        .into_iter()
        .filter(|e| !e.is_directory && e.name.to_lowercase().ends_with(".md"))
        .map(|e| (e.name.clone(), e))
        .collect();

    let notes_dir = notes_dir_path(workspace_dir);
    let mut local_notes: HashMap<String, PathBuf> = HashMap::new();
    if let Ok(entries) = fs::read_dir(&notes_dir) {
        for entry in entries.flatten() {
            let path = entry.path();
            if path.is_file() {
                if let Some(name) = path.file_name().and_then(|n| n.to_str()) {
                    if name.to_lowercase().ends_with(".md") {
                        local_notes.insert(name.to_string(), path);
                    }
                }
            }
        }
    }

    let mut all_names = BTreeSet::new();
    all_names.extend(remote_notes.keys().cloned());
    all_names.extend(local_notes.keys().cloned());

    let mut notes_need_etag_refresh = false;
    for name in all_names {
        let (u, d, c, updated_day, need_refresh) = sync_note_file(
            &client,
            config,
            &notes_dir,
            &mut state,
            &name,
            local_notes.get(&name),
            remote_notes.get(&name),
        )?;
        uploaded += u;
        downloaded += d;
        conflicts += c;
        if need_refresh {
            notes_need_etag_refresh = true;
        }
        if let Some(day) = updated_day {
            output.updated_note_days.push(day);
        }
    }

    if notes_need_etag_refresh {
        if let Ok(fresh_notes) = list_remote_dir(&client, config, "notes") {
            for entry in fresh_notes {
                if !entry.is_directory && !entry.etag.is_empty() {
                    let key = format!("notes/{}", entry.name);
                    if let Some(meta) = state.files.get_mut(&key) {
                        meta.last_remote_etag = entry.etag;
                    }
                }
            }
        }
    }

    save_sync_state(config_dir, &state);
    output.summary = if conflicts > 0 {
        format!("同步完成（上传 {uploaded} / 下载 {downloaded}，保留 {conflicts} 份冲突备份）")
    } else if uploaded == 0 && downloaded == 0 {
        "已是最新".to_string()
    } else {
        format!("同步完成（上传 {uploaded} / 下载 {downloaded}）")
    };
    Ok(output)
}

fn sync_daily_plan_file(
    client: &Client,
    config: &WebDavConfig,
    workspace_dir: &Path,
    state: &mut SyncStateStore,
    day: &str,
    remote_entry: Option<&RemoteDavEntry>,
) -> Result<(usize, usize, bool, bool), DavError> {
    let key = format!("plans/{day}.json");
    let local_path = plan_file_path(workspace_dir, day).map_err(DavError::Other)?;
    let local_text = fs::read_to_string(&local_path).ok();
    let local_hash = local_text.as_deref().map(sha256_hex).unwrap_or_default();
    let meta = state.files.get(&key).cloned();

    let Some(remote) = remote_entry else {
        if let Some(text) = local_text {
            let new_etag = put_remote_text(client, config, &key, &text, "application/json; charset=utf-8")?;
            let need_refresh = new_etag.is_empty();
            state.files.insert(
                key,
                SyncFileMeta {
                    last_synced_hash: local_hash,
                    last_remote_etag: new_etag,
                    last_synced_at: now_ms(),
                },
            );
            return Ok((1, 0, false, need_refresh));
        }
        return Ok((0, 0, false, false));
    };

    let Some(local_raw) = local_text else {
        // 如果之前同步过且远端 ETag 没变，而本地被用户清空删除了，则同步删除远端空文件
        if let Some(prev) = &meta {
            if !remote.etag.is_empty() && prev.last_remote_etag == remote.etag {
                let _ = delete_remote_file(client, config, &key);
                state.files.remove(&key);
                return Ok((0, 0, false, false));
            }
        }
        let (remote_text, etag) = get_remote_text(client, config, &key)?;
        let parsed: SyncedPlanData =
            serde_json::from_str(&remote_text).map_err(|e| DavError::Other(format!("解析远端 {day}.json 失败: {e}")))?;
        if is_plan_data_empty(&parsed) {
            let _ = delete_remote_file(client, config, &key);
            state.files.remove(&key);
            return Ok((0, 0, false, false));
        }
        save_plan_data_for_day(workspace_dir, day, &parsed).map_err(DavError::Other)?;
        let persisted = fs::read_to_string(&local_path).unwrap_or(remote_text);
        state.files.insert(
            key,
            SyncFileMeta {
                last_synced_hash: sha256_hex(&persisted),
                last_remote_etag: if etag.is_empty() { remote.etag.clone() } else { etag },
                last_synced_at: now_ms(),
            },
        );
        return Ok((0, 1, true, false));
    };

    let local_changed = meta.as_ref().map(|m| m.last_synced_hash != local_hash).unwrap_or(true);
    let remote_changed = meta
        .as_ref()
        .map(|m| !remote.etag.is_empty() && m.last_remote_etag != remote.etag)
        .unwrap_or(true);

    if !local_changed && !remote_changed {
        return Ok((0, 0, false, false));
    }
    if local_changed && !remote_changed {
        let new_etag = put_remote_text(client, config, &key, &local_raw, "application/json; charset=utf-8")?;
        let need_refresh = new_etag.is_empty();
        state.files.insert(
            key,
            SyncFileMeta {
                last_synced_hash: local_hash,
                last_remote_etag: new_etag,
                last_synced_at: now_ms(),
            },
        );
        return Ok((1, 0, false, need_refresh));
    }
    if !local_changed && remote_changed {
        let (remote_text, etag) = get_remote_text(client, config, &key)?;
        let eff_etag = if etag.is_empty() { remote.etag.clone() } else { etag };
        if sha256_hex(&remote_text) == local_hash {
            state.files.insert(
                key,
                SyncFileMeta {
                    last_synced_hash: local_hash,
                    last_remote_etag: eff_etag,
                    last_synced_at: now_ms(),
                },
            );
            return Ok((0, 0, false, false));
        }
        let parsed: SyncedPlanData =
            serde_json::from_str(&remote_text).map_err(|e| DavError::Other(format!("解析远端 {day}.json 失败: {e}")))?;
        save_plan_data_for_day(workspace_dir, day, &parsed).map_err(DavError::Other)?;
        let persisted = fs::read_to_string(&local_path).unwrap_or(remote_text);
        state.files.insert(
            key,
            SyncFileMeta {
                last_synced_hash: sha256_hex(&persisted),
                last_remote_etag: eff_etag,
                last_synced_at: now_ms(),
            },
        );
        return Ok((0, 1, true, false));
    }

    let (remote_text, etag) = get_remote_text(client, config, &key)?;
    let eff_etag = if etag.is_empty() { remote.etag.clone() } else { etag };
    let remote_hash = sha256_hex(&remote_text);
    if remote_hash == local_hash {
        state.files.insert(
            key,
            SyncFileMeta {
                last_synced_hash: local_hash,
                last_remote_etag: eff_etag,
                last_synced_at: now_ms(),
            },
        );
        return Ok((0, 0, false, false));
    }
    if !is_remote_truly_modified(meta.as_ref(), &remote_hash) {
        let new_etag = put_remote_text(client, config, &key, &local_raw, "application/json; charset=utf-8")?;
        let need_refresh = new_etag.is_empty();
        state.files.insert(
            key,
            SyncFileMeta {
                last_synced_hash: local_hash,
                last_remote_etag: new_etag,
                last_synced_at: now_ms(),
            },
        );
        return Ok((1, 0, false, need_refresh));
    }

    let local_plan = load_plan_data_for_day(workspace_dir, day);
    let remote_plan = serde_json::from_str::<SyncedPlanData>(&remote_text).ok();
    if let Some(rp) = remote_plan {
        if rp.updated_at >= local_plan.updated_at {
            save_plan_data_for_day(workspace_dir, day, &rp).map_err(DavError::Other)?;
            let persisted = fs::read_to_string(&local_path).unwrap_or(remote_text);
            state.files.insert(
                key,
                SyncFileMeta {
                    last_synced_hash: sha256_hex(&persisted),
                    last_remote_etag: eff_etag,
                    last_synced_at: now_ms(),
                },
            );
            return Ok((0, 1, true, false));
        }
    }

    let new_etag = put_remote_text(client, config, &key, &local_raw, "application/json; charset=utf-8")?;
    let need_refresh = new_etag.is_empty();
    state.files.insert(
        key,
        SyncFileMeta {
            last_synced_hash: local_hash,
            last_remote_etag: new_etag,
            last_synced_at: now_ms(),
        },
    );
    Ok((1, 0, false, need_refresh))
}

fn sync_note_file(
    client: &Client,
    config: &WebDavConfig,
    notes_dir: &Path,
    state: &mut SyncStateStore,
    file_name: &str,
    local_path: Option<&PathBuf>,
    remote_entry: Option<&RemoteDavEntry>,
) -> Result<(usize, usize, usize, Option<String>, bool), DavError> {
    let key = format!("notes/{file_name}");
    let local_text = local_path.and_then(|p| fs::read_to_string(p).ok());
    let local_hash = local_text.as_deref().map(sha256_hex).unwrap_or_default();
    let meta = state.files.get(&key).cloned();
    let day_stem = file_name.strip_suffix(".md").map(str::to_string);

    let Some(remote) = remote_entry else {
        if let Some(text) = local_text {
            let clean_text = text.replace("\r\n", "\n");
            let new_etag = put_remote_text(client, config, &key, &clean_text, "text/markdown; charset=utf-8")?;
            let need_refresh = new_etag.is_empty();
            state.files.insert(
                key,
                SyncFileMeta {
                    last_synced_hash: local_hash,
                    last_remote_etag: new_etag,
                    last_synced_at: now_ms(),
                },
            );
            return Ok((1, 0, 0, None, need_refresh));
        }
        return Ok((0, 0, 0, None, false));
    };

    let Some(local_raw) = local_text else {
        let (remote_text, etag) = get_remote_text(client, config, &key)?;
        let clean_remote = remote_text.replace("\r\n", "\n");
        atomic_write_text(&notes_dir.join(file_name), &clean_remote).map_err(DavError::Other)?;
        state.files.insert(
            key,
            SyncFileMeta {
                last_synced_hash: sha256_hex(&clean_remote),
                last_remote_etag: if etag.is_empty() { remote.etag.clone() } else { etag },
                last_synced_at: now_ms(),
            },
        );
        return Ok((0, 1, 0, day_stem, false));
    };

    let local_changed = meta.as_ref().map(|m| m.last_synced_hash != local_hash).unwrap_or(true);
    let remote_changed = meta
        .as_ref()
        .map(|m| !remote.etag.is_empty() && m.last_remote_etag != remote.etag)
        .unwrap_or(true);

    if !local_changed && !remote_changed {
        return Ok((0, 0, 0, None, false));
    }
    if local_changed && !remote_changed {
        let clean_local = local_raw.replace("\r\n", "\n");
        let new_etag = put_remote_text(client, config, &key, &clean_local, "text/markdown; charset=utf-8")?;
        let need_refresh = new_etag.is_empty();
        state.files.insert(
            key,
            SyncFileMeta {
                last_synced_hash: local_hash,
                last_remote_etag: new_etag,
                last_synced_at: now_ms(),
            },
        );
        return Ok((1, 0, 0, None, need_refresh));
    }
    if !local_changed && remote_changed {
        let (remote_text, etag) = get_remote_text(client, config, &key)?;
        let clean_remote = remote_text.replace("\r\n", "\n");
        let eff_etag = if etag.is_empty() { remote.etag.clone() } else { etag };
        if sha256_hex(&clean_remote) == local_hash {
            state.files.insert(
                key,
                SyncFileMeta {
                    last_synced_hash: local_hash,
                    last_remote_etag: eff_etag,
                    last_synced_at: now_ms(),
                },
            );
            return Ok((0, 0, 0, None, false));
        }
        atomic_write_text(&notes_dir.join(file_name), &clean_remote).map_err(DavError::Other)?;
        state.files.insert(
            key,
            SyncFileMeta {
                last_synced_hash: sha256_hex(&clean_remote),
                last_remote_etag: eff_etag,
                last_synced_at: now_ms(),
            },
        );
        return Ok((0, 1, 0, day_stem, false));
    }

    // 二次哈希校验：彻底防止因坚果云 PUT 不返回 ETag 导致的假冲突与“吞字”
    let (remote_text, etag) = get_remote_text(client, config, &key)?;
    let clean_remote = remote_text.replace("\r\n", "\n");
    let clean_local = local_raw.replace("\r\n", "\n");
    let eff_etag = if etag.is_empty() { remote.etag.clone() } else { etag };
    let remote_hash = sha256_hex(&clean_remote);

    if remote_hash == local_hash {
        state.files.insert(
            key,
            SyncFileMeta {
                last_synced_hash: local_hash,
                last_remote_etag: eff_etag,
                last_synced_at: now_ms(),
            },
        );
        return Ok((0, 0, 0, None, false));
    }

    if !is_remote_truly_modified(meta.as_ref(), &remote_hash) {
        let new_etag = put_remote_text(client, config, &key, &clean_local, "text/markdown; charset=utf-8")?;
        let need_refresh = new_etag.is_empty();
        state.files.insert(
            key,
            SyncFileMeta {
                last_synced_hash: local_hash,
                last_remote_etag: new_etag,
                last_synced_at: now_ms(),
            },
        );
        return Ok((1, 0, 0, None, need_refresh));
    }

    // 真正的双端并发修改：保留用户当前正在编辑的本地版本推为主文件，将远端旧版另存为冲突备份，绝不吞掉刚写的字
    let stamp = Local::now().format("%Y%m%d-%H%M%S").to_string();
    let stem = file_name.strip_suffix(".md").unwrap_or(file_name);
    let conflict_name = format!("{stem}.conflict-remote-{stamp}.md");
    atomic_write_text(&notes_dir.join(&conflict_name), &clean_remote).map_err(DavError::Other)?;
    let conflict_key = format!("notes/{conflict_name}");
    let conflict_etag =
        put_remote_text(client, config, &conflict_key, &clean_remote, "text/markdown; charset=utf-8")?;
    state.files.insert(
        conflict_key,
        SyncFileMeta {
            last_synced_hash: remote_hash,
            last_remote_etag: conflict_etag,
            last_synced_at: now_ms(),
        },
    );

    let new_etag = put_remote_text(client, config, &key, &clean_local, "text/markdown; charset=utf-8")?;
    state.files.insert(
        key,
        SyncFileMeta {
            last_synced_hash: local_hash,
            last_remote_etag: new_etag,
            last_synced_at: now_ms(),
        },
    );
    Ok((2, 0, 1, None, true))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parses_jianguoyun_propfind_xml_and_normalizes_etag() {
        let xml = r#"<?xml version="1.0" encoding="utf-8"?>
        <d:multistatus xmlns:d="DAV:">
          <d:response>
            <d:href>/dav/PinFlow/notes/</d:href>
            <d:propstat><d:prop><d:resourcetype><d:collection/></d:resourcetype></d:prop></d:propstat>
          </d:response>
          <d:response>
            <d:href>/dav/PinFlow/notes/2026-12-30.md</d:href>
            <d:propstat><d:prop>
              <d:resourcetype/>
              <d:getetag>W/"abc-999"</d:getetag>
              <d:getcontentlength>312</d:getcontentlength>
            </d:prop></d:propstat>
          </d:response>
          <d:response>
            <d:href>/dav/PinFlow/notes/%E6%97%A5%E8%AE%B0.md</d:href>
            <d:propstat><d:prop>
              <d:resourcetype/>
              <d:getetag>&quot;etag-cn&quot;</d:getetag>
              <d:getcontentlength>88</d:getcontentlength>
            </d:prop></d:propstat>
          </d:response>
        </d:multistatus>"#;

        let entries =
            parse_multistatus_xml(xml, "https://dav.jianguoyun.com/dav/PinFlow/notes/");
        assert_eq!(entries.len(), 2);
        assert_eq!(entries[0].name, "2026-12-30.md");
        assert!(!entries[0].is_directory);
        assert_eq!(entries[0].etag, "abc-999");
        assert_eq!(entries[0].size_bytes, 312);
        assert_eq!(entries[1].name, "日记.md");
        assert_eq!(entries[1].etag, "etag-cn");
    }

    #[test]
    fn roundtrips_webdav_config_outside_workspace() {
        let tmp = std::env::temp_dir().join(format!("pinflow_dav_cfg_{}", now_ms()));
        let cfg = WebDavConfig {
            enabled: true,
            server_url: " https://dav.jianguoyun.com/dav/ ".into(),
            remote_dir: "/PinFlow/".into(),
            username: " user@example.com ".into(),
            password: " app-pass ".into(),
        };
        let saved = save_webdav_config_to_dir(&tmp, &cfg).unwrap();
        assert_eq!(saved.remote_dir, "PinFlow");
        assert_eq!(saved.username, "user@example.com");
        let loaded = load_webdav_config_from_dir(&tmp);
        assert_eq!(loaded, saved);
        let _ = fs::remove_dir_all(&tmp);
    }

    #[test]
    fn recognizes_unchanged_remote_by_content_hash_even_when_etag_missing() {
        let base_hash = sha256_hex("# 随记\n\n第一行\n");
        let meta = SyncFileMeta {
            last_synced_hash: base_hash.clone(),
            last_remote_etag: String::new(),
            last_synced_at: 1,
        };
        // 即使 ETag 为空且换行符从 LF 变为 CRLF，只要内容哈希未变，就应判定远端未改动
        assert!(!is_remote_truly_modified(
            Some(&meta),
            &sha256_hex("# 随记\r\n\r\n第一行\r\n")
        ));
        assert!(is_remote_truly_modified(
            Some(&meta),
            &sha256_hex("# 随记\n\n另一端新写的内容\n")
        ));
    }
}
