#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

mod local_proof;
mod ui_pages;
mod updater;

use axum::{
    body::Body,
    extract::{
        ws::{Message as AxumWsMessage, WebSocket, WebSocketUpgrade},
        Request, State,
    },
    http::{HeaderMap, HeaderName, HeaderValue, Method, StatusCode},
    middleware::Next,
    response::{IntoResponse, Response},
    routing::{get, post},
    Json, Router,
};
use futures_util::{SinkExt, StreamExt};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::{
    collections::{HashMap, HashSet},
    fs,
    net::SocketAddr,
    path::PathBuf,
    sync::{
        atomic::{AtomicBool, AtomicUsize, Ordering},
        Arc, Mutex, RwLock,
    },
    time::Duration,
};
use tauri::{
    image::Image,
    menu::{CheckMenuItem, Menu, MenuItem, PredefinedMenuItem},
    tray::{MouseButton, MouseButtonState, TrayIconBuilder, TrayIconEvent},
    AppHandle, Manager, WindowEvent,
};
use tauri_plugin_notification::NotificationExt;
use tokio::net::TcpListener;
use tokio_tungstenite::{
    client_async_tls_with_config, connect_async_tls_with_config,
    tungstenite::{client::IntoClientRequest, Message as TungMessage},
    Connector,
};

const PINNED_CA_PEM: &[u8] = include_bytes!("../certs/vibesquad-ca.crt");
const TRAY_ICON_PNG: &[u8] = include_bytes!("../icons/32x32.png");

const DEFAULT_LAN_HOST: &str = "";
const DEFAULT_MESHNET_HOST: &str = "";
const DEFAULT_MESHNET_IP_HOST: &str = "";

/// The bundled/local VibeSquad server. (DEFAULT_LAN_HOST stays empty so no personal IPs ship in the binary.)
fn default_server_host() -> String {
    "127.0.0.1:4180".to_string()
}

fn default_fallback_host() -> String {
    DEFAULT_MESHNET_HOST.to_string()
}

fn default_start_at_login() -> bool {
    true
}

fn default_update_channel() -> String {
    "stable".to_string()
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DesktopConfig {
    #[serde(default)]
    pub server_mode: String,
    #[serde(default = "default_server_host")]
    pub server_host: String,
    #[serde(default = "default_fallback_host")]
    pub fallback_host: String,
    #[serde(default)]
    pub last_lan_host: String,
    #[serde(default)]
    pub last_meshnet_host: String,
    #[serde(default)]
    pub device_token: String,
    /// Defaults ON (a config with no value counts as on; an explicit `false` stays off): the login entry starts the
    /// server + runner with no window (`--background`), so agents are reachable without opening the app.
    #[serde(default = "default_start_at_login")]
    pub start_at_login: bool,
    #[serde(default)]
    pub last_hash: String,
    /// Full UI route (path + query + hash), e.g. `/?team=x&agent=y`; restored after any reconnect or reload.
    #[serde(default)]
    pub last_route: String,
    #[serde(default = "default_update_channel")]
    pub update_channel: String,
    /// True once the user picked a channel (Settings). Until then a beta build follows beta
    /// (docs/PLAN_BUGS_BATCH1.md block 0d): the "stable" written at first run is only the default.
    #[serde(default)]
    pub update_channel_explicit: bool,
}

impl Default for DesktopConfig {
    fn default() -> Self {
        Self {
            server_mode: String::new(),
            server_host: default_server_host(),
            fallback_host: default_fallback_host(),
            last_lan_host: String::new(),
            last_meshnet_host: String::new(),
            device_token: String::new(),
            start_at_login: default_start_at_login(),
            last_hash: String::new(),
            last_route: String::new(),
            update_channel: default_update_channel(),
            update_channel_explicit: false,
        }
    }
}

/// Unifies config storage into `%LOCALAPPDATA%\com.vibesquad.desktop` alongside WebView2 state.
pub fn config_dir() -> PathBuf {
    if let Ok(custom) = std::env::var("VIBESQUAD_DESKTOP_CONFIG_DIR") {
        let trimmed = custom.trim();
        if !trimmed.is_empty() {
            return PathBuf::from(trimmed);
        }
    }
    if let Ok(local_appdata) = std::env::var("LOCALAPPDATA") {
        if !local_appdata.trim().is_empty() {
            return PathBuf::from(local_appdata).join("com.vibesquad.desktop");
        }
    }
    if let Ok(appdata) = std::env::var("APPDATA") {
        if !appdata.trim().is_empty() {
            return PathBuf::from(appdata).join("com.vibesquad.desktop");
        }
    }
    PathBuf::from(".").join(".vibesquad-desktop")
}

/// Removes legacy `%APPDATA%\VibeSquad` directory so stale config from earlier builds never traps the user.
pub fn cleanup_legacy_config_dir() {
    if std::env::var("VIBESQUAD_DESKTOP_CONFIG_DIR").is_ok() {
        return;
    }
    if let Ok(appdata) = std::env::var("APPDATA") {
        let legacy_dir = PathBuf::from(appdata).join("VibeSquad");
        if legacy_dir.exists() {
            let _ = fs::remove_dir_all(&legacy_dir);
        }
    }
}

pub fn config_file_path() -> PathBuf {
    config_dir().join("desktop-config.json")
}

/// Strips a leading UTF-8 BOM (`\u{feff}` / `EF BB BF`) written by PowerShell `Set-Content`.
pub fn strip_bom(s: &str) -> &str {
    s.trim_start_matches('\u{feff}')
}

pub fn strip_bom_bytes(b: &[u8]) -> &[u8] {
    b.strip_prefix(&[0xEF, 0xBB, 0xBF]).unwrap_or(b)
}

static DESKTOP_CONFIG_WARNING: std::sync::OnceLock<Mutex<Option<String>>> =
    std::sync::OnceLock::new();

fn config_warning_slot() -> &'static Mutex<Option<String>> {
    DESKTOP_CONFIG_WARNING.get_or_init(|| Mutex::new(None))
}

pub fn get_config_warning() -> Option<String> {
    config_warning_slot().lock().ok().and_then(|g| g.clone())
}

pub fn set_config_warning(warning: Option<String>) {
    if let Ok(mut g) = config_warning_slot().lock() {
        *g = warning;
    }
}

pub fn load_config() -> DesktopConfig {
    cleanup_legacy_config_dir();
    let path = config_file_path();
    if path.exists() {
        match fs::read_to_string(&path) {
            Ok(raw) => {
                let had_bom = raw.starts_with('\u{feff}');
                let cleaned = strip_bom(&raw);
                match serde_json::from_str::<DesktopConfig>(cleaned) {
                    Ok(mut cfg) => {
                        if cfg.server_host.trim().is_empty() && cfg.server_mode != "remote" {
                            cfg.server_host = default_server_host();
                        }
                        if cfg.fallback_host.trim().is_empty() {
                            cfg.fallback_host = default_fallback_host();
                        }
                        if cfg.update_channel != "beta" && cfg.update_channel != "stable" {
                            cfg.update_channel = default_update_channel();
                        }
                        if cfg.server_mode.trim().is_empty() {
                            if !cfg.device_token.trim().is_empty() || !is_local_host(&cfg.server_host) {
                                cfg.server_mode = "remote".to_string();
                            }
                        }
                        // P3 relay cut: a config left in the legacy "relay" mode (or any other unknown
                        // mode) is no longer recognised, so the desktop would neither proxy nor start a
                        // server. Migrate it to the native local default and persist it.
                        if migrate_legacy_server_mode(&mut cfg) {
                            let _ = save_config(&cfg);
                        }
                        set_config_warning(None);
                        if had_bom {
                            let _ = save_config(&cfg);
                        }
                        return cfg;
                    }
                    Err(err) => {
                        let msg = format!(
                            "Invalid JSON in desktop-config.json ({}): {}",
                            path.display(),
                            err
                        );
                        eprintln!("[vibesquad-desktop] {}", msg);
                        set_config_warning(Some(msg));
                        // Never overwrite a corrupt config file on disk with defaults.
                        return DesktopConfig::default();
                    }
                }
            }
            Err(err) => {
                let msg = format!(
                    "Failed reading desktop-config.json ({}): {}",
                    path.display(),
                    err
                );
                eprintln!("[vibesquad-desktop] {}", msg);
                set_config_warning(Some(msg));
                return DesktopConfig::default();
            }
        }
    }
    set_config_warning(None);
    let cfg = DesktopConfig::default();
    let _ = save_config(&cfg);
    cfg
}

/// P3 relay cut: the legacy `"relay"` mode (and any other unknown non-empty mode) is no longer
/// recognised, so the desktop would neither proxy nor start a server. Maps it to the native local
/// default (with the default loopback host) and returns true so the caller persists the migration.
pub fn migrate_legacy_server_mode(cfg: &mut DesktopConfig) -> bool {
    if !cfg.server_mode.trim().is_empty() && cfg.server_mode != "local" && cfg.server_mode != "remote" {
        cfg.server_mode = "local".to_string();
        cfg.server_host = default_server_host();
        true
    } else {
        false
    }
}

pub fn is_lan_host(host: &str) -> bool {
    let ip_part = normalize_host(host)
        .split(':')
        .next()
        .unwrap_or("")
        .trim()
        .to_string();
    let parts: Vec<u16> = ip_part
        .split('.')
        .filter_map(|p| p.parse::<u16>().ok())
        .collect();
    if parts.len() == 4 {
        if parts[0] == 192 && parts[1] == 168 {
            return true;
        }
        if parts[0] == 10 {
            return true;
        }
        if parts[0] == 172 && (16..=31).contains(&parts[1]) {
            return true;
        }
    }
    false
}

pub fn save_config(cfg: &DesktopConfig) -> Result<(), String> {
    let dir = config_dir();
    fs::create_dir_all(&dir).map_err(|e| e.to_string())?;
    let path = dir.join("desktop-config.json");
    let json_str = serde_json::to_string_pretty(cfg).map_err(|e| e.to_string())?;
    fs::write(&path, json_str).map_err(|e| e.to_string())?;
    set_config_warning(None);
    Ok(())
}

/// Exact loopback names only (with or without a port): `localhost.evil.com` or `127.0.0.1.nip.io` are remote.
pub fn is_local_host(host: &str) -> bool {
    let clean = normalize_host(host).to_lowercase();
    let (name, rest) = if clean.starts_with('[') {
        match clean.find(']') {
            Some(i) => clean.split_at(i + 1),
            None => return false,
        }
    } else {
        match clean.find(':') {
            Some(i) => clean.split_at(i),
            None => (clean.as_str(), ""),
        }
    };
    let port_ok = rest.is_empty() || rest.strip_prefix(':').map(|p| !p.is_empty() && p.bytes().all(|b| b.is_ascii_digit())).unwrap_or(false);
    port_ok && matches!(name, "localhost" | "127.0.0.1" | "[::1]")
}

pub fn normalize_host(input: &str) -> String {
    let mut s = input.trim().to_string();
    if let Some(rest) = s.strip_prefix("https://") {
        s = rest.to_string();
    } else if let Some(rest) = s.strip_prefix("http://") {
        s = rest.to_string();
    }
    if let Some(idx) = s.find('/') {
        s = s[..idx].to_string();
    }
    let s = s.trim().to_string();
    if s.is_empty() {
        return default_server_host();
    }
    if !s.contains(':') {
        format!("{}:4180", s)
    } else {
        s
    }
}

fn html_no_store_response(status: StatusCode, html_body: String) -> Response {
    Response::builder()
        .status(status)
        .header(
            axum::http::header::CONTENT_TYPE,
            "text/html; charset=utf-8",
        )
        .header(
            axum::http::header::CACHE_CONTROL,
            "no-store, no-cache, must-revalidate",
        )
        .body(Body::from(html_body))
        .unwrap_or_else(|_| StatusCode::INTERNAL_SERVER_ERROR.into_response())
}

/// Verifies that a local `127.0.0.1:4180` / `localhost:4180` server is actually running AND has a built `dist/index.html` (`<div id="root">`).
async fn check_local_server_healthy(client: &reqwest::Client, host: &str) -> Result<(), String> {
    let norm = normalize_host(host);
    let status_url = format!("http://{}/api/auth/status", norm);
    if let Ok(resp) = client
        .get(&status_url)
        .timeout(Duration::from_millis(1800))
        .send()
        .await
    {
        if let Ok(json_val) = resp.json::<Value>().await {
            if json_val.get("distReady").and_then(|v| v.as_bool()) == Some(false) {
                return Err("dist/index.html missing on localhost".to_string());
            }
        }
    }

    let root_url = format!("http://{}/", norm);
    let resp = client
        .get(&root_url)
        .timeout(Duration::from_millis(1800))
        .send()
        .await
        .map_err(|e| format!("Localhost unreachable: {}", e))?;

    if resp.status() != reqwest::StatusCode::OK {
        return Err(format!("Localhost returned HTTP {}", resp.status()));
    }
    let body = resp
        .text()
        .await
        .map_err(|e| format!("Failed reading localhost response: {}", e))?;
    if body.contains("dist/index.html missing") || !body.contains("<div id=\"root\">") {
        return Err("dist/index.html missing on localhost".to_string());
    }
    Ok(())
}

/// CLI flag the login entry passes: start the server + runner, open no window, exit.
pub const BACKGROUND_FLAG: &str = "--background";

pub fn is_background_arg(args: &[String]) -> bool {
    args.iter().skip(1).any(|a| a == BACKGROUND_FLAG)
}

/// The exact value stored in the Run key: the quoted exe plus the headless flag.
pub fn login_command_line(exe: &std::path::Path) -> String {
    format!("\"{}\" {}", exe.display(), BACKGROUND_FLAG)
}

const RUN_KEY: &str = "Software\\Microsoft\\Windows\\CurrentVersion\\Run";
const RUN_VALUE_NAME: &str = "VibeSquad";

/// Writes/removes the per-user Run entry under `subkey` (injectable so tests never touch the real Run key).
#[cfg(windows)]
fn write_run_entry(subkey: &str, enabled: bool, exe: &std::path::Path) -> Result<(), String> {
    use winreg::enums::*;
    use winreg::RegKey;
    let hkcu = RegKey::predef(HKEY_CURRENT_USER);
    let (run_key, _) = hkcu.create_subkey(subkey).map_err(|e| e.to_string())?;
    if enabled {
        run_key
            .set_value(RUN_VALUE_NAME, &login_command_line(exe))
            .map_err(|e| e.to_string())?;
    } else {
        let _ = run_key.delete_value(RUN_VALUE_NAME);
    }
    Ok(())
}

#[cfg(windows)]
fn set_start_at_login_registry(enabled: bool) -> Result<(), String> {
    let exe = std::env::current_exe().map_err(|e| e.to_string())?;
    write_run_entry(RUN_KEY, enabled, &exe)
}

#[cfg(not(windows))]
fn set_start_at_login_registry(_enabled: bool) -> Result<(), String> {
    Ok(())
}

fn port_of_host(host: &str) -> u16 {
    normalize_host(host)
        .rsplit(':')
        .next()
        .and_then(|p| p.parse::<u16>().ok())
        .unwrap_or(4180)
}

/// `--background`: make sure the VibeSquad server (which boots the runner) is up, with no window, then exit.
/// The server is spawned detached (own process group, broken away from this process's job when allowed) so it
/// outlives this launcher and a later app quit never reaches it. A healthy server is reused, never duplicated.
fn run_background(cfg: &DesktopConfig) -> i32 {
    // The off-switch always wins, even if a stale Run value survived.
    if !cfg.start_at_login {
        return 0;
    }
    let mode = cfg.server_mode.as_str();
    // Paired to someone else's server: nothing to run locally. Unset (fresh install) counts as local.
    if (!mode.is_empty() && mode != "local") || !is_local_host(&cfg.server_host) {
        return 0;
    }
    let Ok(rt) = tokio::runtime::Builder::new_current_thread().enable_all().build() else {
        return 1;
    };
    let Ok((client, _, _)) = build_http_and_ws_clients() else {
        return 1;
    };
    if rt.block_on(check_local_server_healthy(&client, &cfg.server_host)).is_ok() {
        return 0;
    }
    let _ = fs::remove_file(server_pid_path());
    let Some((node, runtime_dir)) = find_bundled_runtime() else {
        return 1;
    };
    let port = port_of_host(&cfg.server_host);
    let child = match spawn_server_process(&node, &runtime_dir, Some(port), true) {
        Ok(c) => c,
        Err(_) => return 1,
    };
    let _ = fs::create_dir_all(config_dir());
    let _ = fs::write(server_pid_path(), child.id().to_string());
    // Dropping `child` does not kill it; wait briefly for health so a failed boot shows in the exit code.
    for _ in 0..50 {
        if rt.block_on(check_local_server_healthy(&client, &cfg.server_host)).is_ok() {
            return 0;
        }
        std::thread::sleep(Duration::from_millis(200));
    }
    1
}

#[derive(Debug, Clone, Default)]
pub struct AgentAlertTracker {
    seeded: bool,
    needs_by_agent: HashMap<String, String>,
    pub running_agents: HashSet<String>,
    dedupe: HashSet<String>,
    prev_status: HashMap<String, String>,
    last_reply_line: HashMap<String, String>,
    finished_dedupe: HashSet<String>,
}

pub struct SharedAppState {
    pub config: RwLock<DesktopConfig>,
    pub active_upstream: RwLock<Option<String>>,
    pub setup_mode: AtomicBool,
    pub quitting: AtomicBool,
    pub needs_count: AtomicUsize,
    pub local_port: AtomicUsize,
    pub http_client: RwLock<reqwest::Client>,
    pub http_client_long: RwLock<reqwest::Client>,
    pub pooled_read_timeout: Duration,
    pub ws_tls_connector: RwLock<Connector>,
    pub app_handle: RwLock<Option<AppHandle>>,
    pub tray_needs_item: RwLock<Option<MenuItem<tauri::Wry>>>,
    pub tray_login_item: RwLock<Option<CheckMenuItem<tauri::Wry>>>,
    pub tracker: Mutex<AgentAlertTracker>,
    pub updater: Mutex<updater::UpdaterState>,
    /// The `node.exe server/serve.mjs` child we spawned (None when we reused an already-running server).
    pub managed_server: Mutex<Option<std::process::Child>>,
    /// When `managed_server` was spawned (the boot window is measured from here, not per call).
    pub managed_spawned_at: Mutex<Option<std::time::Instant>>,
    /// Serialises ensure_local_server_running so GET / and ping can't race each other's spawn/kill.
    pub ensure_lock: tokio::sync::Mutex<()>,
    /// Where the managed server's pid is recorded (tests inject a temp path).
    pub pid_path: PathBuf,
    pub last_notified_agent_id: RwLock<Option<String>>,
    /// Per-launch secret: the webview gets it as the vs_desktop cookie via /__desktop/boot, and every request
    /// to this proxy must carry it, so other local processes can't borrow the proxy's server credentials.
    pub desktop_key: String,
    /// Off only in --headless-proxy (test automation), where no webview exists to hold the cookie.
    pub require_desktop_key: AtomicBool,
    /// `~/.vibesquad/local-token`: sent as x-vibesquad-token to a local VibeSquad server (owner access).
    pub local_token_file: PathBuf,
    #[cfg(test)]
    pub test_drop_hyper_conn_once: AtomicBool,
}

impl SharedAppState {
    /// The local token to send to a local server. None in headless mode: with the desktop key off, any local
    /// process can reach this proxy, so it must not carry owner credentials.
    pub fn local_token(&self) -> Option<String> {
        if !self.require_desktop_key.load(Ordering::SeqCst) {
            return None;
        }
        read_local_token(&self.local_token_file)
    }

    pub fn client(&self) -> reqwest::Client {
        self.http_client.read().unwrap().clone()
    }

    pub fn long_client(&self) -> reqwest::Client {
        self.http_client_long.read().unwrap().clone()
    }

    pub fn client_for_deadline(&self, deadline: Option<Duration>) -> reqwest::Client {
        if deadline.is_some_and(|d| d > self.pooled_read_timeout) {
            self.long_client()
        } else {
            self.client()
        }
    }

    pub fn ws_connector(&self) -> Connector {
        self.ws_tls_connector.read().unwrap().clone()
    }

    pub fn reload_tls(&self) {
        if let Ok((http, http_long, ws)) = build_http_and_ws_clients() {
            *self.http_client.write().unwrap() = http;
            *self.http_client_long.write().unwrap() = http_long;
            *self.ws_tls_connector.write().unwrap() = ws;
        }
    }

    /// Builds the ordered candidate list for remote servers:
    /// `active_upstream` (if valid), configured `server_host`, Home LAN, Meshnet host, and Meshnet IP, deduplicated.
    pub fn candidate_hosts(&self) -> Vec<String> {
        let cfg = self.config.read().unwrap().clone();
        if cfg.server_mode.trim().is_empty() {
            return Vec::new();
        }
        let primary = normalize_host(&cfg.server_host);
        if cfg.server_mode == "local"
            || (cfg.server_mode != "remote" && is_local_host(&primary))
        {
            return vec![primary];
        }
        let fallback = if cfg.fallback_host.trim().is_empty() {
            String::new()
        } else {
            normalize_host(&cfg.fallback_host)
        };
        let mut list = Vec::new();
        let push_unique = |vec: &mut Vec<String>, h: String| {
            let trimmed = h.trim().to_string();
            if !trimmed.is_empty() && !is_local_host(&trimmed) && !vec.contains(&trimmed) {
                vec.push(trimmed);
            }
        };

        if let Some(active) = self.active_upstream.read().unwrap().clone() {
            if !is_local_host(&active) {
                push_unique(&mut list, active);
            }
        }
        push_unique(&mut list, primary);
        push_unique(&mut list, cfg.last_lan_host.clone());
        push_unique(&mut list, DEFAULT_LAN_HOST.to_string());
        push_unique(&mut list, fallback);
        push_unique(&mut list, cfg.last_meshnet_host.clone());
        push_unique(&mut list, DEFAULT_MESHNET_HOST.to_string());
        push_unique(&mut list, DEFAULT_MESHNET_IP_HOST.to_string());
        list
    }

    pub fn set_needs_count(&self, count: usize) {
        let _prev = self.needs_count.swap(count, Ordering::SeqCst);
        if let Some(item) = self.tray_needs_item.read().unwrap().as_ref() {
            let _ = item.set_text(format!("Needs You: {}", count));
        }
        if let Some(app) = self.app_handle.read().unwrap().as_ref() {
            if let Some(tray) = app.tray_by_id("main-tray") {
                let tooltip = if count > 0 {
                    format!("VibeSquad — {} needs you", count)
                } else {
                    "VibeSquad — Connected".to_string()
                };
                let _ = tray.set_tooltip(Some(&tooltip));
                if let Ok(icon) = render_tray_icon(count) {
                    let _ = tray.set_icon(Some(icon));
                }
            }
        }
    }

    pub fn fire_native_notification(&self, title: &str, body: &str) -> Result<(), String> {
        if let Some(app) = self.app_handle.read().unwrap().as_ref() {
            match app.notification().builder().title(title).body(body).show() {
                Ok(()) => Ok(()),
                Err(e) => {
                    eprintln!("[vibesquad-notify] fire_native_notification failed (title={}): {}", title, e);
                    Err(e.to_string())
                }
            }
        } else {
            Err("app_handle not ready".to_string())
        }
    }
}

pub fn render_tray_icon(needs_count: usize) -> Result<Image<'static>, String> {
    let img = image::load_from_memory(TRAY_ICON_PNG)
        .map_err(|e| e.to_string())?
        .into_rgba8();
    let (width, height) = img.dimensions();
    let mut raw = img.into_raw();

    if needs_count > 0 {
        // Overlay a bright magenta/hot-pink circular notification badge in bottom-right
        let cx = (width as i32) - 8;
        let cy = (height as i32) - 8;
        let outer_r = 7i32;
        let inner_r = 5i32;
        for y in 0..(height as i32) {
            for x in 0..(width as i32) {
                let dx = x - cx;
                let dy = y - cy;
                let dist_sq = dx * dx + dy * dy;
                if dist_sq <= outer_r * outer_r {
                    let idx = ((y as u32 * width + x as u32) * 4) as usize;
                    if dist_sq <= inner_r * inner_r {
                        // Bright neon magenta (#ff2a85) with a subtle top-left highlight
                        if dx < -1 && dy < -1 {
                            raw[idx] = 0xff;
                            raw[idx + 1] = 0x7a;
                            raw[idx + 2] = 0xb5;
                            raw[idx + 3] = 0xff;
                        } else {
                            raw[idx] = 0xff;
                            raw[idx + 1] = 0x2a;
                            raw[idx + 2] = 0x85;
                            raw[idx + 3] = 0xff;
                        }
                    } else {
                        // Dark border ring (#0c0b14)
                        raw[idx] = 0x0c;
                        raw[idx + 1] = 0x0b;
                        raw[idx + 2] = 0x14;
                        raw[idx + 3] = 0xff;
                    }
                }
            }
        }
    }

    Ok(Image::new_owned(raw, width, height))
}

fn vibesquad_home_dir() -> Option<PathBuf> {
    std::env::var("VIBESQUAD_HOME").map(PathBuf::from).ok().or_else(|| {
        std::env::var("USERPROFILE")
            .or_else(|_| std::env::var("HOME"))
            .ok()
            .map(|h| PathBuf::from(h).join(".vibesquad"))
    })
}

pub const DESKTOP_COOKIE: &str = "vs_desktop";
pub const LOCAL_TOKEN_HEADER: &str = "x-vibesquad-token";

pub fn default_local_token_file() -> PathBuf {
    vibesquad_home_dir().unwrap_or_else(|| PathBuf::from(".vibesquad")).join("local-token")
}

/// The server's per-install token (64 lowercase hex chars), or None before the server first ran. Read per
/// request, so a server that created it after this app started is picked up.
pub fn read_local_token(file: &std::path::Path) -> Option<String> {
    let raw = fs::read_to_string(file).ok()?;
    let t = strip_bom(&raw).trim();
    (t.len() == 64 && t.bytes().all(|b| matches!(b, b'0'..=b'9' | b'a'..=b'f'))).then(|| t.to_string())
}

pub fn random_hex_key() -> String {
    let mut bytes = [0u8; 32];
    rustls::crypto::ring::default_provider()
        .secure_random
        .fill(&mut bytes)
        .expect("system RNG unavailable");
    bytes.iter().map(|b| format!("{:02x}", b)).collect()
}

fn ct_eq(a: &[u8], b: &[u8]) -> bool {
    a.len() == b.len() && a.iter().zip(b).fold(0u8, |acc, (x, y)| acc | (x ^ y)) == 0
}

fn cookie_value<'a>(cookie_header: &'a str, name: &str) -> Option<&'a str> {
    cookie_header.split(';').map(str::trim).find_map(|kv| kv.strip_prefix(name)?.strip_prefix('='))
}

/// The browser's Cookie header minus the cookies that belong to this machine only (never sent upstream).
fn strip_local_cookies(cookie_header: &str) -> String {
    cookie_header
        .split(';')
        .map(str::trim)
        .filter(|kv| !kv.is_empty() && !kv.starts_with("vs_desktop=") && !kv.starts_with("vs_local="))
        .collect::<Vec<_>>()
        .join("; ")
}

/// Root CAs to trust besides the public roots: the embedded one (if the build had it),
/// any remote CAs pinned during pairing in `config_dir()/trusted-cas/`, and the locally
/// generated `~/.vibesquad/tls/ca.crt`.
fn trusted_cas_dir() -> PathBuf {
    config_dir().join("trusted-cas")
}

fn load_ca_pems() -> Vec<Vec<u8>> {
    let mut pems: Vec<Vec<u8>> = Vec::new();
    if !PINNED_CA_PEM.is_empty() {
        pems.push(PINNED_CA_PEM.to_vec());
    }
    let cas_dir = trusted_cas_dir();
    if let Ok(entries) = fs::read_dir(&cas_dir) {
        for entry in entries.flatten() {
            let p = entry.path();
            if p.extension().and_then(|e| e.to_str()) == Some("crt") {
                if let Ok(bytes) = fs::read(&p) {
                    if !bytes.is_empty() && !pems.contains(&bytes) {
                        pems.push(bytes);
                    }
                }
            }
        }
    }
    if let Some(home) = vibesquad_home_dir() {
        if let Ok(bytes) = fs::read(home.join("tls").join("ca.crt")) {
            if !bytes.is_empty() && !pems.contains(&bytes) {
                pems.push(bytes);
            }
        }
    }
    pems
}

/// Shortest fingerprint prefix accepted: 8 bytes, the short form the PC's Pair dialog shows. Matches Android
/// (src-tauri/android/VsTrust.kt `pin`) and the web client (src/remoteSession.ts `normalizeFp`).
const MIN_CA_FP_HEX: usize = 16;

#[derive(Debug, PartialEq, Eq)]
enum CaPinError {
    /// No fingerprint came with the pairing.
    Missing,
    /// The fingerprint the user supplied is not 16-64 hex digits.
    InvalidFingerprint,
    /// The body is not exactly one well-formed PEM certificate.
    Malformed,
    /// The certificate's SHA-256 does not match the paired fingerprint.
    Mismatch,
}

/// `AB:CD:…` / `abcd…` / `ab cd-…` -> lowercase hex; None unless 16-64 hex digits.
fn normalize_ca_fp(input: &str) -> Option<String> {
    let t: String = input
        .trim()
        .chars()
        .filter(|c| !matches!(*c, ':' | '-') && !c.is_whitespace())
        .map(|c| c.to_ascii_lowercase())
        .collect();
    if (MIN_CA_FP_HEX..=64).contains(&t.len()) && t.bytes().all(|b| b.is_ascii_hexdigit()) {
        Some(t)
    } else {
        None
    }
}

fn sha256_hex(bytes: &[u8]) -> String {
    ring::digest::digest(&ring::digest::SHA256, bytes)
        .as_ref()
        .iter()
        .map(|b| format!("{:02x}", b))
        .collect()
}

/// Exactly one PEM `CERTIFICATE` block whose DER parses as an X.509 trust anchor, returned as DER. Any parse error,
/// zero certs, or a second cert is malformed: a bundle could smuggle an extra CA in behind a matching first one, and
/// bytes that aren't a certificate would break build_http_and_ws_clients on the next reload.
fn parse_single_cert_der(pem: &[u8]) -> Result<Vec<u8>, CaPinError> {
    use rustls::pki_types::{pem::PemObject, CertificateDer};
    let mut out: Option<Vec<u8>> = None;
    for cert in CertificateDer::pem_slice_iter(pem) {
        let der = cert.map_err(|_| CaPinError::Malformed)?;
        if out.is_some() {
            return Err(CaPinError::Malformed);
        }
        out = Some(der.to_vec());
    }
    let der = out.ok_or(CaPinError::Malformed)?;
    rustls::RootCertStore::empty()
        .add(CertificateDer::from(der.clone()))
        .map_err(|_| CaPinError::Malformed)?;
    Ok(der)
}

/// The CA check desktop pairing shares with Android: the fetched body must be one PEM certificate whose SHA-256 (over
/// the DER) starts with the paired fingerprint (16-64 hex), compared in constant time. Returns the DER on success.
/// `None` (no fingerprint) is refused: remote pairing fails closed without one (idea-525, lead decision (a)).
fn verify_ca_pem(pem: &[u8], expected_fp: Option<&str>) -> Result<Vec<u8>, CaPinError> {
    let want = match expected_fp {
        None => return Err(CaPinError::Missing),
        Some(fp) => normalize_ca_fp(fp).ok_or(CaPinError::InvalidFingerprint)?,
    };
    let der = parse_single_cert_der(pem)?;
    let got = sha256_hex(&der);
    if !ct_eq(&got.as_bytes()[..want.len()], want.as_bytes()) {
        return Err(CaPinError::Mismatch);
    }
    Ok(der)
}

/// Canonical PEM for one DER cert, so only the verified certificate is ever written to `trusted-cas/`.
fn der_to_pem(der: &[u8]) -> String {
    use base64::Engine as _;
    let b64 = base64::engine::general_purpose::STANDARD.encode(der);
    let mut pem = String::from("-----BEGIN CERTIFICATE-----\n");
    for chunk in b64.as_bytes().chunks(64) {
        pem.push_str(std::str::from_utf8(chunk).unwrap_or_default());
        pem.push('\n');
    }
    pem.push_str("-----END CERTIFICATE-----\n");
    pem
}

/// A client for the pair request after a fingerprint-verified pin: trusts ONLY that CA (no public roots, no other
/// pinned CA), so the one-time code can't be sent to a MITM holding some other trusted CA.
fn pinned_pair_client(ca_der: &[u8]) -> Result<reqwest::Client, String> {
    let _ = rustls::crypto::ring::default_provider().install_default();
    let mut roots = rustls::RootCertStore::empty();
    roots
        .add(rustls::pki_types::CertificateDer::from(ca_der.to_vec()))
        .map_err(|e| format!("pinned CA rejected: {}", e))?;
    let tls = rustls::ClientConfig::builder()
        .with_root_certificates(roots)
        .with_no_client_auth();
    reqwest::Client::builder()
        .use_preconfigured_tls(tls)
        .redirect(reqwest::redirect::Policy::none())
        .connect_timeout(Duration::from_millis(1500))
        .build()
        .map_err(|e| format!("reqwest build err: {}", e))
}

const PAIR_FP_MISSING_ERR: &str = "Paste the full pairing link, or enter the CA fingerprint. On your server PC open VibeSquad > Pair a device: the fingerprint (SHA-256) is shown under the QR code and is part of the pairing link.";
const PAIR_FP_INVALID_ERR: &str = "The CA fingerprint must be 16-64 hex characters. Copy it from your server PC (VibeSquad > Pair a device), or paste the full pairing link.";

/// Remote pairing requires the PC's CA fingerprint (idea-525, fail closed): empty/missing and malformed are both
/// refused with a user-facing message before any request is made.
fn require_pair_fp(raw: &str) -> Result<String, &'static str> {
    if raw.trim().is_empty() {
        return Err(PAIR_FP_MISSING_ERR);
    }
    normalize_ca_fp(raw).ok_or(PAIR_FP_INVALID_ERR)
}

/// The error a failed remote pairing reports, most specific first: a fingerprint mismatch (possible interception),
/// then a malformed /ca.crt, then the last connection error. Fallback-host connection errors can't hide the first two.
fn pair_failure(mismatch_host: Option<&str>, bad_ca: Option<&str>, last_conn_err: &str) -> (StatusCode, String) {
    if let Some(h) = mismatch_host {
        return (
            StatusCode::FORBIDDEN,
            format!(
                "Security check failed: {} presented a certificate authority whose SHA-256 fingerprint does not match your pairing link. This is not the PC that made the link, or the connection is being intercepted. Nothing was trusted and the pairing code was not sent to it.",
                h
            ),
        );
    }
    if let Some(detail) = bad_ca {
        return (
            StatusCode::BAD_GATEWAY,
            format!(
                "Could not verify the server's certificate authority ({}). Nothing was trusted and the pairing code was not sent. Check the address, or update VibeSquad on your server PC.",
                detail
            ),
        );
    }
    (
        StatusCode::BAD_GATEWAY,
        format!("Could not reach VibeSquad server ({}). Check your server host configuration.", last_conn_err),
    )
}

#[derive(Debug)]
enum CaFetchError {
    Unreachable(String),
    Pin(CaPinError),
    Save,
}

/// Fetches `http://{host}/ca.crt` from the server's HTTP/HTTPS mux during pairing. The channel is unauthenticated, so
/// the body must match the pairing fingerprint (verify_ca_pem) before anything is written. Saves only the verified
/// certificate under `config_dir()/trusted-cas/`, reloads the shared TLS clients, and returns the CA's DER. This is the
/// only writer of `trusted-cas/`, and it requires a fingerprint (no trust on first use).
async fn fetch_and_pin_remote_ca(
    state: &Arc<SharedAppState>,
    host: &str,
    expected_fp: &str,
) -> Result<Vec<u8>, CaFetchError> {
    if is_local_host(host) {
        return Err(CaFetchError::Unreachable("local host".into()));
    }
    // Checked before any network I/O so a missing or bad fingerprint can never reach the write below.
    if expected_fp.trim().is_empty() {
        return Err(CaFetchError::Pin(CaPinError::Missing));
    }
    if normalize_ca_fp(expected_fp).is_none() {
        return Err(CaFetchError::Pin(CaPinError::InvalidFingerprint));
    }
    let url = format!("http://{}/ca.crt", host);
    let resp = match state
        .client()
        .get(&url)
        .timeout(Duration::from_millis(2000))
        .send()
        .await
    {
        Ok(r) if r.status().is_success() => r,
        Ok(r) => return Err(CaFetchError::Unreachable(format!("{}: HTTP {} for /ca.crt", host, r.status()))),
        Err(e) => return Err(CaFetchError::Unreachable(format!("{}: {}", host, e))),
    };
    let bytes = match resp.bytes().await {
        Ok(b) if !b.is_empty() && b.len() <= 64 * 1024 => b.to_vec(),
        _ => return Err(CaFetchError::Pin(CaPinError::Malformed)),
    };
    let der = verify_ca_pem(&bytes, Some(expected_fp)).map_err(CaFetchError::Pin)?;
    let safe_name: String = host
        .chars()
        .map(|c| if c.is_ascii_alphanumeric() || c == '.' || c == '-' { c } else { '_' })
        .collect();
    let dir = trusted_cas_dir();
    if fs::create_dir_all(&dir).is_ok() {
        let file = dir.join(format!("{}.crt", safe_name));
        if fs::write(&file, der_to_pem(&der)).is_ok() {
            state.reload_tls();
            return Ok(der);
        }
    }
    Err(CaFetchError::Save)
}

/// PLAN_INBOX_1212B T2: the pooled client's only deadline is an idle one. A client-wide `.timeout()` is a *total*
/// deadline that also covers the response body, so it cut every proxied SSE stream (terminals, /events, script logs)
/// 120 s after it opened, pings or not. `read_timeout` resets on every read: a stream that pings every 20 s lives as
/// long as it pings, and a call that used to finish inside the old 120 s total can't trip a 120 s idle gap either.
/// Short-lived callers keep their own per-request `.timeout(...)` (health, shell-ready, ca.crt probes).
const POOLED_READ_TIMEOUT: Duration = Duration::from_secs(120);
/// Read timeout for the long-deadline pooled client: in reqwest 0.12, `read_timeout` also covers waiting for
/// response headers, so routes whose deadline exceeds `POOLED_READ_TIMEOUT` (git writes 350 s, council ask 330 s,
/// conference rounds 2430 s) use a second pooled client with `read_timeout >=` the longest route deadline, while
/// still bounded by the outer `tokio::time::timeout` and body idle/total limits.
const POOLED_LONG_READ_TIMEOUT: Duration = CONFERENCE_ROUND_DEADLINE;

fn pooled_client_options(builder: reqwest::ClientBuilder, read_timeout: Duration) -> reqwest::ClientBuilder {
    builder
        .redirect(reqwest::redirect::Policy::none())
        .connect_timeout(Duration::from_millis(1500))
        .read_timeout(read_timeout)
}

/// Builds a pooled `reqwest::Client` with the pinned CA bundle and `read_timeout`. Both the default and
/// long-deadline pooled clients are built through this single function so certificate pinning, proxy,
/// redirect, and pool settings cannot drift apart.
fn build_pooled_client(ca_pems: &[Vec<u8>], read_timeout: Duration) -> Result<reqwest::Client, String> {
    let mut http_builder = reqwest::Client::builder().use_rustls_tls();
    for pem in ca_pems {
        let cert = reqwest::Certificate::from_pem(pem).map_err(|e| format!("CA PEM err: {}", e))?;
        http_builder = http_builder.add_root_certificate(cert);
    }
    pooled_client_options(http_builder, read_timeout)
        .build()
        .map_err(|e| format!("reqwest build err: {}", e))
}

fn build_http_and_ws_clients() -> Result<(reqwest::Client, reqwest::Client, Connector), String> {
    let _ = rustls::crypto::ring::default_provider().install_default();

    let ca_pems = load_ca_pems();
    let http_client = build_pooled_client(&ca_pems, POOLED_READ_TIMEOUT)?;
    let http_client_long = build_pooled_client(&ca_pems, POOLED_LONG_READ_TIMEOUT)?;

    let mut root_store = rustls::RootCertStore::empty();
    root_store.extend(webpki_roots::TLS_SERVER_ROOTS.iter().cloned());
    {
        use rustls::pki_types::{pem::PemObject, CertificateDer};
        for pem in &ca_pems {
            for cert in CertificateDer::pem_slice_iter(pem.as_slice()) {
                let cert_der = cert.map_err(|e| format!("rustls cert parse err: {}", e))?;
                root_store
                    .add(cert_der)
                    .map_err(|e| format!("rustls add root err: {}", e))?;
            }
        }
    }

    let tls_config = rustls::ClientConfig::builder()
        .with_root_certificates(root_store)
        .with_no_client_auth();

    let ws_connector = Connector::Rustls(Arc::new(tls_config));
    Ok((http_client, http_client_long, ws_connector))
}

#[derive(Deserialize, Default)]
#[serde(rename_all = "camelCase")]
struct PairSubmission {
    #[serde(default)]
    server_host: String,
    #[serde(default)]
    code: String,
    /// CA SHA-256 (16-64 hex) from the pairing link's `fp=` or typed from the PC's Pair dialog (idea-525).
    #[serde(default)]
    fp: String,
}

fn extract_cookie_token(headers: &reqwest::header::HeaderMap, cookie_name: &str) -> Option<String> {
    let prefix = format!("{}=", cookie_name);
    for val in headers.get_all(reqwest::header::SET_COOKIE) {
        if let Ok(s) = val.to_str() {
            for part in s.split(';') {
                let trimmed = part.trim();
                if let Some(rest) = trimmed.strip_prefix(&prefix) {
                    if !rest.is_empty() {
                        return Some(rest.to_string());
                    }
                }
            }
        }
    }
    None
}

async fn handle_desktop_status(State(state): State<Arc<SharedAppState>>) -> impl IntoResponse {
    let cfg = state.config.read().unwrap().clone();
    let active = state.active_upstream.read().unwrap().clone();
    let is_local = cfg.server_mode == "local"
        || (cfg.server_mode != "remote" && is_local_host(&cfg.server_host));
    let paired = if cfg.server_mode.trim().is_empty() {
        false
    } else if is_local {
        check_local_server_healthy(&state.client(), &cfg.server_host)
            .await
            .is_ok()
    } else {
        !cfg.device_token.trim().is_empty()
    };
    Json(json!({
        "ok": true,
        "serverMode": cfg.server_mode,
        "serverHost": cfg.server_host,
        "fallbackHost": cfg.fallback_host,
        "lastLanHost": cfg.last_lan_host,
        "lastMeshnetHost": cfg.last_meshnet_host,
        "activeHost": active,
        "paired": paired,
        "setupMode": state.setup_mode.load(Ordering::SeqCst),
        "needsCount": state.needs_count.load(Ordering::SeqCst),
        "startAtLogin": cfg.start_at_login,
        "updateChannel": updater::effective_channel(&cfg.update_channel, cfg.update_channel_explicit, env!("CARGO_PKG_VERSION")),
        "localPort": state.local_port.load(Ordering::SeqCst),
        "configDir": config_dir().to_string_lossy(),
        "configWarning": get_config_warning(),
    }))
}

#[derive(Deserialize, Default)]
#[serde(rename_all = "camelCase")]
struct ChooseModePayload {
    #[serde(default)]
    mode: String,
}

async fn handle_desktop_choose_mode(
    State(state): State<Arc<SharedAppState>>,
    Json(payload): Json<ChooseModePayload>,
) -> Response {
    let mode = payload.mode.trim().to_lowercase();
    if mode == "local" {
        {
            let mut cfg = state.config.write().unwrap();
            cfg.server_mode = "local".to_string();
            cfg.server_host = default_server_host();
            let _ = save_config(&cfg);
        }
        state.setup_mode.store(false, Ordering::SeqCst);
        ensure_local_server_running(&state).await;
        *state.active_upstream.write().unwrap() = Some(default_server_host());
        return Json(json!({
            "ok": true,
            "serverMode": "local",
            "redirect": "/"
        }))
        .into_response();
    }
    if mode == "remote" {
        stop_managed_server(&state);
        {
            let mut cfg = state.config.write().unwrap();
            cfg.server_mode = "remote".to_string();
            if is_local_host(&cfg.server_host) {
                cfg.server_host = if !cfg.last_lan_host.trim().is_empty() {
                    cfg.last_lan_host.trim().to_string()
                } else if !cfg.last_meshnet_host.trim().is_empty() {
                    cfg.last_meshnet_host.trim().to_string()
                } else {
                    String::new()
                };
            }
            let _ = save_config(&cfg);
        }
        *state.active_upstream.write().unwrap() = None;
        state.setup_mode.store(true, Ordering::SeqCst);
        return Json(json!({
            "ok": true,
            "serverMode": "remote",
            "redirect": "/__desktop/setup"
        }))
        .into_response();
    }
    (
        StatusCode::BAD_REQUEST,
        Json(json!({ "ok": false, "error": "mode must be 'local' or 'remote'" })),
    )
        .into_response()
}

#[derive(Deserialize)]
struct StartAtLoginPayload {
    enabled: bool,
}

/// One message for whichever of the registry write / config save failed (None when both worked).
fn start_at_login_error(reg: &Result<(), String>, saved: &Result<(), String>) -> Option<String> {
    let mut parts = Vec::new();
    if let Err(e) = reg {
        parts.push(format!("login entry: {}", e));
    }
    if let Err(e) = saved {
        parts.push(format!("saving settings: {}", e));
    }
    if parts.is_empty() { None } else { Some(parts.join("; ")) }
}

async fn handle_start_at_login_get(State(state): State<Arc<SharedAppState>>) -> Response {
    let enabled = state.config.read().unwrap().start_at_login;
    Json(json!({ "ok": true, "enabled": enabled })).into_response()
}

async fn handle_start_at_login_set(
    State(state): State<Arc<SharedAppState>>,
    Json(payload): Json<StartAtLoginPayload>,
) -> Response {
    let reg = set_start_at_login_registry(payload.enabled);
    let saved = {
        let mut cfg = state.config.write().unwrap();
        cfg.start_at_login = payload.enabled;
        save_config(&cfg)
    };
    if let Some(item) = state.tray_login_item.read().unwrap().as_ref() {
        let _ = item.set_checked(payload.enabled);
    }
    match start_at_login_error(&reg, &saved) {
        Some(error) => (
            StatusCode::INTERNAL_SERVER_ERROR,
            Json(json!({ "ok": false, "enabled": payload.enabled, "error": error })),
        )
            .into_response(),
        None => Json(json!({ "ok": true, "enabled": payload.enabled })).into_response(),
    }
}

async fn handle_desktop_ping(
    State(state): State<Arc<SharedAppState>>,
    req: Request,
) -> impl IntoResponse {
    let want_all = req
        .uri()
        .query()
        .map(|q| q.contains("probe=all"))
        .unwrap_or(false);

    let cfg = state.config.read().unwrap().clone();
    let lan_target = if !cfg.last_lan_host.trim().is_empty() {
        cfg.last_lan_host.trim().to_string()
    } else {
        DEFAULT_LAN_HOST.to_string()
    };
    let mesh_target = if !cfg.last_meshnet_host.trim().is_empty() {
        cfg.last_meshnet_host.trim().to_string()
    } else if !cfg.fallback_host.trim().is_empty() {
        cfg.fallback_host.trim().to_string()
    } else {
        DEFAULT_MESHNET_HOST.to_string()
    };

    let mut lan_ok = false;
    let mut mesh_ok = false;
    let mut local_ok = false;

    if want_all {
        let c1 = state.client();
        let c2 = state.client();
        let c3 = state.client();
        let lan_t = lan_target.clone();
        let mesh_t = mesh_target.clone();
        let (r_lan, r_mesh, r_loc) = tokio::join!(
            async move {
                if lan_t.is_empty() {
                    return false;
                }
                c1.get(format!("http://{}/ca.crt", lan_t))
                    .timeout(Duration::from_millis(1200))
                    .send()
                    .await
                    .map(|r| r.status().is_success())
                    .unwrap_or(false)
            },
            async move {
                if mesh_t.is_empty() {
                    return false;
                }
                if c2
                    .get(format!("http://{}/ca.crt", mesh_t))
                    .timeout(Duration::from_millis(1200))
                    .send()
                    .await
                    .map(|r| r.status().is_success())
                    .unwrap_or(false)
                {
                    true
                } else if !DEFAULT_MESHNET_IP_HOST.is_empty() {
                    c2.get(format!("http://{}/ca.crt", DEFAULT_MESHNET_IP_HOST))
                        .timeout(Duration::from_millis(1200))
                        .send()
                        .await
                        .map(|r| r.status().is_success())
                        .unwrap_or(false)
                } else {
                    false
                }
            },
            async move { check_local_server_healthy(&c3, "127.0.0.1:4180").await.is_ok() }
        );
        lan_ok = r_lan;
        mesh_ok = r_mesh;
        local_ok = r_loc;
    }

    let candidates = state.candidate_hosts();
    for host in candidates {
        if is_local_host(&host) {
            let mut healthy = check_local_server_healthy(&state.client(), &host)
                .await
                .is_ok();
            if !healthy && cfg.server_mode == "local" {
                ensure_local_server_running(&state).await;
                healthy = check_local_server_healthy(&state.client(), &host)
                    .await
                    .is_ok();
            }
            if healthy {
                *state.active_upstream.write().unwrap() = Some(host.clone());
                return Json(json!({
                    "ok": true,
                    "reachable": true,
                    "status": 200,
                    "activeHost": host,
                    "lanHost": lan_target,
                    "meshnetHost": mesh_target,
                    "probes": {
                        "lan": lan_ok,
                        "meshnet": mesh_ok,
                        "local": true,
                    }
                }));
            }
            continue;
        }
        if check_shell_ready(&state.client(), &host, &cfg.device_token).await {
            *state.active_upstream.write().unwrap() = Some(host.clone());
            return Json(json!({
                "ok": true,
                "reachable": true,
                "status": 200,
                "activeHost": host,
                "lanHost": lan_target,
                "meshnetHost": mesh_target,
                "probes": {
                    "lan": lan_ok || host == lan_target,
                    "meshnet": mesh_ok || host == mesh_target || host == DEFAULT_MESHNET_IP_HOST,
                    "local": local_ok,
                }
            }));
        }
    }
    Json(json!({
        "ok": true,
        "reachable": false,
        "restarting": restart_marker_fresh(&state.pid_path),
        "lanHost": lan_target,
        "meshnetHost": mesh_target,
        "probes": {
            "lan": lan_ok,
            "meshnet": mesh_ok,
            "local": local_ok,
        }
    }))
}

async fn handle_desktop_mode(State(state): State<Arc<SharedAppState>>) -> Response {
    *state.active_upstream.write().unwrap() = None;
    state.setup_mode.store(false, Ordering::SeqCst);
    let cfg = state.config.read().unwrap().clone();
    html_no_store_response(StatusCode::OK, ui_pages::render_mode_choice_page(&cfg, None))
}

async fn handle_desktop_setup(
    State(state): State<Arc<SharedAppState>>,
    req: Request,
) -> Response {
    let want_mode_choice = req
        .uri()
        .query()
        .map(|q| q.contains("mode=choice") || q.contains("first-run=1"))
        .unwrap_or(false);
    if want_mode_choice {
        return handle_desktop_mode(State(state)).await;
    }
    *state.active_upstream.write().unwrap() = None;
    state.setup_mode.store(true, Ordering::SeqCst);
    let cfg = state.config.read().unwrap().clone();
    html_no_store_response(StatusCode::OK, ui_pages::render_pair_page(&cfg, None))
}

async fn handle_desktop_unpair(State(state): State<Arc<SharedAppState>>) -> impl IntoResponse {
    {
        let mut cfg = state.config.write().unwrap();
        cfg.device_token.clear();
        let _ = save_config(&cfg);
    }
    *state.active_upstream.write().unwrap() = None;
    state.setup_mode.store(true, Ordering::SeqCst);
    Json(json!({ "ok": true }))
}

async fn handle_desktop_pair(
    State(state): State<Arc<SharedAppState>>,
    headers: HeaderMap,
    body: axum::body::Bytes,
) -> Response {
    let content_type = headers
        .get(axum::http::header::CONTENT_TYPE)
        .and_then(|v| v.to_str().ok())
        .unwrap_or("");

    let clean_body = strip_bom_bytes(&body);
    let submission: PairSubmission = if content_type.contains("application/json") {
        serde_json::from_slice(clean_body).unwrap_or_default()
    } else if let Ok(sub) = serde_json::from_slice::<PairSubmission>(clean_body) {
        sub
    } else {
        let mut sub = PairSubmission::default();
        if let Ok(form_str) = std::str::from_utf8(clean_body) {
            for pair in url::form_urlencoded::parse(form_str.as_bytes()) {
                match pair.0.as_ref() {
                    "serverHost" => sub.server_host = pair.1.into_owned(),
                    "code" => sub.code = pair.1.into_owned(),
                    "fp" => sub.fp = pair.1.into_owned(),
                    _ => {}
                }
            }
        }
        sub
    };

    let mut raw_host = submission.server_host.trim().to_string();
    let mut raw_code = submission.code.trim().to_string();
    let mut raw_fp = submission.fp.trim().to_string();

    // If user pasted a full https://.../pair?code=... URL into either field, extract both!
    for candidate in [&submission.code, &submission.server_host] {
        let trimmed = candidate.trim();
        if (trimmed.starts_with("https://") || trimmed.starts_with("http://"))
            && trimmed.contains("code=")
        {
            if let Ok(parsed) = url::Url::parse(trimmed) {
                if let Some(h) = parsed.host_str() {
                    let port = parsed.port().unwrap_or(4180);
                    raw_host = format!("{}:{}", h, port);
                }
                for (k, v) in parsed.query_pairs() {
                    if k == "code" && !v.is_empty() {
                        raw_code = v.into_owned();
                    } else if k == "fp" && !v.is_empty() && raw_fp.is_empty() {
                        raw_fp = v.into_owned();
                    }
                }
            }
        }
    }

    let server_host = if raw_host.is_empty() {
        state.config.read().unwrap().server_host.clone()
    } else {
        normalize_host(&raw_host)
    };

    if server_host.trim().is_empty() {
        return (
            StatusCode::BAD_REQUEST,
            Json(json!({
                "ok": false,
                "error": "Please enter your server PC's address (shown in its Pair a device dialog)."
            })),
        )
            .into_response();
    }

    // Localhost mode: start or verify health & dist/index.html BEFORE saving or treating as paired!
    if is_local_host(&server_host) {
        {
            let mut cfg = state.config.write().unwrap();
            cfg.server_mode = "local".to_string();
            cfg.server_host = server_host.clone();
            let _ = save_config(&cfg);
        }
        ensure_local_server_running(&state).await;
        if let Err(_reason) = check_local_server_healthy(&state.client(), &server_host).await {
            return (
                StatusCode::BAD_REQUEST,
                Json(json!({
                    "ok": false,
                    "error": "127.0.0.1:4180 does not have a built VibeSquad server (dist/index.html missing). Connect to a remote VibeSquad server instead."
                })),
            )
                .into_response();
        }
        *state.active_upstream.write().unwrap() = Some(server_host.clone());
        state.setup_mode.store(false, Ordering::SeqCst);
        return (
            StatusCode::OK,
            Json(json!({
                "ok": true,
                "redirect": "/",
                "serverHost": server_host,
                "local": true
            })),
        )
            .into_response();
    }

    // Remote server mode: stop any local managed server and clean 6-digit code
    stop_managed_server(&state);
    let clean_code = {
        let compact: String = raw_code
            .chars()
            .filter(|c| !c.is_whitespace() && *c != '-')
            .collect();
        if compact.len() == 6 && compact.chars().all(|c| c.is_ascii_digit()) {
            compact
        } else {
            raw_code.clone()
        }
    };

    if clean_code.is_empty() {
        return (
            StatusCode::BAD_REQUEST,
            Json(json!({
                "ok": false,
                "error": "Please enter the 6-digit pairing code from the server's PAIR DEVICE dialog."
            })),
        )
            .into_response();
    }

    // idea-525 (fail closed): the PC's CA fingerprint authenticates /ca.crt, which is fetched over plain http. Without
    // a valid one nothing is fetched, nothing is written to trusted-cas/, and the code is never sent.
    let expected_fp: String = match require_pair_fp(&raw_fp) {
        Ok(fp) => fp,
        Err(msg) => {
            return (StatusCode::BAD_REQUEST, Json(json!({ "ok": false, "error": msg }))).into_response();
        }
    };

    // Build ordered candidate list: configured server_host, then saved/default Home LAN and Meshnet hosts
    let (fallback_host, last_lan, last_mesh) = {
        let cfg = state.config.read().unwrap();
        (
            cfg.fallback_host.clone(),
            cfg.last_lan_host.clone(),
            cfg.last_meshnet_host.clone(),
        )
    };
    let mut try_hosts = Vec::new();
    let push_unique = |vec: &mut Vec<String>, h: String| {
        let trimmed = h.trim().to_string();
        if !trimmed.is_empty() && !is_local_host(&trimmed) && !vec.contains(&trimmed) {
            vec.push(trimmed);
        }
    };
    push_unique(&mut try_hosts, server_host.clone());
    push_unique(&mut try_hosts, last_lan);
    push_unique(&mut try_hosts, DEFAULT_LAN_HOST.to_string());
    if !fallback_host.trim().is_empty() {
        push_unique(&mut try_hosts, normalize_host(&fallback_host));
    }
    push_unique(&mut try_hosts, last_mesh);
    push_unique(&mut try_hosts, DEFAULT_MESHNET_HOST.to_string());
    push_unique(&mut try_hosts, DEFAULT_MESHNET_IP_HOST.to_string());

    let mut last_conn_err = String::new();
    // First host whose /ca.crt failed the fingerprint check. Later candidates are still tried (the fallback hosts are
    // guesses and may be another PC), but the code is never sent to a host that failed.
    let mut mismatch_host: Option<String> = None;
    // First CA-verification failure that isn't a mismatch (malformed /ca.crt, save failure). Kept apart from
    // last_conn_err so a later fallback host's connection error can't overwrite it (M3).
    let mut bad_ca: Option<String> = None;
    for host in &try_hosts {
        // Fetch, verify and pin the server's Root CA (`http://{host}/ca.crt`) before the HTTPS pair request. The code
        // goes only to a host whose CA verified, over a client that trusts only that CA.
        let pair_client = match fetch_and_pin_remote_ca(&state, host, &expected_fp).await {
            Ok(der) => match pinned_pair_client(&der) {
                Ok(c) => c,
                Err(e) => {
                    bad_ca.get_or_insert_with(|| format!("{}: {}", host, e));
                    continue;
                }
            },
            Err(CaFetchError::Pin(CaPinError::Mismatch)) => {
                mismatch_host.get_or_insert_with(|| host.clone());
                continue;
            }
            Err(CaFetchError::Unreachable(m)) => {
                last_conn_err = m;
                continue;
            }
            Err(CaFetchError::Pin(_)) => {
                bad_ca.get_or_insert_with(|| format!("{} served a /ca.crt that is not a single valid certificate", host));
                continue;
            }
            Err(CaFetchError::Save) => {
                bad_ca.get_or_insert_with(|| format!("{}: could not save the verified CA", host));
                continue;
            }
        };

        let mut pair_url = match url::Url::parse(&format!("https://{}/pair", host)) {
            Ok(u) => u,
            Err(e) => {
                last_conn_err = e.to_string();
                continue;
            }
        };
        pair_url
            .query_pairs_mut()
            .append_pair("code", &clean_code)
            .append_pair("name", "Windows · VibeSquad App");

        match pair_client
            .get(pair_url.as_str())
            .header("User-Agent", concat!("VibeSquad-Desktop/", env!("CARGO_PKG_VERSION"), " (Windows)"))
            .timeout(Duration::from_millis(2500))
            .send()
            .await
        {
            Ok(resp) => {
                let status = resp.status();
                if let Some(token) = extract_cookie_token(resp.headers(), "vs_device") {
                    {
                        let mut cfg = state.config.write().unwrap();
                        cfg.server_mode = "remote".to_string();
                        cfg.server_host = host.clone();
                        if is_lan_host(host) {
                            cfg.last_lan_host = host.clone();
                        } else {
                            cfg.last_meshnet_host = host.clone();
                        }
                        cfg.device_token = token;
                        let _ = save_config(&cfg);
                    }
                    *state.active_upstream.write().unwrap() = Some(host.clone());
                    state.setup_mode.store(false, Ordering::SeqCst);
                    return (
                        StatusCode::OK,
                        Json(json!({
                            "ok": true,
                            "redirect": "/",
                            "serverHost": host,
                            "activeHost": host,
                            "deviceTokenSaved": true
                        })),
                    )
                        .into_response();
                }

                if status == reqwest::StatusCode::UNAUTHORIZED {
                    return (
                        StatusCode::UNAUTHORIZED,
                        Json(json!({
                            "ok": false,
                            "error": "Pairing code is invalid, expired, or already used. Click 'New Code' in Pair Device on your server PC."
                        })),
                    )
                        .into_response();
                }

                last_conn_err = format!("Unexpected response HTTP {} from {}", status, host);
            }
            Err(e) => {
                last_conn_err = format!("{}: {}", host, e);
            }
        }
    }

    let (status, error) = pair_failure(mismatch_host.as_deref(), bad_ca.as_deref(), &last_conn_err);
    (status, Json(json!({ "ok": false, "error": error }))).into_response()
}

#[derive(Deserialize, Default)]
struct HashUpdate {
    #[serde(default)]
    hash: String,
    #[serde(default)]
    route: Option<String>,
}

async fn handle_desktop_hash(
    State(state): State<Arc<SharedAppState>>,
    Json(payload): Json<HashUpdate>,
) -> impl IntoResponse {
    {
        let mut cfg = state.config.write().unwrap();
        // Never persist an #offer= pairing link in last_hash / last_route: restoring it re-mounts the
        // pairing screen on the next reload and loops `Connecting…` forever.
        cfg.last_hash = if payload.hash.contains("offer=") {
            String::new()
        } else {
            payload.hash
        };
        if let Some(route) = payload.route {
            cfg.last_route = route.split("#offer=").next().unwrap_or(&route).to_string();
        }
        let _ = save_config(&cfg);
    }
    Json(json!({ "ok": true }))
}

#[derive(Deserialize, Default)]
struct BadgeUpdate {
    #[serde(default)]
    count: usize,
}

async fn handle_desktop_badge(
    State(state): State<Arc<SharedAppState>>,
    Json(payload): Json<BadgeUpdate>,
) -> impl IntoResponse {
    state.set_needs_count(payload.count);
    Json(json!({ "ok": true, "needsCount": payload.count }))
}

#[derive(Deserialize, Default)]
struct NotifyPayload {
    #[serde(default)]
    title: String,
    #[serde(default)]
    body: String,
}

async fn handle_desktop_notify(
    State(state): State<Arc<SharedAppState>>,
    Json(payload): Json<NotifyPayload>,
) -> impl IntoResponse {
    let title = if payload.title.trim().is_empty() {
        "VibeSquad"
    } else {
        payload.title.trim()
    };
    let res = state.fire_native_notification(title, payload.body.trim());
    Json(json!({ "ok": res.is_ok(), "shown": res.is_ok(), "error": res.err() }))
}

/// Inspects agent JSON frames flowing from upstream to track agents needing attention,
/// update the System Tray badge count, and trigger native Windows notifications.
fn inspect_ws_frame(state: &Arc<SharedAppState>, text: &str) {
    let parsed: Value = match serde_json::from_str(strip_bom(text)) {
        Ok(v) => v,
        Err(_) => return,
    };

    let mut notifications_to_fire: Vec<(String, String)> = Vec::new();
    let mut new_badge_count: Option<usize> = None;

    {
        let mut tracker = match state.tracker.lock() {
            Ok(g) => g,
            Err(_) => return,
        };

        let process_agent = |agent: &Value,
                             is_seed: bool,
                             tracker: &mut AgentAlertTracker,
                             notes: &mut Vec<(String, String)>| {
            let id = match agent.get("id").and_then(|v| v.as_str()) {
                Some(s) if !s.is_empty() => s.to_string(),
                _ => return,
            };
            let archived = agent
                .get("archivedAt")
                .map(|v| !v.is_null() && v.as_str().unwrap_or("") != "")
                .unwrap_or(false);
            let status = agent
                .get("status")
                .and_then(|v| v.as_str())
                .unwrap_or("idle");
            if archived || status == "closed" {
                tracker.needs_by_agent.remove(&id);
                tracker.running_agents.remove(&id);
                tracker.prev_status.remove(&id);
                tracker.last_reply_line.remove(&id);
                return;
            }

            let was_running = tracker.running_agents.contains(&id);
            if status == "running" {
                tracker.running_agents.insert(id.clone());
            } else {
                tracker.running_agents.remove(&id);
            }

            let title = agent
                .get("title")
                .and_then(|v| v.as_str())
                .filter(|s| !s.is_empty())
                .unwrap_or(&id)
                .to_string();

            // Cache the first line of the agent's latest reply for finished toasts
            if let Some(last_msg) = agent
                .get("lastMessage")
                .and_then(|v| v.as_str())
                .or_else(|| agent.get("summary").and_then(|v| v.as_str()))
            {
                let first_line = last_msg.lines().find(|l| !l.trim().is_empty()).unwrap_or("").trim();
                if !first_line.is_empty() {
                    let truncated = if first_line.len() > 120 {
                        format!("{}…", &first_line[..117])
                    } else {
                        first_line.to_string()
                    };
                    tracker.last_reply_line.insert(id.clone(), truncated);
                }
            }

            // Buddy/Lead finished toast: running -> idle, not seed, not worker
            if !is_seed && was_running && status == "idle" {
                let labels = agent.get("labels").and_then(|v| v.as_object());
                let role_raw = labels
                    .and_then(|l| l.get("role"))
                    .and_then(|v| v.as_str())
                    .unwrap_or("");
                let role_lower = role_raw.to_lowercase();
                let title_lower = title.to_lowercase();
                let is_retired = role_lower.starts_with("former-")
                    || role_lower.starts_with("old")
                    || title_lower.starts_with("(old)");

                let role_label = if !is_retired {
                    if role_lower == "brainstorm" || role_lower == "buddy" {
                        Some("Buddy")
                    } else if role_lower == "lead" {
                        Some("Lead")
                    } else {
                        None
                    }
                } else {
                    None
                };

                if let Some(role_label) = role_label {
                    let team_label = labels
                        .and_then(|l| {
                            l.get("lane")
                                .or_else(|| l.get("team"))
                                .and_then(|v| v.as_str())
                        })
                        .filter(|s| !s.is_empty())
                        .map(|s| {
                            let mut c = s.chars();
                            match c.next() {
                                None => String::new(),
                                Some(f) => f.to_uppercase().collect::<String>() + c.as_str(),
                            }
                        })
                        .unwrap_or_else(|| "VibeSquad".to_string());

                    let first_line = tracker
                        .last_reply_line
                        .get(&id)
                        .cloned()
                        .unwrap_or_else(|| "Turn complete".to_string());

                    let updated_at = agent
                        .get("updatedAt")
                        .and_then(|v| v.as_str())
                        .unwrap_or("");
                    let dedupe_key = format!("{}::finished:{}", id, updated_at);
                    if !tracker.finished_dedupe.contains(&dedupe_key) {
                        tracker.finished_dedupe.insert(dedupe_key);
                        notes.push((
                            format!("VibeSquad · {}", team_label),
                            format!("{} finished: {}", role_label, first_line),
                        ));
                    }
                }
            }

            tracker.prev_status.insert(id.clone(), status.to_string());

            let mut reason: Option<String> = None;

            // 1. Check pendingPermissions
            if let Some(perms) = agent.get("pendingPermissions").and_then(|v| v.as_array()) {
                if let Some(first) = perms.first() {
                    let tool = first
                        .get("toolName")
                        .or_else(|| first.get("title"))
                        .and_then(|v| v.as_str())
                        .unwrap_or("Approval requested");
                    let pid = first
                        .get("id")
                        .or_else(|| first.get("requestId"))
                        .and_then(|v| v.as_str())
                        .unwrap_or(tool);
                    reason = Some(format!("perm:{}:{}", pid, tool));
                    let dedupe_key = format!("{}::perm:{}", id, pid);
                    if !tracker.dedupe.contains(&dedupe_key) {
                        tracker.dedupe.insert(dedupe_key);
                        if !is_seed {
                            notes.push((
                                "VibeSquad · Permission Needed".to_string(),
                                format!("{}: {}", title, tool),
                            ));
                        }
                    }
                }
            }

            // 2. Check labels["needs-you"] (legacy alias still read)
            if let Some(labels) = agent.get("labels").and_then(|v| v.as_object()) {
                if let Some(na) = labels.get("needs-you").or_else(|| labels.get(concat!("needs-", "au", "b"))).and_then(|v| v.as_str()) {
                    let trimmed = na.trim();
                    if !trimmed.is_empty() && trimmed != "cleared" {
                        if reason.is_none() {
                            reason = Some(format!("needs-you:{}", trimmed));
                        }
                        let dedupe_key = format!("{}::needs-you:{}", id, trimmed);
                        if !tracker.dedupe.contains(&dedupe_key) {
                            tracker.dedupe.insert(dedupe_key);
                            if !is_seed {
                                notes.push((
                                    "VibeSquad · Needs You".to_string(),
                                    format!("{}: {}", title, trimmed),
                                ));
                            }
                        }
                    }
                }
            }

            // 3. Check requiresAttention / status == waiting
            if reason.is_none() {
                let req_attn = agent
                    .get("requiresAttention")
                    .and_then(|v| v.as_bool())
                    .unwrap_or(false);
                if req_attn || status == "waiting" {
                    reason = Some("attention".to_string());
                }
            }

            if let Some(r) = reason {
                tracker.needs_by_agent.insert(id, r);
            } else {
                tracker.needs_by_agent.remove(&id);
            }
        };

        let mut changed = false;

        // Snapshot response containing entries: [{ agent: {...} }, ...]
        if let Some(entries) = parsed
            .get("entries")
            .or_else(|| parsed.get("payload").and_then(|p| p.get("entries")))
            .or_else(|| parsed.get("result").and_then(|r| r.get("entries")))
            .and_then(|v| v.as_array())
        {
            let is_seed = !tracker.seeded;
            if is_seed {
                tracker.needs_by_agent.clear();
            }
            for entry in entries {
                let ag = entry.get("agent").unwrap_or(entry);
                process_agent(ag, is_seed, &mut tracker, &mut notifications_to_fire);
            }
            tracker.seeded = true;
            changed = true;
        }

        // Single agent update event
        if let Some(ag) = parsed
            .get("agent")
            .or_else(|| parsed.get("payload").and_then(|p| p.get("agent")))
        {
            if ag.is_object() {
                let is_seed = false;
                process_agent(ag, is_seed, &mut tracker, &mut notifications_to_fire);
                changed = true;
            }
        }

        // Explicit permission request event
        if parsed.get("type").and_then(|v| v.as_str()) == Some("agent_permission_request") {
            if let Some(aid) = parsed.get("agentId").and_then(|v| v.as_str()) {
                let tool = parsed
                    .get("request")
                    .and_then(|r| r.get("toolName"))
                    .and_then(|v| v.as_str())
                    .unwrap_or("Approval requested");
                let pid = parsed
                    .get("request")
                    .and_then(|r| r.get("id"))
                    .and_then(|v| v.as_str())
                    .unwrap_or(tool);
                let dedupe_key = format!("{}::perm:{}", aid, pid);
                tracker
                    .needs_by_agent
                    .insert(aid.to_string(), format!("perm:{}", pid));
                if !tracker.dedupe.contains(&dedupe_key) {
                    tracker.dedupe.insert(dedupe_key);
                    notifications_to_fire.push((
                        "VibeSquad · Permission Needed".to_string(),
                        format!("{}: {}", aid, tool),
                    ));
                }
                changed = true;
            }
        }

        if parsed.get("type").and_then(|v| v.as_str()) == Some("agent_deleted") {
            if let Some(aid) = parsed.get("agentId").and_then(|v| v.as_str()) {
                tracker.needs_by_agent.remove(aid);
                changed = true;
            }
        }

        // Cap finished_dedupe to prevent unbounded growth
        if tracker.finished_dedupe.len() > 500 {
            tracker.finished_dedupe.clear();
        }

        if changed {
            new_badge_count = Some(tracker.needs_by_agent.len());
        }
    }

    if let Some(count) = new_badge_count {
        state.set_needs_count(count);
    }
    for (title, body) in &notifications_to_fire {
        let _ = state.fire_native_notification(title, body);
    }
    // Store the last notified agent ID for click-to-focus
    if let Some((_, body)) = notifications_to_fire.last() {
        if body.contains(" finished: ") {
            // Extract agent context from the notification for click-to-focus
            // The actual agent ID comes from the ws frame; re-parse to find it
            let agent_id = parsed
                .get("agent")
                .or_else(|| parsed.get("payload").and_then(|p| p.get("agent")))
                .and_then(|a| a.get("id"))
                .and_then(|v| v.as_str())
                .map(|s| s.to_string());
            if let Some(id) = agent_id {
                *state.last_notified_agent_id.write().unwrap() = Some(id);
            }
        }
    }
}

fn extract_ws_protocols(headers: &HeaderMap) -> Vec<String> {
    headers
        .get_all("sec-websocket-protocol")
        .iter()
        .filter_map(|v| v.to_str().ok())
        .flat_map(|s| s.split(','))
        .map(|s| s.trim().to_string())
        .filter(|s| !s.is_empty())
        .collect()
}

async fn handle_ws_upgrade(
    mut ws: WebSocketUpgrade,
    State(state): State<Arc<SharedAppState>>,
    req: Request,
) -> Response {
    let path_and_query = req
        .uri()
        .path_and_query()
        .map(|pq| pq.as_str().to_string())
        .unwrap_or_else(|| "/ws".to_string());
    let protocols = extract_ws_protocols(req.headers());
    if !protocols.is_empty() {
        ws = ws.protocols(protocols.clone());
    }

    ws.on_upgrade(move |socket| proxy_websocket(socket, state, path_and_query, protocols))
}

async fn proxy_websocket(
    client_ws: WebSocket,
    state: Arc<SharedAppState>,
    path_and_query: String,
    protocols: Vec<String>,
) {
    let cfg = state.config.read().unwrap().clone();
    let candidates = state.candidate_hosts();

    let mut upstream_stream = None;
    for host in candidates {
        let is_local = is_local_host(&host);
        let ws_scheme = if is_local { "ws" } else { "wss" };
        let url_str = format!("{}://{}{}", ws_scheme, host, path_and_query);
        let mut ws_req = match url_str.into_client_request() {
            Ok(r) => r,
            Err(_) => continue,
        };
        if !protocols.is_empty() {
            if let Ok(hv) = HeaderValue::from_str(&protocols.join(", ")) {
                ws_req.headers_mut().insert("Sec-WebSocket-Protocol", hv);
            }
        }
        // The token is only attached by the proven path below; a client-supplied copy never reaches here
        // (handle_ws_upgrade builds ws_req from the path, not the client's headers).
        let local_token = if is_local { state.local_token() } else { None };
        if is_local {
            if let Ok(hv) = HeaderValue::from_str(&format!("http://{}", host)) {
                ws_req.headers_mut().insert("Origin", hv);
            }
        }
        if !cfg.device_token.is_empty() {
            if let Ok(hv) = HeaderValue::from_str(&format!("vs_device={}", cfg.device_token)) {
                ws_req.headers_mut().insert("Cookie", hv);
            }
        }
        let conn_res = if let Some(token) = local_token {
            // X1 prove-local: the listener proves it holds the token on this socket (local_proof.rs), then the
            // upgrade carrying x-vibesquad-token rides the same socket. A failed proof closes the client side
            // and never dials again; the token was not sent.
            match local_proof::dial_proven(&host, &token).await {
                Ok(stream) => {
                    if let Ok(hv) = HeaderValue::from_str(&token) {
                        ws_req.headers_mut().insert(LOCAL_TOKEN_HEADER, hv);
                    }
                    tokio::time::timeout(
                        Duration::from_millis(2000),
                        client_async_tls_with_config(ws_req, stream, None, None),
                    )
                    .await
                }
                Err(local_proof::ProofError::ProofFailed(msg)) => {
                    eprintln!("[vs-desktop] websocket upgrade refused: {}", msg);
                    let _ = client_ws.close().await;
                    return;
                }
                Err(local_proof::ProofError::Unreachable(_)) => continue,
            }
        } else if is_local {
            tokio::time::timeout(
                Duration::from_millis(2000),
                connect_async_tls_with_config(ws_req, None, false, None),
            )
            .await
        } else {
            tokio::time::timeout(
                Duration::from_millis(2000),
                connect_async_tls_with_config(
                    ws_req,
                    None,
                    false,
                    Some(state.ws_connector()),
                ),
            )
            .await
        };

        if let Ok(Ok((stream, _resp))) = conn_res {
            *state.active_upstream.write().unwrap() = Some(host);
            upstream_stream = Some(stream);
            break;
        }
    }

    let upstream_ws = match upstream_stream {
        Some(s) => s,
        None => {
            let _ = client_ws.close().await;
            return;
        }
    };

    let (mut up_sink, mut up_stream) = upstream_ws.split();
    let (mut cl_sink, mut cl_stream) = client_ws.split();

    let (inspect_tx, mut inspect_rx) = tokio::sync::mpsc::unbounded_channel::<String>();
    let state_bg = state.clone();
    let inspect_task = tokio::spawn(async move {
        while let Some(frame) = inspect_rx.recv().await {
            inspect_ws_frame(&state_bg, &frame);
        }
    });
    let up_to_cl = async move {
        while let Some(Ok(msg)) = up_stream.next().await {
            let out = match msg {
                TungMessage::Text(t) => {
                    let s = t.to_string();
                    if s.contains("\"entries\"")
                        || s.contains("\"agent\"")
                        || s.contains("agent_permission_request")
                        || s.contains("agent_deleted")
                    {
                        let _ = inspect_tx.send(s.clone());
                    }
                    AxumWsMessage::Text(s)
                }
                TungMessage::Binary(b) => AxumWsMessage::Binary(b.to_vec()),
                TungMessage::Ping(p) => AxumWsMessage::Ping(p.to_vec()),
                TungMessage::Pong(p) => AxumWsMessage::Pong(p.to_vec()),
                TungMessage::Close(_) => break,
                TungMessage::Frame(_) => continue,
            };
            if cl_sink.send(out).await.is_err() {
                break;
            }
        }
    };

    let cl_to_up = async move {
        while let Some(Ok(msg)) = cl_stream.next().await {
            let out = match msg {
                AxumWsMessage::Text(t) => TungMessage::Text(t.into()),
                AxumWsMessage::Binary(b) => TungMessage::Binary(b.into()),
                AxumWsMessage::Ping(p) => TungMessage::Ping(p.into()),
                AxumWsMessage::Pong(p) => TungMessage::Pong(p.into()),
                AxumWsMessage::Close(_) => break,
            };
            if up_sink.send(out).await.is_err() {
                break;
            }
        }
    };

    tokio::select! {
        _ = up_to_cl => {},
        _ = cl_to_up => {},
    }
    inspect_task.abort();
}

/// Locates `(node_exe, runtime_dir)`: installed runtime first, then the per-user copy, then a dev checkout.
fn find_bundled_runtime() -> Option<(PathBuf, PathBuf)> {
    let node_name = if cfg!(windows) { "node.exe" } else { "node" };
    let mut roots: Vec<PathBuf> = Vec::new();
    let exe_dir = std::env::current_exe()
        .ok()
        .and_then(|p| p.parent().map(|d| d.to_path_buf()));
    if let Some(dir) = &exe_dir {
        roots.push(dir.join("runtime"));
        roots.push(dir.join("resources").join("runtime"));
    }
    if let Ok(local) = std::env::var("LOCALAPPDATA") {
        if !local.trim().is_empty() {
            roots.push(PathBuf::from(&local).join("com.vibesquad.desktop").join("runtime"));
            roots.push(PathBuf::from(&local).join("VibeSquad").join("runtime"));
        }
    }
    for root in roots {
        let node = root.join(node_name);
        if node.is_file() && root.join("server").join("serve.mjs").is_file() {
            return Some((node, root));
        }
    }
    // Dev fallback: target/<profile>/vibesquad.exe -> repo root, node from PATH.
    let repo = exe_dir?.join("..").join("..").join("..");
    if repo.join("server").join("serve.mjs").is_file() && repo.join("dist").join("index.html").is_file() {
        let repo = repo.canonicalize().unwrap_or(repo);
        return Some((PathBuf::from("node"), repo));
    }
    None
}

fn server_pid_path() -> PathBuf {
    config_dir().join("server.pid")
}

/// Image name of a live process, or None when the pid is gone (idea-373). `Some("")` = alive, identity unknown.
fn process_image_name(pid: u32) -> Option<String> {
    let mut cmd;
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        cmd = std::process::Command::new("tasklist");
        cmd.args(["/FI", &format!("PID eq {pid}"), "/FO", "CSV", "/NH"]).creation_flags(0x0800_0000);
    }
    #[cfg(not(windows))]
    {
        cmd = std::process::Command::new("ps");
        cmd.args(["-p", &pid.to_string(), "-o", "comm="]);
    }
    let out = cmd.output().ok()?;
    let text = String::from_utf8_lossy(&out.stdout);
    let line = text.lines().map(str::trim).find(|l| !l.is_empty())?;
    #[cfg(windows)]
    {
        // `"node.exe","1234",...`; "INFO: No tasks..." means the pid is gone.
        return line.strip_prefix('"').and_then(|r| r.split('"').next()).map(str::to_string);
    }
    #[cfg(not(windows))]
    Some(line.rsplit('/').next().unwrap_or(line).to_string())
}

/// The pid in server.pid, trusted only when it is alive and a node process (idea-373). A dead pid, a reused pid that is
/// now another program, or garbage is ignored and the file deleted; a live pid whose identity can't be read is kept.
fn read_live_server_pid(path: &std::path::Path, probe: impl Fn(u32) -> Option<String>) -> Option<u32> {
    let text = fs::read_to_string(path).ok()?;
    if let Ok(pid) = text.trim().parse::<u32>() {
        if pid > 0 {
            if let Some(name) = probe(pid) {
                let n = name.to_ascii_lowercase();
                if n.is_empty() || n == "node" || n == "node.exe" {
                    return Some(pid);
                }
            }
        }
    }
    let _ = fs::remove_file(path);
    None
}

/// Spawns `node server/serve.mjs` without a window. `background` (login entry) additionally asks the server to boot
/// the runner and detaches it from this process (new process group, job breakaway when the job allows it).
fn spawn_server_process(
    node: &std::path::Path,
    runtime_dir: &std::path::Path,
    port: Option<u16>,
    background: bool,
) -> Result<std::process::Child, String> {
    let build = |breakaway: bool| {
        let mut cmd = std::process::Command::new(node);
        cmd.arg("server/serve.mjs")
            .current_dir(runtime_dir)
            .env("VIBESQUAD_RUNTIME_DIR", runtime_dir)
            .env("VIBESQUAD_BUNDLED_NODE", node)
            .stdin(std::process::Stdio::null())
            .stdout(std::process::Stdio::null())
            .stderr(std::process::Stdio::null());
        if background {
            cmd.env("VIBESQUAD_START_RUNNER", "1");
        }
        if let Some(p) = port {
            cmd.env("VIBESQUAD_PORT", p.to_string());
        }
        #[cfg(windows)]
        {
            use std::os::windows::process::CommandExt;
            let mut flags: u32 = 0x0800_0000; // CREATE_NO_WINDOW
            if background {
                flags |= 0x0000_0200; // CREATE_NEW_PROCESS_GROUP
                if breakaway {
                    flags |= 0x0100_0000; // CREATE_BREAKAWAY_FROM_JOB
                }
            }
            cmd.creation_flags(flags);
        }
        #[cfg(not(windows))]
        let _ = breakaway;
        cmd
    };
    match build(true).spawn() {
        Ok(c) => Ok(c),
        // A job without breakaway rights rejects CREATE_BREAKAWAY_FROM_JOB (access denied): retry plainly.
        Err(_) if background => build(false).spawn().map_err(|e| e.to_string()),
        Err(e) => Err(e.to_string()),
    }
}

/// A server we spawned gets this long (measured from spawn) to bind and finish booting before it may be killed.
const SERVER_BOOT_WINDOW: Duration = Duration::from_secs(60);

#[derive(Debug, PartialEq, Eq)]
enum EnsureAction {
    /// Our own child is alive and still inside its boot window: keep waiting, never kill it.
    Wait,
    /// Our own child is alive but never became healthy within the boot window: kill, respawn next time.
    Kill,
    /// Nothing of ours is alive and the port refuses connections: spawn.
    Spawn,
    /// Something is listening on the port (slow, not dead): never spawn, never touch server.pid.
    Skip,
}

fn decide_ensure(child_alive: bool, child_age: Duration, port_accepts: bool) -> EnsureAction {
    if child_alive {
        if child_age >= SERVER_BOOT_WINDOW { EnsureAction::Kill } else { EnsureAction::Wait }
    } else if port_accepts {
        EnsureAction::Skip
    } else {
        EnsureAction::Spawn
    }
}

async fn port_accepts_connections(host: &str) -> bool {
    let norm = normalize_host(host);
    matches!(
        tokio::time::timeout(Duration::from_millis(500), tokio::net::TcpStream::connect(norm.as_str())).await,
        Ok(Ok(_))
    )
}

/// Starts the bundled VibeSquad server when the configured local host is not healthy. Reuses a healthy one.
/// Single-flight: concurrent callers (GET /, ping) queue instead of racing each other's spawn/kill.
async fn ensure_local_server_running(state: &Arc<SharedAppState>) {
    let (mode, host) = {
        let cfg = state.config.read().unwrap();
        (cfg.server_mode.clone(), cfg.server_host.clone())
    };
    if mode != "local" || !is_local_host(&host) {
        return;
    }
    let _flight = state.ensure_lock.lock().await;
    if check_local_server_healthy(&state.client(), &host).await.is_ok() {
        // Healthy, whoever owns the process (e.g. restarted externally): drop a dead child + stale pid
        // so they never block a later respawn, and never start a second server.
        reap_dead_managed_server(state);
        // A leftover server.pid from an earlier launch (dead, or pid reused by another program) must not be trusted (idea-373).
        let _ = read_live_server_pid(&state.pid_path, process_image_name);
        return;
    }
    let child_alive = reap_dead_managed_server(state);
    let child_age = state.managed_spawned_at.lock().unwrap().map(|t| t.elapsed()).unwrap_or_default();
    let port_open = !child_alive && port_accepts_connections(&host).await;
    match decide_ensure(child_alive, child_age, port_open) {
        EnsureAction::Skip => return,
        EnsureAction::Kill => {
            stop_managed_server(state);
            return;
        }
        EnsureAction::Wait => {}
        EnsureAction::Spawn => {
            let _ = fs::remove_file(&state.pid_path);
            let Some((node, runtime_dir)) = find_bundled_runtime() else {
                return;
            };
            match spawn_server_process(&node, &runtime_dir, Some(port_of_host(&host)), false) {
                Ok(child) => {
                    if let Some(dir) = state.pid_path.parent() {
                        let _ = fs::create_dir_all(dir);
                    }
                    let _ = fs::write(&state.pid_path, child.id().to_string());
                    *state.managed_spawned_at.lock().unwrap() = Some(std::time::Instant::now());
                    *state.managed_server.lock().unwrap() = Some(child);
                }
                Err(_) => return,
            }
        }
    }
    for _ in 0..25 {
        if check_local_server_healthy(&state.client(), &host).await.is_ok() {
            return;
        }
        tokio::time::sleep(Duration::from_millis(200)).await;
    }
}

/// A planned restart is signalled by touching `server.restarting` next to server.pid (written by whoever
/// restarts the server); it counts for 2 minutes so a forgotten marker can't mask a real outage.
fn restart_marker_fresh(pid_path: &std::path::Path) -> bool {
    let marker = pid_path.with_file_name("server.restarting");
    fs::metadata(marker)
        .and_then(|m| m.modified())
        .ok()
        .and_then(|t| t.elapsed().ok())
        .map(|age| age < Duration::from_secs(120))
        .unwrap_or(false)
}

/// Forgets a managed child that already exited (and its server.pid). Returns true when a live child remains.
fn reap_dead_managed_server(state: &Arc<SharedAppState>) -> bool {
    let mut guard = state.managed_server.lock().unwrap();
    let alive = match guard.as_mut() {
        Some(child) => matches!(child.try_wait(), Ok(None)),
        None => return false,
    };
    if !alive {
        *guard = None;
        let _ = fs::remove_file(&state.pid_path);
    }
    alive
}

/// Kills the server we spawned (never one we merely reused) so quitting leaves no orphan node.exe.
fn stop_managed_server(state: &Arc<SharedAppState>) {
    let child = state.managed_server.lock().unwrap().take();
    if let Some(mut child) = child {
        let _ = child.kill();
        let _ = child.wait();
        let _ = fs::remove_file(&state.pid_path);
    }
}

/// An SPA route (no file extension, not an API/internal prefix) as opposed to a download or endpoint.
fn is_app_route_path(path: &str) -> bool {
    if path.starts_with("/api/") || path.starts_with("/__vibesquad/") || path.starts_with("/__desktop/") || path == "/ws" {
        return false;
    }
    !path.rsplit('/').next().unwrap_or("").contains('.')
}

/// The upstream really serves the app shell: 200 with the React root, not a 401/500/rebuilding page.
async fn check_shell_ready(client: &reqwest::Client, host: &str, token: &str) -> bool {
    let scheme = if is_local_host(host) { "http" } else { "https" };
    let mut req = client.get(format!("{}://{}/", scheme, host)).timeout(Duration::from_millis(1800));
    if !token.is_empty() {
        req = req.header("Cookie", format!("vs_device={}", token));
    }
    match req.send().await {
        Ok(resp) if resp.status() == reqwest::StatusCode::OK => resp
            .text()
            .await
            .map(|b| b.contains("<div id=\"root\">") && !b.contains("dist/index.html missing"))
            .unwrap_or(false),
        _ => false,
    }
}

/// Short in-relay retry for page navigations while the upstream restarts (the page itself keeps polling for ~30 s).
const RELAY_RETRY_BACKOFF_MS: [u64; 3] = [250, 500, 1000];

/// An upstream response from either client: the pooled reqwest client (remote servers, and a local server when
/// there is no token to protect) or the single proven hyper connection that carried the local token.
enum Upstream {
    Pooled(reqwest::Response),
    Proven(hyper::Response<hyper::body::Incoming>),
}

impl Upstream {
    fn status(&self) -> reqwest::StatusCode {
        match self {
            Upstream::Pooled(r) => r.status(),
            Upstream::Proven(r) => r.status(),
        }
    }
    fn headers(&self) -> &HeaderMap {
        match self {
            Upstream::Pooled(r) => r.headers(),
            Upstream::Proven(r) => r.headers(),
        }
    }
    /// The body as a stream (SSE, downloads): the proven connection stays open until the body is drained;
    /// pooled streams keep their per-read idle limit (`pooled_idle_timeout`, 120 s) even when served on the
    /// long-deadline client.
    fn into_body(self, pooled_idle_timeout: Duration) -> Body {
        match self {
            Upstream::Pooled(r) => idle_bounded_pooled_body(r.bytes_stream(), pooled_idle_timeout),
            Upstream::Proven(r) => Body::new(r.into_body()),
        }
    }
    /// Non-stream response body bounded by `deadline` (and `pooled_idle_timeout` per read on the pooled path)
    /// on both the pooled reqwest and proven hyper paths.
    fn into_bounded_body(self, deadline: tokio::time::Instant, pooled_idle_timeout: Duration) -> Body {
        match self {
            Upstream::Pooled(r) => bounded_pooled_body(r.bytes_stream(), deadline, pooled_idle_timeout),
            Upstream::Proven(r) => bounded_proven_body(r.into_body(), deadline),
        }
    }
    async fn bytes(self) -> Result<axum::body::Bytes, String> {
        match self {
            Upstream::Pooled(r) => r.bytes().await.map_err(|e| e.to_string()),
            Upstream::Proven(r) => http_body_util::BodyExt::collect(r.into_body()).await.map(|c| c.to_bytes()).map_err(|e| e.to_string()),
        }
    }
}

/// Default total deadline for ordinary non-stream proxy requests (idea-3010 / U7).
/// Matches the server's slowest single-command ordinary endpoints (preview-hits REPRO_TIMEOUT_MS,
/// restart-request fire, storybook git fetch — all 120 s) and POOLED_READ_TIMEOUT (120 s).
const DEFAULT_REQUEST_DEADLINE: Duration = Duration::from_secs(120);
/// Git write routes (`POST /__vibesquad/git/*`) can chain multiple commands in `server/git-api.mjs`
/// (`READ_TIMEOUT` = 20 s, `WRITE_TIMEOUT` = 120 s). The longest chain is `discard`:
/// `requireRepo` + `ls-files` + `refExists` + `ls-tree` (4 * 20 s = 80 s) + `restore` + `clean` (2 * 120 s = 240 s) = 320 s
/// (`commit`, `merge-base`, and `pr-create` can each reach 260 s). Add the same 30 s grace as council/conference rounds.
const GIT_WRITE_DEADLINE: Duration = Duration::from_secs(350);
/// Synchronous guest-turn endpoints match server/relay-wiring.mjs relayGuestTimeout:
/// POST /__vibesquad/council/ask (300 s + 30 s grace) and POST /__vibesquad/conference/.../round (8 * 300 s + 30 s).
const COUNCIL_ASK_DEADLINE: Duration = Duration::from_secs(330);
const CONFERENCE_ROUND_DEADLINE: Duration = Duration::from_secs(2430);

#[derive(Debug, Clone, PartialEq, Eq)]
enum UpstreamError {
    /// Failed before the request was sent on a connection (TCP connect refused/timed out, DNS/TLS handshake,
    /// or local-proof dial/write failed before the user request was put on the wire). Safe to retry for any method.
    ConnectFailed(String),
    /// Failed after a connection was established (mid-send/read/reset): the server may already have received
    /// and processed the request. Retry only for safe (read-only) methods.
    Transport(String),
    /// Non-stream request exceeded its proxy deadline. The server may still be processing it: never retried.
    TimedOut(String),
    /// The local listener answered but did not prove it holds the token: fail closed, nothing was sent.
    ProofFailed(String),
}

impl std::fmt::Display for UpstreamError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            UpstreamError::ConnectFailed(m)
            | UpstreamError::Transport(m)
            | UpstreamError::TimedOut(m)
            | UpstreamError::ProofFailed(m) => f.write_str(m),
        }
    }
}

/// Methods that are read-only (RFC 9110 §9.2.1 safe methods) and therefore safe for the proxy to replay
/// automatically after a post-connect transport error. Mutating methods (POST, PUT, PATCH, DELETE) and any
/// custom method are NOT retried once connected: several server routes treat PUT identically to POST, and
/// replaying DELETE/PATCH can mask or duplicate side effects.
fn is_safe_retry_method(method: &Method) -> bool {
    matches!(*method, Method::GET | Method::HEAD | Method::OPTIONS)
}

/// Decides whether the proxy may automatically retry `method` (after `ensure_local_server_running` or on
/// another candidate host) given the upstream error `err`.
fn should_retry_upstream(method: &Method, err: &UpstreamError) -> bool {
    match err {
        UpstreamError::ConnectFailed(_) => true,
        UpstreamError::Transport(_) => is_safe_retry_method(method),
        UpstreamError::TimedOut(_) | UpstreamError::ProofFailed(_) => false,
    }
}

/// Classifies a `reqwest::Error` conservatively: `is_connect()` is checked before `is_timeout()` because
/// `connect_timeout` sets both flags and means the request never left the proxy. Everything else that is not
/// a timeout is treated as post-connect `Transport` so non-safe methods are never replayed blindly.
fn classify_reqwest_error(err: &reqwest::Error) -> UpstreamError {
    if err.is_connect() {
        UpstreamError::ConnectFailed(err.to_string())
    } else if err.is_timeout() {
        UpstreamError::TimedOut(err.to_string())
    } else {
        UpstreamError::Transport(err.to_string())
    }
}

fn is_conference_round_path(path: &str) -> bool {
    let p = path.split('?').next().unwrap_or(path);
    let Some(rest) = p.strip_prefix("/__vibesquad/conference/") else {
        return false;
    };
    let rest = rest.strip_prefix("rooms/").unwrap_or(rest);
    let Some(id) = rest.strip_suffix("/round") else {
        return false;
    };
    !id.is_empty() && id.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'_' || b == b'-')
}

/// True when the request is a live stream (SSE) or a long binary download that must not be cut off by a total
/// per-request deadline.
fn is_stream_or_download_request(method: &Method, path: &str, headers: &HeaderMap) -> bool {
    if let Some(accept) = headers.get(axum::http::header::ACCEPT).and_then(|v| v.to_str().ok()) {
        if accept
            .split(',')
            .any(|t| t.split(';').next().unwrap_or("").trim().eq_ignore_ascii_case("text/event-stream"))
        {
            return true;
        }
    }
    let p_lower = path.split('?').next().unwrap_or(path).to_ascii_lowercase();
    if p_lower.ends_with("/events") || p_lower.ends_with("/stream") {
        return true;
    }
    if matches!(*method, Method::GET | Method::HEAD) {
        if p_lower == "/__vibesquad/desktop/installer"
            || p_lower == "/__vibesquad/android/vibesquad.apk"
            || p_lower == "/vibesquad.apk"
            || p_lower.ends_with(".exe")
            || p_lower.ends_with(".msi")
            || p_lower.ends_with(".apk")
            || p_lower.ends_with(".zip")
            || p_lower.ends_with(".tar.gz")
            || p_lower.ends_with(".tgz")
            || p_lower.ends_with(".dmg")
            || p_lower.ends_with(".deb")
            || p_lower.ends_with(".appimage")
        {
            return true;
        }
    }
    false
}

/// True when the upstream's response headers announce an SSE stream or binary/attachment download whose body
/// must not be cut off by a total deadline.
fn is_streaming_response(headers: &HeaderMap) -> bool {
    if let Some(ct) = headers.get(axum::http::header::CONTENT_TYPE).and_then(|v| v.to_str().ok()) {
        let mime = ct.split(';').next().unwrap_or("").trim().to_ascii_lowercase();
        if mime == "text/event-stream"
            || mime == "application/octet-stream"
            || mime == "application/vnd.microsoft.portable-executable"
            || mime == "application/vnd.android.package-archive"
        {
            return true;
        }
    }
    if let Some(cd) = headers.get(axum::http::header::CONTENT_DISPOSITION).and_then(|v| v.to_str().ok()) {
        if cd.to_ascii_lowercase().contains("attachment") {
            return true;
        }
    }
    false
}

/// Extended-deadline route table: every route whose total deadline exceeds `DEFAULT_REQUEST_DEADLINE` (120 s).
/// `request_deadline` walks this table in order, and `every_route_deadline_fits_its_pooled_client_read_timeout`
/// verifies that every entry (plus the default route) fits within the `read_timeout` of the pooled client it uses.
const EXTENDED_DEADLINE_ROUTES: &[(&str, Method, &str, Duration, fn(&Method, &str) -> bool)] = &[
    (
        "git-write",
        Method::POST,
        "/__vibesquad/git/push",
        GIT_WRITE_DEADLINE,
        |m, p| *m == Method::POST && p.starts_with("/__vibesquad/git/") && p.len() > "/__vibesquad/git/".len(),
    ),
    (
        "council-ask",
        Method::POST,
        "/__vibesquad/council/ask",
        COUNCIL_ASK_DEADLINE,
        |m, p| *m == Method::POST && p == "/__vibesquad/council/ask",
    ),
    (
        "conference-round",
        Method::POST,
        "/__vibesquad/conference/room-1/round",
        CONFERENCE_ROUND_DEADLINE,
        |m, p| *m == Method::POST && is_conference_round_path(p),
    ),
];

/// Returns the `read_timeout` of the pooled client selected for `deadline`.
fn pooled_client_read_timeout(
    deadline: Option<Duration>,
    default_read_timeout: Duration,
    long_read_timeout: Duration,
) -> Duration {
    if deadline.is_some_and(|d| d > default_read_timeout) {
        long_read_timeout
    } else {
        default_read_timeout
    }
}

/// Per-request total deadline for proxied HTTP calls: `None` for SSE streams and long downloads, extended
/// deadlines for chained git writes and synchronous council/conference guest rounds, and
/// `DEFAULT_REQUEST_DEADLINE` (120 s) for all other ordinary requests.
fn request_deadline(method: &Method, path: &str, headers: &HeaderMap) -> Option<Duration> {
    if is_stream_or_download_request(method, path, headers) {
        return None;
    }
    let p = path.split('?').next().unwrap_or(path);
    for (_, _, _, deadline, matches) in EXTENDED_DEADLINE_ROUTES {
        if matches(method, p) {
            return Some(*deadline);
        }
    }
    Some(DEFAULT_REQUEST_DEADLINE)
}

fn bounded_pooled_body<S>(stream: S, deadline: tokio::time::Instant, idle_timeout: Duration) -> Body
where
    S: futures_util::Stream<Item = Result<axum::body::Bytes, reqwest::Error>> + Send + 'static,
{
    use futures_util::StreamExt;
    let pinned = Box::pin(stream);
    let bounded = futures_util::stream::unfold(Some(pinned), move |state| async move {
        let mut s = state?;
        let next_deadline = std::cmp::min(deadline, tokio::time::Instant::now() + idle_timeout);
        match tokio::time::timeout_at(next_deadline, s.next()).await {
            Ok(Some(Ok(data))) => Some((Ok::<axum::body::Bytes, std::io::Error>(data), Some(s))),
            Ok(Some(Err(e))) => Some((Err(std::io::Error::new(std::io::ErrorKind::Other, e.to_string())), None)),
            Ok(None) => None,
            Err(_) => Some((Err(std::io::Error::new(std::io::ErrorKind::TimedOut, "upstream response body timed out")), None)),
        }
    });
    Body::from_stream(bounded)
}

fn idle_bounded_pooled_body<S>(stream: S, idle_timeout: Duration) -> Body
where
    S: futures_util::Stream<Item = Result<axum::body::Bytes, reqwest::Error>> + Send + 'static,
{
    use futures_util::StreamExt;
    let pinned = Box::pin(stream);
    let bounded = futures_util::stream::unfold(Some(pinned), move |state| async move {
        let mut s = state?;
        match tokio::time::timeout(idle_timeout, s.next()).await {
            Ok(Some(Ok(data))) => Some((Ok::<axum::body::Bytes, std::io::Error>(data), Some(s))),
            Ok(Some(Err(e))) => Some((Err(std::io::Error::new(std::io::ErrorKind::Other, e.to_string())), None)),
            Ok(None) => None,
            Err(_) => Some((Err(std::io::Error::new(std::io::ErrorKind::TimedOut, "upstream response body timed out")), None)),
        }
    });
    Body::from_stream(bounded)
}

fn bounded_proven_body(body: hyper::body::Incoming, deadline: tokio::time::Instant) -> Body {
    use http_body_util::BodyExt;
    let stream = futures_util::stream::unfold(Some(body), move |state| async move {
        let mut b = state?;
        match tokio::time::timeout_at(deadline, b.frame()).await {
            Ok(Some(Ok(frame))) => match frame.into_data() {
                Ok(data) => Some((Ok::<axum::body::Bytes, std::io::Error>(data), Some(b))),
                Err(_) => Some((Ok(axum::body::Bytes::new()), Some(b))),
            },
            Ok(Some(Err(e))) => Some((Err(std::io::Error::new(std::io::ErrorKind::Other, e.to_string())), None)),
            Ok(None) => None,
            Err(_) => Some((Err(std::io::Error::new(std::io::ErrorKind::TimedOut, "upstream response body timed out")), None)),
        }
    });
    Body::from_stream(stream)
}

fn format_deadline(d: Duration) -> String {
    if d.as_secs() > 0 {
        format!("{}s", d.as_secs())
    } else {
        format!("{}ms", d.as_millis())
    }
}

/// Owner-visible response when a non-stream proxy request hits its deadline: HTML navigations render a
/// static Request Timed Out page (never auto-reloading the slow page); API/fetch calls return 504 Gateway
/// Timeout with JSON. Reports the real elapsed time, and for non-safe methods (e.g. POST) warns that the
/// server may still finish the request so the owner checks before sending it again.
fn timeout_response(
    cfg: &DesktopConfig,
    host: &str,
    method: &Method,
    is_html_nav: bool,
    elapsed: Duration,
) -> Response {
    let mut detail = format!(
        "Request timed out after {} waiting for VibeSquad server ({}).",
        format_deadline(elapsed),
        host
    );
    if !is_safe_retry_method(method) {
        detail.push_str(" The server may still finish this request; check before sending it again.");
    }
    if is_html_nav {
        return html_no_store_response(
            StatusCode::OK,
            ui_pages::render_timeout_page(cfg, &detail),
        );
    }
    (
        StatusCode::GATEWAY_TIMEOUT,
        [(
            axum::http::header::CACHE_CONTROL,
            "no-store, no-cache, must-revalidate",
        )],
        Json(json!({
            "error": "VibeSquad server timed out",
            "detail": detail
        })),
    )
        .into_response()
}

/// Classifies a `hyper::client::conn::TrySendError` on the proven local socket: only when hyper itself
/// recovers the unsent request (`err.message().is_some()`, meaning it was canceled before serialization onto
/// the wire) may the caller treat it as `ConnectFailed` and retry a non-safe method. Every other send error
/// is post-write `Transport` and never retried for POST/PUT/PATCH/DELETE.
fn classify_hyper_try_send_error<T>(
    host: &str,
    err: hyper::client::conn::TrySendError<T>,
) -> UpstreamError {
    if err.message().is_some() {
        UpstreamError::ConnectFailed(format!("{}: {}", host, err.into_error()))
    } else {
        UpstreamError::Transport(format!("{}: {}", host, err.into_error()))
    }
}

#[cfg(test)]
fn take_test_drop_hyper_conn(state: &SharedAppState) -> bool {
    state.test_drop_hyper_conn_once.swap(false, Ordering::SeqCst)
}

#[cfg(not(test))]
fn take_test_drop_hyper_conn(_state: &SharedAppState) -> bool {
    false
}

/// X1 prove-local: one hand-dialed loopback socket carries the HMAC proof (local_proof::dial_proven) and then the
/// token-bearing request over a hyper http1 connection, so the proof means "this socket". hyper never follows a
/// redirect, so a 3xx cannot forward the header. Failures before the request is written (dial/proof write,
/// handshake, request build, or hyper's `TrySendError` with recovered unsent request) return `ConnectFailed`
/// (safe to retry for any method); any other send failure returns `Transport` (retry only for safe methods) or
/// `TimedOut` (never retried).
#[allow(clippy::too_many_arguments)]
async fn send_proven_local(
    host: &str,
    token: &str,
    method: &reqwest::Method,
    path_and_query: &str,
    forwarded: &[(HeaderName, HeaderValue)],
    origin: &str,
    cookie: Option<&str>,
    body: axum::body::Bytes,
    deadline: Option<Duration>,
    drop_conn_before_send: bool,
) -> Result<Upstream, UpstreamError> {
    let stream = match local_proof::dial_proven(host, token).await {
        Ok(s) => s,
        Err(local_proof::ProofError::ProofFailed(m)) => return Err(UpstreamError::ProofFailed(m)),
        Err(local_proof::ProofError::Unreachable(m)) => return Err(UpstreamError::ConnectFailed(m)),
    };
    let io = hyper_util::rt::TokioIo::new(stream);
    let (mut sender, conn) = hyper::client::conn::http1::handshake(io)
        .await
        .map_err(|e| UpstreamError::ConnectFailed(format!("{}: {}", host, e)))?;
    if drop_conn_before_send {
        drop(conn);
    } else {
        tokio::spawn(async move {
            let _ = conn.await;
        });
    }
    let mut builder = hyper::Request::builder()
        .method(method.clone())
        .uri(path_and_query)
        .header("host", host)
        .header("origin", origin)
        .header(LOCAL_TOKEN_HEADER, token);
    for (k, v) in forwarded {
        builder = builder.header(k.clone(), v.clone());
    }
    if let Some(c) = cookie {
        builder = builder.header("cookie", c);
    }
    let req = builder
        .body(http_body_util::Full::new(body))
        .map_err(|e| UpstreamError::ConnectFailed(format!("{}: {}", host, e)))?;
    if let Some(d) = deadline {
        match tokio::time::timeout(d, sender.try_send_request(req)).await {
            Ok(Ok(resp)) => Ok(Upstream::Proven(resp)),
            Ok(Err(e)) => Err(classify_hyper_try_send_error(host, e)),
            Err(_) => Err(UpstreamError::TimedOut(format!(
                "{}: request timed out after {}",
                host,
                format_deadline(d)
            ))),
        }
    } else {
        sender
            .try_send_request(req)
            .await
            .map(Upstream::Proven)
            .map_err(|e| classify_hyper_try_send_error(host, e))
    }
}

/// The plain, uncached error the window sees when the local port is held by something that is not this install's
/// VibeSquad server. Never an HTML page: nothing on it should look like the app.
fn proof_failed_response(msg: &str) -> Response {
    (
        StatusCode::BAD_GATEWAY,
        [
            (axum::http::header::CACHE_CONTROL, "no-store, no-cache, must-revalidate"),
            (axum::http::header::CONTENT_TYPE, "text/plain; charset=utf-8"),
        ],
        format!("VibeSquad desktop: {}", msg),
    )
        .into_response()
}

async fn proxy_http_handler(
    State(state): State<Arc<SharedAppState>>,
    req: Request,
) -> Response {
    proxy_http_handler_with_deadline(state, req, None).await
}

async fn proxy_http_handler_with_deadline(
    state: Arc<SharedAppState>,
    req: Request,
    deadline_override: Option<Duration>,
) -> Response {
    let method: Method = req.method().clone();
    let uri = req.uri().clone();
    let path = uri.path().to_string();
    let path_and_query = uri
        .path_and_query()
        .map(|pq| pq.as_str().to_string())
        .unwrap_or_else(|| "/".to_string());

    let cfg = state.config.read().unwrap().clone();
    let is_local = cfg.server_mode == "local"
        || (cfg.server_mode != "remote" && is_local_host(&cfg.server_host));
    // Any GET document navigation (root, ?team=… deep links, SPA paths) gets the root treatment:
    // broken-root guard, desktop bridge injection, and the Reconnecting page. API fetches don't match.
    let is_doc_nav = req.headers().get("sec-fetch-dest").and_then(|v| v.to_str().ok()) == Some("document")
        || req.headers().get(axum::http::header::ACCEPT).and_then(|v| v.to_str().ok()).map(|a| a.starts_with("text/html")).unwrap_or(false);
    let is_root_nav = method == Method::GET && (path == "/" || path == "/index.html");
    // Other document navigations to app routes (?team=… links, SPA paths) get the bridge and the Reconnecting
    // page, but never the root guard: files, /api/*, /__vibesquad/* and 404s pass through untouched.
    let is_app_route_nav = method == Method::GET && !is_root_nav && is_doc_nav && is_app_route_path(&path);
    let query_setup = uri.query().map(|q| q.contains("setup=1")).unwrap_or(false);
    let query_first_run = uri
        .query()
        .map(|q| q.contains("first-run=1") || q.contains("mode=choice"))
        .unwrap_or(false);

    // First launch (or explicit ?first-run=1 / ?mode=choice): show the mode choice screen before spawning anything!
    if is_root_nav
        && (query_first_run
            || (cfg.server_mode.trim().is_empty()
                && !query_setup
                && !state.setup_mode.load(Ordering::SeqCst)))
    {
        state.setup_mode.store(false, Ordering::SeqCst);
        return html_no_store_response(StatusCode::OK, ui_pages::render_mode_choice_page(&cfg, None));
    }

    // If setup mode is requested or remote server has no deviceToken yet, show Connect & Pair screen on GET /
    if is_root_nav && (query_setup || state.setup_mode.load(Ordering::SeqCst) || (!is_local && cfg.device_token.trim().is_empty())) {
        return html_no_store_response(StatusCode::OK, ui_pages::render_pair_page(&cfg, None));
    }

    // If configured for localhost, verify localhost is actually healthy before proxying root navigation
    if is_root_nav && is_local {
        ensure_local_server_running(&state).await;
        if check_local_server_healthy(&state.client(), &cfg.server_host)
            .await
            .is_err()
        {
            // Down or slow: the reconnecting card polls and reloads when it is back (the pair page has no poller).
            return html_no_store_response(
                StatusCode::OK,
                ui_pages::render_reconnecting_page(&cfg, "Local VibeSquad server is not responding yet."),
            );
        }
    }

    let req_headers = req.headers().clone();
    let deadline = match deadline_override {
        Some(d) => request_deadline(&method, &path, &req_headers).map(|_| d),
        None => request_deadline(&method, &path, &req_headers),
    };
    let body_bytes = match axum::body::to_bytes(req.into_body(), 50 * 1024 * 1024).await {
        Ok(b) => b,
        Err(e) => {
            return (
                StatusCode::BAD_REQUEST,
                Json(json!({ "error": e.to_string() })),
            )
                .into_response();
        }
    };

    // Browser navigations (root or deep link) ride out a restarting upstream; API calls fail fast.
    let is_html_nav = is_root_nav || is_app_route_nav;
    let mut last_err = String::new();
    let mut attempt = 0usize;

    loop {
    let candidates = state.candidate_hosts();
    for host in candidates {
        let host_is_local = is_local_host(&host);
        let scheme = if host_is_local { "http" } else { "https" };
        let target_url = format!("{}://{}{}", scheme, host, path_and_query);

        let req_method = match reqwest::Method::from_bytes(method.as_str().as_bytes()) {
            Ok(m) => m,
            Err(_) => reqwest::Method::GET,
        };

        // Headers forwarded upstream: never the client's Host/Origin/Referer/Cookie (rebuilt below), the
        // hop-by-hop Connection/Content-Length/Transfer-Encoding, or a client-supplied copy of the local token.
        let forwarded: Vec<(HeaderName, HeaderValue)> = req_headers
            .iter()
            .filter(|(k, _)| {
                let n = k.as_str(); // HeaderName is already lowercase
                !(n == "host"
                    || n == "connection"
                    || n == "content-length"
                    || n == "transfer-encoding"
                    || n == "origin"
                    || n == "referer"
                    || n == "cookie"
                    || n == LOCAL_TOKEN_HEADER)
            })
            .filter(|(_, v)| v.to_str().is_ok())
            .map(|(k, v)| (k.clone(), v.clone()))
            .collect();

        let try_frame_asset = uri.authority().is_none() && is_try_frame_asset(&method, &path_and_query);

        // Cookie upstream: the client's cookies minus vs_desktop/vs_local (loopback-only, never forwarded),
        // plus the paired vs_device for a remote server. Never sent on try-frame asset requests (unreviewed build code).
        let merged_cookie = if try_frame_asset {
            None
        } else {
            let existing_cookie = strip_local_cookies(
                req_headers
                    .get(axum::http::header::COOKIE)
                    .and_then(|v| v.to_str().ok())
                    .unwrap_or(""),
            );
            let merged = if cfg.device_token.is_empty() || existing_cookie.contains("vs_device=") {
                existing_cookie
            } else if existing_cookie.is_empty() {
                format!("vs_device={}", cfg.device_token)
            } else {
                format!("{}; vs_device={}", existing_cookie, cfg.device_token)
            };
            (!merged.is_empty()).then_some(merged)
        };

        // X1 origin-check I2: the server's same-origin proof for cookie-authenticated writes (auth.mjs
        // cookieWriteRefusal) wants Origin == its own scheme://Host, so the proxy states it for local (http)
        // and remote (https) upstreams alike instead of leaning on the webview's Sec-Fetch-Site for its page.
        // For try-frame assets, never forge the server's origin: forward Origin: null only if the sandboxed frame sent it.
        let upstream_origin = format!("{}://{}", scheme, host);
        let client_null_origin = try_frame_asset
            && req_headers
                .get(axum::http::header::ORIGIN)
                .and_then(|v| v.to_str().ok())
                .map(|o| o.eq_ignore_ascii_case("null"))
                .unwrap_or(false);

        let send_upstream = || async {
            if host_is_local && !try_frame_asset {
                if let Some(token) = state.local_token() {
                    // X1 prove-local: the listener proves it holds the token on this very socket before the
                    // header goes out, and the request rides that socket (local_proof.rs). A pooled reqwest
                    // connection cannot give that binding, so the token path never uses the pool.
                    return send_proven_local(
                        &host,
                        &token,
                        &req_method,
                        &path_and_query,
                        &forwarded,
                        &upstream_origin,
                        merged_cookie.as_deref(),
                        body_bytes.clone(),
                        deadline,
                        take_test_drop_hyper_conn(&state),
                    )
                    .await;
                }
            }
            let mut builder = state.client_for_deadline(deadline).request(req_method.clone(), &target_url);
            for (k, v) in forwarded.iter() {
                builder = builder.header(k.clone(), v.clone());
            }
            if host_is_local {
                builder = builder.header("Host", &host);
            }
            if try_frame_asset {
                if client_null_origin {
                    builder = builder.header("Origin", "null");
                }
            } else {
                builder = builder.header("Origin", &upstream_origin);
            }
            if let Some(c) = merged_cookie.as_deref() {
                builder = builder.header("Cookie", c);
            }
            if !body_bytes.is_empty() {
                builder = builder.body(body_bytes.clone());
            }
            // Bound only waiting for the response headers here (not `.timeout(d)` on the builder, which also
            // caps the response body and would cut `application/octet-stream` / attachment downloads). Non-stream
            // response bodies are bounded separately via `into_bounded_body` once headers are inspected.
            if let Some(d) = deadline {
                match tokio::time::timeout(d, builder.send()).await {
                    Ok(Ok(resp)) => Ok(Upstream::Pooled(resp)),
                    Ok(Err(e)) => Err(classify_reqwest_error(&e)),
                    Err(_) => Err(UpstreamError::TimedOut(format!(
                        "{}: request timed out after {}",
                        host,
                        format_deadline(d)
                    ))),
                }
            } else {
                builder
                    .send()
                    .await
                    .map(Upstream::Pooled)
                    .map_err(|e| classify_reqwest_error(&e))
            }
        };

        let mut attempt_started = tokio::time::Instant::now();
        let mut send_res = send_upstream().await;
        if let Err(ref err) = send_res {
            if host_is_local && is_local && should_retry_upstream(&method, err) {
                ensure_local_server_running(&state).await;
                attempt_started = tokio::time::Instant::now();
                send_res = send_upstream().await;
            }
        }
        // Fail closed: something answered on the local port but could not prove it holds the token. A plain
        // error, no retry, no other candidate; the token was not sent.
        if let Err(UpstreamError::ProofFailed(msg)) = send_res {
            return proof_failed_response(&msg);
        }
        // Non-stream deadline hit: never retry and never fall through to another candidate.
        if let Err(UpstreamError::TimedOut(_)) = send_res {
            return timeout_response(
                &cfg,
                &host,
                &method,
                is_html_nav,
                attempt_started.elapsed(),
            );
        }

        match send_res {
            Ok(up_resp) => {
                *state.active_upstream.write().unwrap() = Some(host.clone());
                let up_status = up_resp.status();

                // If upstream rejects our token on root navigation (401 or redirect to /pair), show Connect & Pair screen
                if is_root_nav
                    && (up_status == reqwest::StatusCode::UNAUTHORIZED
                        || up_status == reqwest::StatusCode::FOUND)
                {
                    if !host_is_local {
                        let mut wcfg = state.config.write().unwrap();
                        wcfg.device_token.clear();
                        let _ = save_config(&wcfg);
                        return html_no_store_response(
                            StatusCode::OK,
                            ui_pages::render_pair_page(
                                &wcfg,
                                Some("Device is unpaired or session was revoked. Enter a 6-digit pairing code to reconnect."),
                            ),
                        );
                    }
                }

                let up_headers = up_resp.headers().clone();
                let is_html = up_headers
                    .get(reqwest::header::CONTENT_TYPE)
                    .and_then(|v| v.to_str().ok())
                    .map(|ct| ct.contains("text/html"))
                    .unwrap_or(false);

                let is_attachment = up_headers
                    .get(reqwest::header::CONTENT_DISPOSITION)
                    .and_then(|v| v.to_str().ok())
                    .map(|v| v.to_ascii_lowercase().contains("attachment"))
                    .unwrap_or(false);
                let needs_html_buffer = is_root_nav
                    || (is_app_route_nav && is_html && !is_attachment && up_status == reqwest::StatusCode::OK);

                if !needs_html_buffer {
                    let status_code =
                        StatusCode::from_u16(up_status.as_u16()).unwrap_or(StatusCode::OK);
                    let mut res_builder = Response::builder().status(status_code);
                    for (k, v) in up_headers.iter() {
                        let name_lower = k.as_str().to_lowercase();
                        // Body is streamed untouched, so content-length / content-encoding stay valid.
                        if name_lower == "transfer-encoding"
                            || name_lower == "connection"
                            || ((status_code.is_client_error() || status_code.is_server_error())
                                && name_lower == "cache-control")
                        {
                            continue;
                        }
                        if let (Ok(hn), Ok(hv)) = (
                            HeaderName::from_bytes(k.as_str().as_bytes()),
                            HeaderValue::from_bytes(v.as_bytes()),
                        ) {
                            res_builder = res_builder.header(hn, hv);
                        }
                    }
                    if status_code.is_client_error() || status_code.is_server_error() {
                        res_builder = res_builder.header(
                            axum::http::header::CACHE_CONTROL,
                            "no-store, no-cache, must-revalidate",
                        );
                    }
                    let resp_body = match deadline {
                        Some(d) if !is_streaming_response(&up_headers) => {
                            let rem = d.saturating_sub(attempt_started.elapsed());
                            up_resp.into_bounded_body(tokio::time::Instant::now() + rem, state.pooled_read_timeout)
                        }
                        _ => up_resp.into_body(state.pooled_read_timeout),
                    };
                    return res_builder
                        .body(resp_body)
                        .unwrap_or_else(|_| StatusCode::INTERNAL_SERVER_ERROR.into_response());
                }

                let resp_bytes = match deadline {
                    Some(d) => {
                        let rem = d.saturating_sub(attempt_started.elapsed());
                        match tokio::time::timeout(rem, up_resp.bytes()).await {
                            Ok(Ok(b)) => b,
                            Ok(Err(e)) => {
                                return (
                                    StatusCode::BAD_GATEWAY,
                                    Json(json!({ "error": e })),
                                )
                                    .into_response();
                            }
                            Err(_) => return timeout_response(&cfg, &host, &method, is_html_nav, attempt_started.elapsed()),
                        }
                    }
                    None => match up_resp.bytes().await {
                        Ok(b) => b,
                        Err(e) => {
                            return (
                                StatusCode::BAD_GATEWAY,
                                Json(json!({ "error": e })),
                            )
                                .into_response();
                        }
                    },
                };

                // Guard root navigation: NEVER render a raw 500/404/error text or missing dist/index.html as a dead end!
                if is_root_nav {
                    let body_str = String::from_utf8_lossy(&resp_bytes);
                    let broken_root = up_status != reqwest::StatusCode::OK
                        || body_str.contains("dist/index.html missing")
                        || !body_str.contains("<div id=\"root\">");
                    if broken_root {
                        let err_msg = format!(
                            "Upstream {} returned HTTP {} (dist/index.html missing or server rebuilding). Select a remote server below.",
                            host,
                            up_status.as_u16()
                        );
                        if host_is_local {
                            return html_no_store_response(
                                StatusCode::OK,
                                ui_pages::render_reconnecting_page(&cfg, &err_msg),
                            );
                        } else {
                            return html_no_store_response(
                                StatusCode::OK,
                                ui_pages::render_unreachable_page(&cfg, &err_msg),
                            );
                        }
                    }
                }

                let final_bytes = if (is_root_nav || is_app_route_nav) && is_html && !is_attachment && up_status == reqwest::StatusCode::OK {
                    let html_str = String::from_utf8_lossy(&resp_bytes);
                    let bridge = ui_pages::desktop_bridge_script(&cfg.last_hash, &cfg.last_route);
                    let injected = if html_str.contains("</body>") {
                        html_str.replacen("</body>", &format!("{}\n</body>", bridge), 1)
                    } else {
                        format!("{}\n{}", html_str, bridge)
                    };
                    axum::body::Bytes::from(injected.into_bytes())
                } else {
                    resp_bytes
                };

                let status_code =
                    StatusCode::from_u16(up_status.as_u16()).unwrap_or(StatusCode::OK);
                let mut res_builder = Response::builder().status(status_code);
                for (k, v) in up_headers.iter() {
                    let name_lower = k.as_str().to_lowercase();
                    if name_lower == "transfer-encoding"
                        || name_lower == "content-length"
                        || name_lower == "content-encoding"
                        || ((is_root_nav || status_code.is_client_error() || status_code.is_server_error())
                            && name_lower == "cache-control")
                    {
                        continue;
                    }
                    if let (Ok(hn), Ok(hv)) = (
                        HeaderName::from_bytes(k.as_str().as_bytes()),
                        HeaderValue::from_bytes(v.as_bytes()),
                    ) {
                        res_builder = res_builder.header(hn, hv);
                    }
                }

                if is_root_nav || status_code.is_client_error() || status_code.is_server_error() {
                    res_builder = res_builder.header(
                        axum::http::header::CACHE_CONTROL,
                        "no-store, no-cache, must-revalidate",
                    );
                }

                return res_builder
                    .body(Body::from(final_bytes))
                    .unwrap_or_else(|_| StatusCode::INTERNAL_SERVER_ERROR.into_response());
            }
            Err(e) => {
                let can_retry = should_retry_upstream(&method, &e);
                last_err = format!("{}: {}", host, e);
                if !can_retry {
                    break;
                }
            }
        }
    }
    if is_html_nav && attempt < RELAY_RETRY_BACKOFF_MS.len() {
        tokio::time::sleep(std::time::Duration::from_millis(RELAY_RETRY_BACKOFF_MS[attempt])).await;
        attempt += 1;
        continue;
    }
    break;
    }

    // Upstream unreachable! Never let WebView2 show its own error page: serve the Reconnecting card
    // (it polls /__desktop/ping, reloads the same URL when the server is back, and turns into the
    // Retry / Switch server card after ~30 s).
    if is_html_nav {
        return html_no_store_response(
            StatusCode::OK,
            ui_pages::render_reconnecting_page(&cfg, &last_err),
        );
    }

    (
        StatusCode::BAD_GATEWAY,
        [
            (
                axum::http::header::CACHE_CONTROL,
                "no-store, no-cache, must-revalidate",
            ),
        ],
        Json(json!({
            "error": "VibeSquad server unreachable",
            "detail": last_err
        })),
    )
        .into_response()
}

fn focus_main_window(app: &AppHandle) {
    if let Some(w) = app.get_webview_window("main") {
        let _ = w.show();
        let _ = w.unminimize();
        let _ = w.set_focus();
    }
}

fn focus_main_window_with_agent(app: &AppHandle, agent_id: &str) {
    if let Some(w) = app.get_webview_window("main") {
        let _ = w.show();
        let _ = w.unminimize();
        let _ = w.set_focus();
        let js = format!(
            "window.postMessage({{ type: 'vs:select-agent', agentId: '{}' }}, '*');",
            agent_id.replace('\'', "\\'")
        );
        let _ = w.eval(&js);
    }
}

async fn bind_loopback_listener() -> (TcpListener, u16) {
    let preferred_port = std::env::var("VIBESQUAD_DESKTOP_PORT")
        .ok()
        .and_then(|s| s.parse::<u16>().ok())
        .unwrap_or(4189);

    let preferred_addr = SocketAddr::from(([127, 0, 0, 1], preferred_port));
    if let Ok(listener) = TcpListener::bind(preferred_addr).await {
        let port = listener.local_addr().map(|a| a.port()).unwrap_or(preferred_port);
        return (listener, port);
    }

    let fallback_addr = SocketAddr::from(([127, 0, 0, 1], 0));
    let listener = TcpListener::bind(fallback_addr)
        .await
        .expect("failed to bind loopback port");
    let port = listener.local_addr().unwrap().port();
    (listener, port)
}

/// The origins the desktop webview loads from (tauri.conf.json window url is http://127.0.0.1:<port>/;
/// the tauri:// and tauri.localhost forms cover the bundled-asset schemes on macOS/Linux and Windows).
fn allowed_local_origins(port: usize) -> [String; 5] {
    [
        format!("http://127.0.0.1:{}", port),
        format!("http://localhost:{}", port),
        "tauri://localhost".to_string(),
        "http://tauri.localhost".to_string(),
        "https://tauri.localhost".to_string(),
    ]
}

/// Origin/Host policy for every request on the loopback proxy, not just /__desktop and /ws: the proxy
/// attaches the paired device token to /api/* and /__vibesquad/*, so a cross-site request must never
/// reach it. Allowed: a loopback Host plus either an allowlisted Origin, or no Origin with
/// Sec-Fetch-Site absent / none / same-origin, or no Origin with an allowlisted Referer.
fn check_local_request(headers: &HeaderMap, port: usize) -> Result<(), &'static str> {
    // A repeated Host/Origin/Sec-Fetch-Site/Referer is never sent by a browser: refuse it rather than pick one.
    for name in ["host", "origin", "sec-fetch-site", "referer"] {
        if headers.get_all(name).iter().nth(1).is_some() {
            return Err("duplicate header");
        }
    }
    // Non-ASCII values read as "" so they never match anything below.
    let header = |name: &str| headers.get(name).map(|v| v.to_str().unwrap_or(""));
    let host_ok = header("host")
        .map(|h| h.eq_ignore_ascii_case(&format!("127.0.0.1:{}", port)) || h.eq_ignore_ascii_case(&format!("localhost:{}", port)))
        .unwrap_or(false);
    if !host_ok {
        return Err("forbidden host");
    }
    let allowed = allowed_local_origins(port);
    if let Some(origin) = header("origin") {
        // An allowlisted Origin is our own page (tauri:// to 127.0.0.1 reads as cross-site, so this
        // wins over Sec-Fetch-Site). Anything else, including "null", is refused.
        return if allowed.iter().any(|a| a.eq_ignore_ascii_case(origin)) { Ok(()) } else { Err("forbidden origin") };
    }
    match header("sec-fetch-site") {
        None | Some("none") | Some("same-origin") => Ok(()),
        Some(_) => {
            let referer_ok = header("referer")
                .and_then(|r| url::Url::parse(r).ok())
                .map(|u| u.origin().ascii_serialization())
                .map(|o| allowed.iter().any(|a| *a == o))
                .unwrap_or(false);
            if referer_ok { Ok(()) } else { Err("forbidden cross-site request") }
        }
    }
}

fn decode_hex_nibble(b: u8) -> Option<u8> {
    match b {
        b'0'..=b'9' => Some(b - b'0'),
        b'a'..=b'f' => Some(b - b'a' + 10),
        b'A'..=b'F' => Some(b - b'A' + 10),
        _ => None,
    }
}

fn has_unsafe_sub_path(s: &str) -> bool {
    s.bytes().any(|b| b <= 0x1f || b == 0x7f || b == b'\\')
        || s.contains("//")
        || s.split('/').any(|seg| seg == "." || seg == "..")
}

fn has_unsafe_percent_escape(s: &str, include_dot_and_ctrl: bool) -> bool {
    let bytes = s.as_bytes();
    let mut i = 0;
    while i + 2 < bytes.len() {
        if bytes[i] == b'%' {
            if let (Some(hi), Some(lo)) = (decode_hex_nibble(bytes[i + 1]), decode_hex_nibble(bytes[i + 2])) {
                let val = (hi << 4) | lo;
                let is_slash_or_bs = val == 0x2f || val == 0x5c;
                let is_dot_or_ctrl = val == 0x2e || val <= 0x1f || val == 0x7f;
                if is_slash_or_bs || (include_dot_and_ctrl && is_dot_or_ctrl) {
                    return true;
                }
            }
        }
        i += 1;
    }
    false
}

/// Strict percent-decoder matching JS `decodeURIComponent` (rejects truncated/non-hex `%` escapes and invalid UTF-8).
fn decode_uri_component(s: &str) -> Option<String> {
    let bytes = s.as_bytes();
    let mut out = Vec::with_capacity(bytes.len());
    let mut i = 0;
    while i < bytes.len() {
        if bytes[i] == b'%' {
            if i + 2 >= bytes.len() {
                return None;
            }
            let hi = decode_hex_nibble(bytes[i + 1])?;
            let lo = decode_hex_nibble(bytes[i + 2])?;
            out.push((hi << 4) | lo);
            i += 3;
        } else {
            out.push(bytes[i]);
            i += 1;
        }
    }
    String::from_utf8(out).ok()
}

/// True for read-only (GET/HEAD) asset requests inside a sandboxed try-frame (`/__vibesquad/try-frame/<token>/…`).
/// Mirrors `server/try-frame.mjs` `isTryFrameAssetRequest`: requires a literal prefix/token and trailing `/`,
/// strips the query string after the first `?`, rejects control chars/spaces/`#`, and validates single + nested percent-decodes.
/// Token-minting (`POST /__vibesquad/try-frame`) is NOT matched and stays behind full desktop cookie + origin checks.
fn is_try_frame_asset(method: &Method, raw: &str) -> bool {
    if method != Method::GET && method != Method::HEAD {
        return false;
    }
    if raw.bytes().any(|b| b <= 0x20 || b == 0x7f || b == b'#') {
        return false;
    }
    let raw_path = match raw.find('?') {
        Some(idx) => &raw[..idx],
        None => raw,
    };
    let Some(rest) = raw_path.strip_prefix("/__vibesquad/try-frame/") else {
        return false;
    };
    let Some(slash_idx) = rest.find('/') else {
        return false;
    };
    let token = &rest[..slash_idx];
    let sub_path = &rest[slash_idx..];
    if !(24..=64).contains(&token.len())
        || !token.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'-' || b == b'_')
    {
        return false;
    }
    if has_unsafe_sub_path(sub_path) || has_unsafe_percent_escape(sub_path, false) {
        return false;
    }

    let Some(decoded) = decode_uri_component(sub_path) else {
        return false;
    };
    if has_unsafe_sub_path(&decoded) || decoded.split('/').count() != sub_path.split('/').count() {
        return false;
    }

    let mut cur = decoded;
    for _ in 0..8 {
        if !cur.contains('%') {
            break;
        }
        if has_unsafe_percent_escape(&cur, true) {
            return false;
        }
        let Some(next) = decode_uri_component(&cur) else {
            return false;
        };
        if next == cur {
            return true;
        }
        if has_unsafe_sub_path(&next) || next.split('/').count() != cur.split('/').count() {
            return false;
        }
        cur = next;
    }
    !cur.contains('%') || !has_unsafe_percent_escape(&cur, true)
}

/// Host/Origin check for sandboxed try-frame assets: requires loopback Host and rejects foreign origins,
/// while allowing Origin: null and Sec-Fetch-Site: cross-site sent by the sandboxed iframe (which carries no cookies).
fn check_local_try_frame_request(headers: &HeaderMap, port: usize) -> Result<(), &'static str> {
    for name in ["host", "origin", "sec-fetch-site", "referer"] {
        if headers.get_all(name).iter().nth(1).is_some() {
            return Err("duplicate header");
        }
    }
    let header = |name: &str| headers.get(name).map(|v| v.to_str().unwrap_or(""));
    let host_ok = header("host")
        .map(|h| h.eq_ignore_ascii_case(&format!("127.0.0.1:{}", port)) || h.eq_ignore_ascii_case(&format!("localhost:{}", port)))
        .unwrap_or(false);
    if !host_ok {
        return Err("forbidden host");
    }
    if let Some(origin) = header("origin") {
        let allowed = allowed_local_origins(port);
        if !origin.eq_ignore_ascii_case("null") && !allowed.iter().any(|a| a.eq_ignore_ascii_case(origin)) {
            return Err("forbidden origin");
        }
    }
    Ok(())
}

/// Rejects DNS-rebinding (foreign Host) and cross-site browser calls (foreign Origin, cross-site
/// Sec-Fetch-Site) before any handler runs, so a random web page cannot hit /__desktop/*, /ws, or the
/// token-bearing /api/* and /__vibesquad/* passthrough.
/// Then, outside headless mode, requires the per-launch vs_desktop cookie: a local process (or another Windows
/// user) that sends no Origin passes the checks above, and must not get the token/cookie this proxy attaches.
async fn guard_local_request(
    State(state): State<Arc<SharedAppState>>,
    req: Request,
    next: Next,
) -> Response {
    let port = state.local_port.load(Ordering::SeqCst);
    let try_frame_ok = {
        let uri = req.uri();
        uri.authority().is_none()
            && is_try_frame_asset(req.method(), uri.path_and_query().map(|pq| pq.as_str()).unwrap_or(""))
    };
    if try_frame_ok {
        if let Err(reason) = check_local_try_frame_request(req.headers(), port) {
            return (StatusCode::FORBIDDEN, reason).into_response();
        }
        return next.run(req).await;
    }
    if let Err(reason) = check_local_request(req.headers(), port) {
        return (StatusCode::FORBIDDEN, reason).into_response();
    }
    if req.uri().path() == "/__desktop/boot" {
        return handle_desktop_boot(&state, req.uri().query().unwrap_or(""));
    }
    if state.require_desktop_key.load(Ordering::SeqCst) {
        let cookie = req.headers().get(axum::http::header::COOKIE).and_then(|v| v.to_str().ok()).unwrap_or("");
        let ok = cookie_value(cookie, DESKTOP_COOKIE).map(|v| ct_eq(v.as_bytes(), state.desktop_key.as_bytes())).unwrap_or(false);
        if !ok {
            return (StatusCode::FORBIDDEN, "VibeSquad desktop: open this from the VibeSquad app window").into_response();
        }
    }
    next.run(req).await
}

/// GET /__desktop/boot?k=<per-launch key>&next=<path>: the app navigates its own window here at startup;
/// sets the vs_desktop cookie and redirects to `next` (same-origin paths only).
fn handle_desktop_boot(state: &SharedAppState, query: &str) -> Response {
    let mut key = String::new();
    let mut next_path = String::from("/");
    for (k, v) in url::form_urlencoded::parse(query.as_bytes()) {
        match k.as_ref() {
            "k" => key = v.into_owned(),
            "next" if v.starts_with('/') && !v.starts_with("//") && !v.contains('\\') => next_path = v.into_owned(),
            _ => {}
        }
    }
    if !ct_eq(key.as_bytes(), state.desktop_key.as_bytes()) {
        return (StatusCode::FORBIDDEN, "invalid desktop key").into_response();
    }
    let mut resp = StatusCode::FOUND.into_response();
    let h = resp.headers_mut();
    if let Ok(v) = HeaderValue::from_str(&next_path) {
        h.insert(axum::http::header::LOCATION, v);
    }
    if let Ok(v) = HeaderValue::from_str(&format!("{}={}; HttpOnly; SameSite=Strict; Path=/", DESKTOP_COOKIE, state.desktop_key)) {
        h.insert(axum::http::header::SET_COOKIE, v);
    }
    h.insert(axum::http::header::CACHE_CONTROL, HeaderValue::from_static("no-store"));
    h.insert("referrer-policy", HeaderValue::from_static("no-referrer"));
    resp
}

fn build_router(state: Arc<SharedAppState>) -> Router {
    Router::new()
        .route("/__desktop/status", get(handle_desktop_status))
        .route("/__desktop/choose-mode", post(handle_desktop_choose_mode))
        .route("/__desktop/mode", get(handle_desktop_mode))
        .route("/__desktop/ping", get(handle_desktop_ping))
        .route("/__desktop/setup", get(handle_desktop_setup))
        .route("/__desktop/unpair", post(handle_desktop_unpair))
        .route("/__desktop/pair", post(handle_desktop_pair))
        .route("/__desktop/hash", post(handle_desktop_hash))
        .route("/__desktop/start-at-login", get(handle_start_at_login_get).post(handle_start_at_login_set))
        .route("/__desktop/badge", post(handle_desktop_badge))
        .route("/__desktop/notify", post(handle_desktop_notify))
        .route("/__desktop/updater/status", get(updater::handle_updater_status))
        .route("/__desktop/updater/channel", post(updater::handle_updater_channel))
        .route("/__desktop/updater/check", post(updater::handle_updater_check))
        .route("/__desktop/updater/install", post(updater::handle_updater_install))
        .route("/__desktop/updater/busy", post(updater::handle_updater_busy))
        .route("/ws", get(handle_ws_upgrade))
        .fallback(proxy_http_handler)
        .layer(axum::middleware::from_fn_with_state(state.clone(), guard_local_request))
        .with_state(state)
}

fn main() {
    let initial_cfg = load_config();
    if is_background_arg(&std::env::args().collect::<Vec<_>>()) {
        std::process::exit(run_background(&initial_cfg));
    }
    // Keep the Run value in step with the config both ways: an explicit off removes a stale entry.
    let _ = set_start_at_login_registry(initial_cfg.start_at_login);

    let (http_client, http_client_long, ws_tls_connector) =
        build_http_and_ws_clients().expect("Failed to initialize TLS clients with pinned CA");

    let shared_state = Arc::new(SharedAppState {
        config: RwLock::new(initial_cfg),
        active_upstream: RwLock::new(None),
        setup_mode: AtomicBool::new(false),
        quitting: AtomicBool::new(false),
        needs_count: AtomicUsize::new(0),
        local_port: AtomicUsize::new(4189),
        http_client: RwLock::new(http_client),
        http_client_long: RwLock::new(http_client_long),
        pooled_read_timeout: POOLED_READ_TIMEOUT,
        ws_tls_connector: RwLock::new(ws_tls_connector),
        app_handle: RwLock::new(None),
        tray_needs_item: RwLock::new(None),
        tray_login_item: RwLock::new(None),
        tracker: Mutex::new(AgentAlertTracker::default()),
        updater: Mutex::new(updater::UpdaterState::default()),
        managed_server: Mutex::new(None),
        managed_spawned_at: Mutex::new(None),
        ensure_lock: tokio::sync::Mutex::new(()),
        pid_path: server_pid_path(),
        last_notified_agent_id: RwLock::new(None),
        desktop_key: random_hex_key(),
        require_desktop_key: AtomicBool::new(true),
        local_token_file: default_local_token_file(),
        #[cfg(test)]
        test_drop_hyper_conn_once: AtomicBool::new(false),
    });

    // Start background Tokio runtime and bind loopback server BEFORE Tauri opens the window
    let rt = tokio::runtime::Builder::new_multi_thread()
        .enable_all()
        .build()
        .expect("Failed to build Tokio runtime");

    let state_for_server = shared_state.clone();
    let local_port = rt.block_on(async move {
        let (listener, port) = bind_loopback_listener().await;
        state_for_server.local_port.store(port as usize, Ordering::SeqCst);
        updater::spawn_updater_loop(state_for_server.clone());
        let router = build_router(state_for_server);
        tokio::spawn(async move {
            let _ = axum::serve(listener, router).await;
        });
        port
    });

    // Headless proxy mode for automated CLI verification if requested
    let args: Vec<String> = std::env::args().collect();
    let headless = args.iter().any(|a| a == "--headless-proxy")
        || std::env::var("VIBESQUAD_HEADLESS_PROXY").as_deref() == Ok("1");
    // Own the server process: start the bundled one (or reuse a healthy :4180). In GUI mode we do
    // NOT spawn it eagerly before the window opens — the proxy handler or clicking "Run agents on
    // this PC" starts it on demand, and only when server_mode == "local".
    // Headless test mode still starts it when a runtime is actually bundled next to the exe.
    if headless && find_bundled_runtime().is_some() {
        let st = shared_state.clone();
        rt.block_on(async move { ensure_local_server_running(&st).await });
    }
    if headless {
        shared_state.require_desktop_key.store(false, Ordering::SeqCst);
        println!("VIBESQUAD_PROXY_LISTENING=http://127.0.0.1:{}", local_port);
        rt.block_on(async {
            loop {
                tokio::time::sleep(Duration::from_secs(3600)).await;
            }
        });
        return;
    }

    let state_for_setup = shared_state.clone();
    let state_for_window = shared_state.clone();
    let state_for_exit = shared_state.clone();

    tauri::Builder::default()
        .plugin(tauri_plugin_single_instance::init(|app, _args, _cwd| {
            focus_main_window(app);
        }))
        .plugin(tauri_plugin_notification::init())
        .plugin(tauri_plugin_updater::Builder::new().build())
        .setup(move |app| {
            let handle = app.handle().clone();
            *state_for_setup.app_handle.write().unwrap() = Some(handle.clone());

            // Always boot through /__desktop/boot (sets the vs_desktop cookie), then the saved route.
            if let Some(main_win) = app.get_webview_window("main") {
                let (last_hash, last_route) = {
                    let c = state_for_setup.config.read().unwrap();
                    (c.last_hash.clone(), c.last_route.clone())
                };
                let restore = ui_pages::restore_path(&last_route, &last_hash);
                let next: String = url::form_urlencoded::byte_serialize(restore.as_bytes()).collect();
                if let Ok(target_url) = url::Url::parse(&format!(
                    "http://127.0.0.1:{}/__desktop/boot?k={}&next={}",
                    local_port, state_for_setup.desktop_key, next
                )) {
                    let _ = main_win.navigate(target_url);
                }
            }

            // Build System Tray Menu — keep "Change Server / Re-pair..." right below "Open VibeSquad"
            let open_item = MenuItem::with_id(app, "open", "Open VibeSquad", true, None::<&str>)?;
            let switch_server_item = MenuItem::with_id(
                app,
                "switch_server",
                "Change Server / Re-pair...",
                true,
                None::<&str>,
            )?;
            let first_time_setup_item = MenuItem::with_id(
                app,
                "first_time_setup",
                "First-Time Setup (Local / Remote)...",
                true,
                None::<&str>,
            )?;
            let check_updates_item = MenuItem::with_id(
                app,
                "check_updates",
                "Check for Updates...",
                true,
                None::<&str>,
            )?;
            let needs_item = MenuItem::with_id(app, "needs", "Needs You: 0", true, None::<&str>)?;
            let start_login_checked = state_for_setup.config.read().unwrap().start_at_login;
            let start_login_item = CheckMenuItem::with_id(
                app,
                "start_at_login",
                "Start at Login",
                true,
                start_login_checked,
                None::<&str>,
            )?;
            let sep1 = PredefinedMenuItem::separator(app)?;
            let sep2 = PredefinedMenuItem::separator(app)?;
            let quit_item = MenuItem::with_id(app, "quit", "Quit VibeSquad", true, None::<&str>)?;

            *state_for_setup.tray_needs_item.write().unwrap() = Some(needs_item.clone());
            *state_for_setup.tray_login_item.write().unwrap() = Some(start_login_item.clone());

            let menu = Menu::with_items(
                app,
                &[
                    &open_item,
                    &switch_server_item,
                    &first_time_setup_item,
                    &check_updates_item,
                    &needs_item,
                    &sep1,
                    &start_login_item,
                    &sep2,
                    &quit_item,
                ],
            )?;

            let tray_icon = render_tray_icon(0).unwrap_or_else(|_| {
                app.default_window_icon()
                    .cloned()
                    .expect("default window icon")
            });

            let state_for_menu = state_for_setup.clone();
            let state_for_tray_click = state_for_setup.clone();
            let start_login_item_clone = start_login_item.clone();

            let _tray = TrayIconBuilder::with_id("main-tray")
                .icon(tray_icon)
                .tooltip("VibeSquad — Connected")
                .menu(&menu)
                .show_menu_on_left_click(false)
                .on_menu_event(move |app, event| match event.id.as_ref() {
                    "open" | "needs" => {
                        focus_main_window(app);
                    }
                    "start_at_login" => {
                        let enabled = start_login_item_clone.is_checked().unwrap_or(false);
                        let _ = set_start_at_login_registry(enabled);
                        let mut cfg = state_for_menu.config.write().unwrap();
                        cfg.start_at_login = enabled;
                        let _ = save_config(&cfg);
                    }
                    "switch_server" => {
                        *state_for_menu.active_upstream.write().unwrap() = None;
                        state_for_menu.setup_mode.store(true, Ordering::SeqCst);
                        let port = state_for_menu.local_port.load(Ordering::SeqCst);
                        if let Some(w) = app.get_webview_window("main") {
                            if let Ok(u) =
                                url::Url::parse(&format!("http://127.0.0.1:{}/__desktop/setup", port))
                            {
                                let _ = w.navigate(u);
                            }
                        }
                        focus_main_window(app);
                    }
                    "first_time_setup" => {
                        *state_for_menu.active_upstream.write().unwrap() = None;
                        state_for_menu.setup_mode.store(false, Ordering::SeqCst);
                        let port = state_for_menu.local_port.load(Ordering::SeqCst);
                        if let Some(w) = app.get_webview_window("main") {
                            if let Ok(u) =
                                url::Url::parse(&format!("http://127.0.0.1:{}/__desktop/mode", port))
                            {
                                let _ = w.navigate(u);
                            }
                        }
                        focus_main_window(app);
                    }
                    "check_updates" => {
                        let st = state_for_menu.clone();
                        tauri::async_runtime::spawn(async move {
                            let _ = updater::check_for_updates(&st).await;
                        });
                        focus_main_window(app);
                    }
                    "quit" => {
                        state_for_menu.quitting.store(true, Ordering::SeqCst);
                        stop_managed_server(&state_for_menu);
                        app.exit(0);
                    }
                    _ => {}
                })
                .on_tray_icon_event(move |tray, event| {
                    if let TrayIconEvent::Click {
                        button: MouseButton::Left,
                        button_state: MouseButtonState::Up,
                        ..
                    } = event
                    {
                        let agent_id = state_for_tray_click.last_notified_agent_id.write().unwrap().take();
                        if let Some(id) = agent_id {
                            focus_main_window_with_agent(tray.app_handle(), &id);
                        } else {
                            focus_main_window(tray.app_handle());
                        }
                    }
                })
                .build(app)?;

            Ok(())
        })
        .on_window_event(move |window, event| {
            if let WindowEvent::CloseRequested { api, .. } = event {
                let exit_on_close =
                    std::env::var("VIBESQUAD_EXIT_ON_CLOSE").as_deref() == Ok("1");
                if exit_on_close {
                    stop_managed_server(&state_for_window);
                } else if !state_for_window.quitting.load(Ordering::SeqCst) {
                    api.prevent_close();
                    let _ = window.hide();
                }
            }
        })
        .build(tauri::generate_context!())
        .expect("error while building VibeSquad desktop application")
        .run(move |_app_handle, event| {
            if let tauri::RunEvent::Exit = event {
                stop_managed_server(&state_for_exit);
            }
        });
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn start_at_login_defaults_on_unless_explicitly_false() {
        assert!(DesktopConfig::default().start_at_login);
        let missing: DesktopConfig = serde_json::from_str(r#"{"serverMode":"local"}"#).unwrap();
        assert!(missing.start_at_login, "an existing config with no value becomes on");
        let off: DesktopConfig = serde_json::from_str(r#"{"startAtLogin":false}"#).unwrap();
        assert!(!off.start_at_login, "an explicit false stays off");
        let on: DesktopConfig = serde_json::from_str(r#"{"startAtLogin":true}"#).unwrap();
        assert!(on.start_at_login);
    }

    #[test]
    fn background_does_nothing_when_start_at_login_is_off() {
        let mut cfg = DesktopConfig::default();
        cfg.start_at_login = false;
        cfg.server_mode = "local".to_string();
        assert_eq!(run_background(&cfg), 0, "off-switch wins before any server lookup or spawn");
    }

    #[test]
    fn start_at_login_errors_are_surfaced() {
        assert_eq!(start_at_login_error(&Ok(()), &Ok(())), None);
        let e = start_at_login_error(&Err("denied".into()), &Ok(())).unwrap();
        assert!(e.contains("login entry") && e.contains("denied"));
        let e = start_at_login_error(&Err("a".into()), &Err("b".into())).unwrap();
        assert!(e.contains("a") && e.contains("saving settings: b"));
    }

    #[test]
    fn background_flag_parsing() {
        let a = |v: &[&str]| v.iter().map(|s| s.to_string()).collect::<Vec<_>>();
        assert!(is_background_arg(&a(&["vibesquad.exe", "--background"])));
        assert!(!is_background_arg(&a(&["vibesquad.exe"])));
        assert!(!is_background_arg(&a(&["--background"])), "argv[0] is never a flag");
        assert!(!is_background_arg(&a(&["vibesquad.exe", "--headless-proxy"])));
        assert_eq!(port_of_host("127.0.0.1:4391"), 4391);
        assert_eq!(port_of_host("localhost"), 4180);
    }

    #[cfg(windows)]
    #[test]
    fn run_entry_writes_the_background_command_to_an_injected_key() {
        use winreg::enums::*;
        use winreg::RegKey;
        let sub = format!("Software\\VibeSquadTest\\Run{}", std::process::id());
        let exe = std::path::Path::new("C:\\Apps\\VibeSquad\\VibeSquad.exe");
        write_run_entry(&sub, true, exe).unwrap();
        let key = RegKey::predef(HKEY_CURRENT_USER).open_subkey(&sub).unwrap();
        let v: String = key.get_value("VibeSquad").unwrap();
        assert_eq!(v, "\"C:\\Apps\\VibeSquad\\VibeSquad.exe\" --background");
        write_run_entry(&sub, false, exe).unwrap();
        assert!(key.get_value::<String, _>("VibeSquad").is_err());
        let _ = RegKey::predef(HKEY_CURRENT_USER).delete_subkey_all("Software\\VibeSquadTest");
    }

    #[test]
    fn beta_build_follows_beta_until_the_user_picks() {
        // docs/PLAN_BUGS_BATCH1.md 0d: the first-run default "stable" must not pin a beta build to stable.
        assert_eq!(updater::effective_channel("stable", false, "0.1.1-beta.5"), "beta");
        assert_eq!(updater::effective_channel("stable", true, "0.1.1-beta.5"), "stable");
        assert_eq!(updater::effective_channel("stable", false, "0.1.1"), "stable");
        assert_eq!(updater::effective_channel("beta", false, "0.1.1"), "beta");
        assert_eq!(updater::effective_channel("junk", false, "0.1.2-beta.1"), "beta");
        // Old configs have no updateChannelExplicit field: it reads as false.
        let old: DesktopConfig = serde_json::from_str(r#"{"updateChannel":"stable"}"#).unwrap();
        assert!(!old.update_channel_explicit);
        // The beta endpoint is the beta tag's latest.json, never releases/latest (which skips pre-releases).
        assert!(updater::endpoint_for_channel("beta").ends_with("/releases/download/beta/latest.json"));
        // A beta build on the beta channel takes the next beta, not the older same-number stable.
        assert!(updater::is_version_newer_for_channel("0.1.1-beta.5", "0.1.2-beta.1", "beta").unwrap());
    }

    pub(crate) fn make_test_state() -> Arc<SharedAppState> {
        let (http_client, http_client_long, ws_tls_connector) = build_http_and_ws_clients().unwrap();
        Arc::new(SharedAppState {
            config: RwLock::new(DesktopConfig::default()),
            active_upstream: RwLock::new(None),
            setup_mode: AtomicBool::new(false),
            quitting: AtomicBool::new(false),
            needs_count: AtomicUsize::new(0),
            local_port: AtomicUsize::new(4189),
            http_client: RwLock::new(http_client),
            http_client_long: RwLock::new(http_client_long),
            pooled_read_timeout: POOLED_READ_TIMEOUT,
            ws_tls_connector: RwLock::new(ws_tls_connector),
            app_handle: RwLock::new(None),
            tray_needs_item: RwLock::new(None),
        tray_login_item: RwLock::new(None),
            tracker: Mutex::new(AgentAlertTracker::default()),
            updater: Mutex::new(updater::UpdaterState::default()),
            managed_server: Mutex::new(None),
        managed_spawned_at: Mutex::new(None),
        ensure_lock: tokio::sync::Mutex::new(()),
        pid_path: std::env::temp_dir().join(format!("vs-test-{}-{:?}", std::process::id(), std::thread::current().id())).join("server.pid"),
            last_notified_agent_id: RwLock::new(None),
            desktop_key: "k".repeat(64),
            require_desktop_key: AtomicBool::new(false),
            local_token_file: std::env::temp_dir().join("vs-desktop-test-no-token"),
            test_drop_hyper_conn_once: AtomicBool::new(false),
        })
    }

    #[tokio::test]
    async fn relay_serves_reconnect_page_while_upstream_is_down() {
        let state = make_test_state();
        {
            let mut cfg = state.config.write().unwrap();
            cfg.server_mode = "remote".into();
            cfg.server_host = "127.0.0.1:1".into();
            cfg.fallback_host = "127.0.0.1:2".into();
            cfg.device_token = "t".into();
        }
        for (uri, accept) in [("/", "text/html"), ("/?team=x&agent=y", "text/html"), ("/some/deep/link", "text/html")] {
            let req = Request::builder()
                .method("GET")
                .uri(uri)
                .header("accept", accept)
                .body(Body::empty())
                .unwrap();
            let resp = proxy_http_handler(State(state.clone()), req).await;
            assert_eq!(resp.status(), StatusCode::OK, "{uri}");
            let body = axum::body::to_bytes(resp.into_body(), 1 << 20).await.unwrap();
            let html = String::from_utf8_lossy(&body);
            assert!(html.contains("Reconnecting"), "{uri}: {html}");
            assert!(html.contains("Switch server"), "{uri}");
        }
        // API calls still fail fast with a JSON 502.
        let req = Request::builder().method("GET").uri("/api/x").body(Body::empty()).unwrap();
        let resp = proxy_http_handler(State(state.clone()), req).await;
        assert_eq!(resp.status(), StatusCode::BAD_GATEWAY);
    }

    /// An upstream that answers /__vibesquad/local-proof keyed with `proof_token` (the real server, or a rogue that
    /// holds another key) and records the x-vibesquad-token / origin every other request carried.
    async fn proof_upstream(proof_token: &'static str, seen: Arc<Mutex<Vec<(Option<String>, Option<String>)>>>) -> String {
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        let port = addr.port();
        let router = Router::new()
            .route(
                "/__vibesquad/local-proof",
                get(move |q: axum::extract::Query<HashMap<String, String>>| async move {
                    let nonce = q.get("c").cloned().unwrap_or_default();
                    let proof: String = local_proof::local_proof(proof_token, &nonce, port).iter().map(|b| format!("{:02x}", b)).collect();
                    Json(json!({ "proof": proof, "port": port }))
                }),
            )
            .fallback(move |headers: HeaderMap| {
                let seen = seen.clone();
                async move {
                    let h = |n: &str| headers.get(n).and_then(|v| v.to_str().ok()).map(|s| s.to_string());
                    seen.lock().unwrap().push((h(LOCAL_TOKEN_HEADER), h("origin")));
                    Json(json!({ "ok": true }))
                }
            });
        tokio::spawn(async move { axum::serve(listener, router).await.unwrap() });
        addr.to_string()
    }

    const TEST_TOKEN: &str = "abababababababababababababababababababababababababababababababab";

    /// A local-mode state whose token file holds TEST_TOKEN (the desktop key is on, as in the real window).
    fn local_token_state(host: &str) -> Arc<SharedAppState> {
        let mut state = direct_state(host);
        let file = std::env::temp_dir().join(format!("vs-desktop-test-token-{}-{:?}", std::process::id(), std::thread::current().id()));
        fs::write(&file, format!("{}\n", TEST_TOKEN)).unwrap();
        Arc::get_mut(&mut state).unwrap().local_token_file = file;
        state.require_desktop_key.store(true, Ordering::SeqCst);
        state
    }

    #[tokio::test]
    async fn local_token_is_sent_only_after_the_listener_proves_it_holds_it() {
        let seen = Arc::new(Mutex::new(Vec::new()));
        let addr = proof_upstream(TEST_TOKEN, seen.clone()).await;
        let state = local_token_state(&addr);
        for (method, body) in [("GET", Body::empty()), ("POST", Body::from("{}"))] {
            let req = Request::builder().method(method).uri("/api/x").header("content-type", "application/json").body(body).unwrap();
            let resp = proxy_http_handler(State(state.clone()), req).await;
            assert_eq!(resp.status(), StatusCode::OK, "{method}");
            let out = axum::body::to_bytes(resp.into_body(), 1 << 20).await.unwrap();
            assert!(String::from_utf8_lossy(&out).contains("\"ok\":true"), "{method}");
        }
        let seen = seen.lock().unwrap().clone();
        // Both requests carried the token and the proxy-stated Origin (X1 origin-check I2) after a passed proof.
        assert_eq!(seen, vec![(Some(TEST_TOKEN.to_string()), Some(format!("http://{}", addr))); 2]);
    }

    #[tokio::test]
    async fn a_rogue_listener_never_sees_the_token_and_the_window_gets_a_plain_error() {
        let seen = Arc::new(Mutex::new(Vec::new()));
        let addr = proof_upstream("cdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcd", seen.clone()).await;
        let state = local_token_state(&addr);
        for (method, uri) in [("GET", "/api/x"), ("POST", "/__vibesquad/local-login/nonce"), ("GET", "/some/spa/path")] {
            let req = Request::builder().method(method).uri(uri).header("accept", "text/html").body(Body::empty()).unwrap();
            let resp = proxy_http_handler(State(state.clone()), req).await;
            assert_eq!(resp.status(), StatusCode::BAD_GATEWAY, "{method} {uri}");
            assert_eq!(resp.headers().get("content-type").unwrap(), "text/plain; charset=utf-8", "{method} {uri}");
            let out = axum::body::to_bytes(resp.into_body(), 1 << 20).await.unwrap();
            let text = String::from_utf8_lossy(&out);
            assert!(text.contains("failed the local-token proof") && text.contains("the local token was not sent"), "{method} {uri}: {text}");
            assert!(!text.contains(TEST_TOKEN));
        }
        // The rogue answered the proof route only; no other request (and so no header) ever reached it.
        assert!(seen.lock().unwrap().is_empty(), "{:?}", seen.lock().unwrap());
    }

    #[tokio::test]
    async fn deep_link_navigation_gets_desktop_bridge() {
        let upstream = Router::new().fallback(|| async {
            Response::builder()
                .header("content-type", "text/html")
                .body(Body::from("<html><body><div id=\"root\"></div></body></html>"))
                .unwrap()
        });
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        tokio::spawn(async move { axum::serve(listener, upstream).await.unwrap() });
        let state = make_test_state();
        {
            let mut cfg = state.config.write().unwrap();
            cfg.server_mode = "direct".into();
            cfg.server_host = addr.to_string();
            cfg.device_token = "t".into();
        }
        for (uri, hdr, val, bridged) in [
            ("/?team=x&agent=y", "accept", "text/html,application/xhtml+xml", true),
            ("/some/spa/path", "sec-fetch-dest", "document", true),
            ("/api/data", "accept", "*/*", false),
        ] {
            let req = Request::builder().method("GET").uri(uri).header(hdr, val).body(Body::empty()).unwrap();
            let resp = proxy_http_handler(State(state.clone()), req).await;
            let body = axum::body::to_bytes(resp.into_body(), 1 << 20).await.unwrap();
            let html = String::from_utf8_lossy(&body);
            assert_eq!(html.contains("__VIBESQUAD_DESKTOP_BRIDGE__"), bridged, "{uri}: {html}");
        }
    }

    /// PLAN_INBOX_1212B T2: a streamed body that keeps sending outlives several read-timeout windows (the old total
    /// `.timeout()` cut it), while a body that goes silent past the window still errors.
    #[tokio::test]
    async fn pooled_client_streams_past_read_timeout_but_drops_stalls() {
        use axum::routing::get;
        use futures_util::StreamExt;
        let ticking = || async {
            let s = futures_util::stream::unfold(0u32, |n| async move {
                if n >= 8 {
                    return None;
                }
                tokio::time::sleep(Duration::from_millis(100)).await;
                Some((Ok::<_, std::convert::Infallible>(axum::body::Bytes::from(": ping\n\n")), n + 1))
            });
            Body::from_stream(s)
        };
        let stalled = || async {
            let s = futures_util::stream::unfold(0u32, |n| async move {
                if n == 0 {
                    return Some((Ok::<_, std::convert::Infallible>(axum::body::Bytes::from("data: {}\n\n")), 1));
                }
                tokio::time::sleep(Duration::from_secs(5)).await;
                None
            });
            Body::from_stream(s)
        };
        let host = spawn_upstream(Router::new().route("/tick", get(ticking)).route("/stall", get(stalled))).await;
        let client = pooled_client_options(reqwest::Client::builder(), Duration::from_millis(300)).build().unwrap();

        // 8 chunks 100 ms apart = ~800 ms total, well past the 300 ms window: must complete.
        let started = std::time::Instant::now();
        let mut body = client.get(format!("http://{}/tick", host)).send().await.unwrap().bytes_stream();
        let mut chunks = 0;
        while let Some(c) = body.next().await {
            c.expect("a pinging stream must not hit the read timeout");
            chunks += 1;
        }
        assert!(chunks >= 1);
        assert!(started.elapsed() >= Duration::from_millis(700), "the stream really ran past the window");

        // One chunk, then 5 s of silence: the read timeout ends it well before the upstream would.
        let started = std::time::Instant::now();
        let mut body = client.get(format!("http://{}/stall", host)).send().await.unwrap().bytes_stream();
        let mut saw_err = false;
        while let Some(c) = body.next().await {
            if c.is_err() {
                saw_err = true;
                break;
            }
        }
        assert!(saw_err, "a stalled body must error");
        assert!(started.elapsed() < Duration::from_secs(3));
    }

    async fn spawn_upstream(router: Router) -> String {
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        tokio::spawn(async move { axum::serve(listener, router).await.unwrap() });
        addr.to_string()
    }

    fn direct_state(host: &str) -> Arc<SharedAppState> {
        let state = make_test_state();
        {
            let mut cfg = state.config.write().unwrap();
            cfg.server_mode = "direct".into();
            cfg.server_host = host.into();
            cfg.device_token = "t".into();
        }
        state
    }

    #[test]
    fn ensure_never_kills_a_booting_child_and_never_spawns_onto_a_listening_port() {
        let young = Duration::from_secs(6);
        // Booting child (e.g. distReady:false during a vite build): wait, don't kill, even past the old 5s.
        assert_eq!(decide_ensure(true, young, false), EnsureAction::Wait);
        assert_eq!(decide_ensure(true, SERVER_BOOT_WINDOW - Duration::from_secs(1), true), EnsureAction::Wait);
        assert_eq!(decide_ensure(true, SERVER_BOOT_WINDOW, false), EnsureAction::Kill);
        // Something listening but slow (loop stall): never spawn.
        assert_eq!(decide_ensure(false, Duration::ZERO, true), EnsureAction::Skip);
        assert_eq!(decide_ensure(false, Duration::ZERO, false), EnsureAction::Spawn);
    }

    #[tokio::test]
    async fn listening_but_unhealthy_port_is_not_touched_and_root_nav_gets_reconnecting_page() {
        let listener = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
        let host = listener.local_addr().unwrap().to_string();
        let accepter = tokio::net::TcpListener::from_std({ listener.set_nonblocking(true).unwrap(); listener }).unwrap();
        tokio::spawn(async move { loop { let _ = accepter.accept().await; } });
        assert!(port_accepts_connections(&host).await);
        let state = make_test_state();
        {
            let mut cfg = state.config.write().unwrap();
            cfg.server_mode = "local".into();
            cfg.server_host = host.clone();
        }
        let pid = state.pid_path.clone();
        fs::create_dir_all(pid.parent().unwrap()).unwrap();
        fs::write(&pid, "12345").unwrap();
        let req = Request::builder().method("GET").uri("/").header("accept", "text/html").header("sec-fetch-dest", "document").body(Body::empty()).unwrap();
        let resp = proxy_http_handler(State(state.clone()), req).await;
        let body = axum::body::to_bytes(resp.into_body(), 1 << 20).await.unwrap();
        let text = String::from_utf8_lossy(&body);
        assert_eq!(text.as_ref(), ui_pages::render_reconnecting_page(&state.config.read().unwrap(), "Local VibeSquad server is not responding yet."), "must serve the polling reconnecting page");
        assert!(state.managed_server.lock().unwrap().is_none(), "no spawn while the port accepts connections");
        assert_eq!(fs::read_to_string(&pid).unwrap(), "12345", "server.pid untouched");
        let _ = fs::remove_dir_all(pid.parent().unwrap());
    }

    #[test]
    fn stale_server_pid_is_ignored_and_removed_live_node_pid_kept() {
        let dir = std::env::temp_dir().join(format!("vs-test-pidfile-{}", std::process::id()));
        fs::create_dir_all(&dir).unwrap();
        let f = dir.join("server.pid");
        fs::write(&f, "4242").unwrap();
        assert_eq!(read_live_server_pid(&f, |_| None), None, "dead pid ignored");
        assert!(!f.exists(), "dead pid file removed");
        fs::write(&f, "4242").unwrap();
        assert_eq!(read_live_server_pid(&f, |_| Some("notepad.exe".into())), None, "reused pid (not node) ignored");
        assert!(!f.exists());
        fs::write(&f, "junk").unwrap();
        assert_eq!(read_live_server_pid(&f, |_| panic!("no probe for garbage")), None);
        assert!(!f.exists());
        fs::write(&f, "4242").unwrap();
        assert_eq!(read_live_server_pid(&f, |_| Some("node.exe".into())), Some(4242), "live node kept");
        assert!(f.exists());
        assert_eq!(read_live_server_pid(&f, |_| Some(String::new())), Some(4242), "unknown identity kept");
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn restart_marker_drives_the_ping_restarting_flag() {
        let dir = std::env::temp_dir().join(format!("vs-test-marker-{}", std::process::id()));
        fs::create_dir_all(&dir).unwrap();
        let pid = dir.join("server.pid");
        assert!(!restart_marker_fresh(&pid));
        fs::write(dir.join("server.restarting"), "1").unwrap();
        assert!(restart_marker_fresh(&pid));
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn banner_needs_three_misses_and_says_restarting_when_signalled() {
        let html = ui_pages::desktop_bridge_script("", "");
        assert!(html.contains("consecutiveFailures >= 3"), "banner after 3 consecutive misses");
        assert!(!html.contains("consecutiveFailures >= 2"), "old 2-miss threshold gone");
        assert!(html.contains("d.restarting"), "ping restarting flag read");
        assert!(html.contains("Server restarting"), "restart label present");
    }

    #[test]
    fn banner_does_not_reload_on_a_short_blip() {
        let html = ui_pages::desktop_bridge_script("", "");
        assert!(html.contains("greenSince"), "recovery is deferred through greenSince");
        assert!(html.contains("hasUnsentInput()"), "reload is gated on unsent input");
        assert!(html.contains(">= 10000"), "reload only after 10s green with no WS open");
        assert!(!html.contains("if (banner && banner.style.display !== 'none') window.location.reload();"), "no immediate reload on recovery");
    }

    #[tokio::test]
    async fn external_restart_reaps_stale_child_and_never_double_spawns() {
        use axum::routing::get;
        let ext = spawn_upstream(Router::new().route("/", get(|| async { "<html><div id=\"root\"></div></html>" })).route("/api/auth/status", get(|| async { Json(json!({ "distReady": true })) }))).await;
        let state = make_test_state();
        {
            let mut cfg = state.config.write().unwrap();
            cfg.server_mode = "local".into();
            cfg.server_host = ext.clone();
        }
        // A child we spawned earlier that has since exited (the server was restarted outside the app).
        let mut dead = std::process::Command::new(std::env::current_exe().unwrap()).arg("--list").stdout(std::process::Stdio::null()).spawn().unwrap();
        let _ = dead.wait();
        *state.managed_server.lock().unwrap() = Some(dead);
        ensure_local_server_running(&state).await;
        assert!(state.managed_server.lock().unwrap().is_none(), "stale child must be cleared when the port is healthy");
        let _ = fs::remove_dir_all(state.pid_path.parent().unwrap());
    }

    #[tokio::test]
    async fn downloads_404s_and_json_pass_through_untouched() {
        use axum::routing::get;
        let upstream = Router::new()
            .route("/ca.crt", get(|| async {
                Response::builder().header("content-type", "application/x-x509-ca-cert").body(Body::from("CERT")).unwrap()
            }))
            .route("/setup.exe", get(|| async {
                Response::builder().header("content-type", "text/html").header("content-disposition", "attachment; filename=a.html").body(Body::from("<html><body>dl</body></html>")).unwrap()
            }))
            .route("/api/data", get(|| async { Json(json!({ "ok": true })) }))
            .fallback(|| async {
                Response::builder().status(404).header("content-type", "text/html").body(Body::from("<html><body>nope</body></html>")).unwrap()
            });
        let state = direct_state(&spawn_upstream(upstream).await);
        let cases = [
            ("/ca.crt", "CERT"),
            ("/setup.exe", "dl"),
            ("/api/data", "\"ok\":true"),
            ("/missing.png", "nope"),
        ];
        for (uri, needle) in cases {
            let req = Request::builder().method("GET").uri(uri).header("accept", "text/html").header("sec-fetch-dest", "document").body(Body::empty()).unwrap();
            let resp = proxy_http_handler(State(state.clone()), req).await;
            let status = resp.status();
            let body = axum::body::to_bytes(resp.into_body(), 1 << 20).await.unwrap();
            let text = String::from_utf8_lossy(&body);
            assert!(text.contains(needle), "{uri}: {text}");
            assert!(!text.contains("__VIBESQUAD_DESKTOP_BRIDGE__") && !text.contains("Reconnecting"), "{uri}: {text}");
            assert_eq!(status == StatusCode::NOT_FOUND, uri == "/missing.png", "{uri}");
        }
    }

    #[tokio::test]
    async fn ping_is_reachable_only_when_the_app_shell_is_served() {
        use axum::routing::get;
        let ok = spawn_upstream(Router::new().route("/", get(|| async { "<html><div id=\"root\"></div></html>" })).route("/api/auth/status", get(|| async { Json(json!({ "distReady": true })) }))).await;
        let unauthorized = spawn_upstream(Router::new().fallback(|| async { (StatusCode::UNAUTHORIZED, "no") })).await;
        let server_error = spawn_upstream(Router::new().fallback(|| async { (StatusCode::INTERNAL_SERVER_ERROR, "<div id=\"root\">") })).await;
        let broken = spawn_upstream(Router::new().fallback(|| async { "dist/index.html missing" })).await;
        let client = make_test_state().client();
        assert!(check_shell_ready(&client, &ok, "").await);
        assert!(!check_shell_ready(&client, &unauthorized, "").await);
        assert!(!check_shell_ready(&client, &server_error, "").await);
        assert!(!check_shell_ready(&client, &broken, "").await);
        for (host, want) in [(&ok, true), (&unauthorized, false), (&server_error, false), (&broken, false)] {
            let state = direct_state(host);
            let resp = handle_desktop_ping(State(state), Request::builder().uri("/__desktop/ping").body(Body::empty()).unwrap()).await.into_response();
            let body = axum::body::to_bytes(resp.into_body(), 1 << 20).await.unwrap();
            let v: Value = serde_json::from_slice(&body).unwrap();
            assert_eq!(v["reachable"].as_bool(), Some(want), "{host}: {v}");
        }
    }

    #[test]
    fn app_route_paths_exclude_files_and_endpoints() {
        for p in ["/some/spa/path", "/team/x"] { assert!(is_app_route_path(p), "{p}"); }
        for p in ["/ca.crt", "/VibeSquad-setup.exe", "/api/x", "/__vibesquad/local-image", "/__desktop/ping", "/ws"] { assert!(!is_app_route_path(p), "{p}"); }
    }

    #[test]
    fn retry_policy_allows_safe_methods_and_connect_failures_only() {
        let safe = [Method::GET, Method::HEAD, Method::OPTIONS];
        let unsafe_methods = [
            Method::POST,
            Method::PUT,
            Method::PATCH,
            Method::DELETE,
            Method::CONNECT,
            Method::TRACE,
            Method::from_bytes(b"PURGE").unwrap(),
        ];
        let conn_err = UpstreamError::ConnectFailed("connection refused".into());
        let transport_err = UpstreamError::Transport("connection reset".into());
        let timeout_err = UpstreamError::TimedOut("timed out".into());
        let proof_err = UpstreamError::ProofFailed("bad proof".into());

        for m in &safe {
            assert!(is_safe_retry_method(m), "{m} should be safe");
            assert!(should_retry_upstream(m, &conn_err), "{m} ConnectFailed");
            assert!(should_retry_upstream(m, &transport_err), "{m} Transport");
            assert!(!should_retry_upstream(m, &timeout_err), "{m} TimedOut");
            assert!(!should_retry_upstream(m, &proof_err), "{m} ProofFailed");
        }
        for m in &unsafe_methods {
            assert!(!is_safe_retry_method(m), "{m} must not be safe");
            assert!(should_retry_upstream(m, &conn_err), "{m} ConnectFailed (never reached server)");
            assert!(!should_retry_upstream(m, &transport_err), "{m} Transport (may have reached server)");
            assert!(!should_retry_upstream(m, &timeout_err), "{m} TimedOut");
            assert!(!should_retry_upstream(m, &proof_err), "{m} ProofFailed");
        }
    }

    #[test]
    fn request_deadline_bounds_ordinary_requests_and_exempts_streams_and_downloads() {
        let empty = HeaderMap::new();
        assert_eq!(request_deadline(&Method::GET, "/api/teams", &empty), Some(DEFAULT_REQUEST_DEADLINE));
        assert_eq!(request_deadline(&Method::POST, "/api/messages", &empty), Some(DEFAULT_REQUEST_DEADLINE));
        assert_eq!(request_deadline(&Method::GET, "/", &empty), Some(DEFAULT_REQUEST_DEADLINE));

        // Chained git write routes match server/git-api.mjs worst-case command chain + 30 s grace.
        for git_write in [
            "/__vibesquad/git/commit",
            "/__vibesquad/git/push",
            "/__vibesquad/git/pr-create",
            "/__vibesquad/git/discard",
            "/__vibesquad/git/gh-clone?x=1",
        ] {
            assert_eq!(request_deadline(&Method::POST, git_write, &empty), Some(GIT_WRITE_DEADLINE), "POST {git_write}");
        }
        assert_eq!(request_deadline(&Method::GET, "/__vibesquad/git/status", &empty), Some(DEFAULT_REQUEST_DEADLINE));
        assert_eq!(request_deadline(&Method::POST, "/__vibesquad/git/", &empty), Some(DEFAULT_REQUEST_DEADLINE));

        // Slow synchronous guest-turn endpoints match server/relay-wiring.mjs relayGuestTimeout.
        assert_eq!(request_deadline(&Method::POST, "/__vibesquad/council/ask", &empty), Some(COUNCIL_ASK_DEADLINE));
        assert_eq!(request_deadline(&Method::POST, "/__vibesquad/conference/room-1/round", &empty), Some(CONFERENCE_ROUND_DEADLINE));
        assert_eq!(request_deadline(&Method::POST, "/__vibesquad/conference/rooms/abc_123/round?x=1", &empty), Some(CONFERENCE_ROUND_DEADLINE));
        assert_eq!(request_deadline(&Method::GET, "/__vibesquad/council/ask", &empty), Some(DEFAULT_REQUEST_DEADLINE));

        // SSE streams via Accept header or stream/events path get no total deadline.
        let mut sse_hdrs = HeaderMap::new();
        sse_hdrs.insert(axum::http::header::ACCEPT, HeaderValue::from_static("text/event-stream; charset=utf-8, */*"));
        assert_eq!(request_deadline(&Method::GET, "/api/custom", &sse_hdrs), None);
        assert_eq!(request_deadline(&Method::GET, "/__vibesquad/runner/events", &empty), None);
        assert_eq!(request_deadline(&Method::GET, "/__vibesquad/terminals/tm-123/stream?since=0", &empty), None);
        assert_eq!(request_deadline(&Method::GET, "/__vibesquad/workspace-scripts/s1/stream", &empty), None);

        // Long binary downloads get no total deadline on GET/HEAD.
        for dl in [
            "/__vibesquad/desktop/installer",
            "/__vibesquad/android/VibeSquad.apk",
            "/vibesquad.apk",
            "/releases/VibeSquad-setup.exe",
            "/artifacts/bundle.tar.gz",
        ] {
            assert_eq!(request_deadline(&Method::GET, dl, &empty), None, "GET {dl}");
            assert_eq!(request_deadline(&Method::HEAD, dl, &empty), None, "HEAD {dl}");
        }
        assert_eq!(request_deadline(&Method::POST, "/releases/VibeSquad-setup.exe", &empty), Some(DEFAULT_REQUEST_DEADLINE));

        // Response-header stream/attachment detection.
        let mut h = HeaderMap::new();
        h.insert(axum::http::header::CONTENT_TYPE, HeaderValue::from_static("text/event-stream; charset=utf-8"));
        assert!(is_streaming_response(&h));
        h.clear();
        h.insert(axum::http::header::CONTENT_DISPOSITION, HeaderValue::from_static("attachment; filename=\"a.bin\""));
        assert!(is_streaming_response(&h));
        h.clear();
        h.insert(axum::http::header::CONTENT_TYPE, HeaderValue::from_static("application/json"));
        assert!(!is_streaming_response(&h));
    }

    #[tokio::test]
    async fn post_is_never_replayed_after_post_connect_transport_error_while_get_retries() {
        use tokio::io::{AsyncReadExt, AsyncWriteExt};
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        let hits = Arc::new(AtomicUsize::new(0));
        let hits_srv = hits.clone();
        // Raw TCP server: reads the incoming request, increments `hits`, drops the socket on the 1st hit
        // (simulating a post-connect transport error after the server received the request), and replies 200 on the 2nd.
        tokio::spawn(async move {
            loop {
                let Ok((mut s, _)) = listener.accept().await else { break };
                let hits_srv = hits_srv.clone();
                tokio::spawn(async move {
                    let mut buf = [0u8; 4096];
                    let Ok(read_n) = s.read(&mut buf).await else { return };
                    let head = String::from_utf8_lossy(&buf[..read_n]);
                    // Ignore ensure_local_server_running's TCP port check and health probes (/api/auth/status, /).
                    if !head.starts_with("POST /api/mutate ") && !head.starts_with("GET /api/read ") {
                        let _ = s
                            .write_all(b"HTTP/1.1 200 OK\r\nContent-Length: 2\r\nConnection: close\r\n\r\nok")
                            .await;
                        return;
                    }
                    let n = hits_srv.fetch_add(1, Ordering::SeqCst) + 1;
                    if n == 1 {
                        drop(s); // post-connect drop before response
                    } else {
                        let _ = s
                            .write_all(b"HTTP/1.1 200 OK\r\nContent-Length: 2\r\nConnection: close\r\n\r\nok")
                            .await;
                    }
                });
            }
        });

        let state = make_test_state();
        {
            let mut cfg = state.config.write().unwrap();
            cfg.server_mode = "local".into();
            cfg.server_host = addr.to_string();
        }

        // POST: must NOT retry after a post-connect drop (hits stays 1, proxy returns 502).
        let req = Request::builder()
            .method("POST")
            .uri("/api/mutate")
            .body(Body::from("{\"x\":1}"))
            .unwrap();
        let resp = proxy_http_handler(State(state.clone()), req).await;
        assert_eq!(resp.status(), StatusCode::BAD_GATEWAY);
        assert_eq!(hits.load(Ordering::SeqCst), 1, "POST must not be replayed after a post-connect transport error");

        // GET: safe read-only method DOES retry after a post-connect drop and succeeds on attempt 2.
        hits.store(0, Ordering::SeqCst);
        let req = Request::builder()
            .method("GET")
            .uri("/api/read")
            .body(Body::empty())
            .unwrap();
        let resp = proxy_http_handler(State(state.clone()), req).await;
        assert_eq!(resp.status(), StatusCode::OK);
        assert_eq!(hits.load(Ordering::SeqCst), 2, "GET should retry once after a post-connect drop");
        let _ = fs::remove_dir_all(state.pid_path.parent().unwrap());
    }

    #[tokio::test]
    async fn non_stream_deadline_returns_504_and_streams_and_downloads_are_not_cut_off() {
        use axum::routing::{get, post};
        let hang_hits = Arc::new(AtomicUsize::new(0));
        let hang_hits_srv = hang_hits.clone();
        let upstream = Router::new()
            .route(
                "/api/hang",
                post(move || {
                    let hang_hits_srv = hang_hits_srv.clone();
                    async move {
                        hang_hits_srv.fetch_add(1, Ordering::SeqCst);
                        tokio::time::sleep(Duration::from_secs(2)).await;
                        "too late"
                    }
                }),
            )
            .route(
                "/app-slow",
                get(|| async {
                    tokio::time::sleep(Duration::from_secs(2)).await;
                    Response::builder()
                        .header("content-type", "text/html")
                        .body(Body::from("<html><body><div id=\"root\"></div></body></html>"))
                        .unwrap()
                }),
            )
            .route(
                "/__vibesquad/runner/events",
                get(|| async {
                    let s = futures_util::stream::unfold(0u32, |n| async move {
                        if n >= 5 {
                            return None;
                        }
                        tokio::time::sleep(Duration::from_millis(100)).await;
                        Some((Ok::<_, std::convert::Infallible>(axum::body::Bytes::from("data: ok\n\n")), n + 1))
                    });
                    Response::builder()
                        .header("content-type", "text/event-stream")
                        .body(Body::from_stream(s))
                        .unwrap()
                }),
            )
            .route(
                "/__vibesquad/desktop/installer",
                get(|| async {
                    let s = futures_util::stream::unfold(0u32, |n| async move {
                        if n >= 5 {
                            return None;
                        }
                        tokio::time::sleep(Duration::from_millis(100)).await;
                        Some((Ok::<_, std::convert::Infallible>(axum::body::Bytes::from("chunk")), n + 1))
                    });
                    Response::builder()
                        .header("content-type", "application/vnd.microsoft.portable-executable")
                        .header("content-disposition", "attachment; filename=\"VibeSquad-setup.exe\"")
                        .body(Body::from_stream(s))
                        .unwrap()
                }),
            );

        let host = spawn_upstream(upstream).await;
        let state = direct_state(&host);
        let short = Some(Duration::from_millis(250));

        // 1. Hung non-stream POST hits the deadline -> 504 Gateway Timeout, JSON error with real elapsed time + write warning, never retried.
        let req = Request::builder().method("POST").uri("/api/hang").body(Body::empty()).unwrap();
        let resp = proxy_http_handler_with_deadline(state.clone(), req, short).await;
        assert_eq!(resp.status(), StatusCode::GATEWAY_TIMEOUT);
        let body = axum::body::to_bytes(resp.into_body(), 1 << 20).await.unwrap();
        let v: Value = serde_json::from_slice(&body).unwrap();
        assert_eq!(v["error"].as_str(), Some("VibeSquad server timed out"));
        let detail = v["detail"].as_str().unwrap_or("");
        assert!(detail.contains("Request timed out after "), "{v}");
        assert!(
            detail.contains("server may still finish") && detail.contains("check before sending it again"),
            "POST timeout must warn that server may still finish: {v}"
        );
        // L3: reported elapsed time reflects real elapsed time (>= 200ms, < 1500ms).
        let after = detail.strip_prefix("Request timed out after ").unwrap().split_whitespace().next().unwrap();
        if let Some(ms_str) = after.strip_suffix("ms") {
            let ms: u128 = ms_str.parse().unwrap();
            assert!((200..1500).contains(&ms), "unexpected elapsed ms: {ms} ({detail})");
        } else if let Some(s_str) = after.strip_suffix('s') {
            let secs: u64 = s_str.parse().unwrap();
            assert!(secs <= 2, "unexpected elapsed secs: {secs} ({detail})");
        } else {
            panic!("unexpected elapsed format: {after} ({detail})");
        }
        assert_eq!(hang_hits.load(Ordering::SeqCst), 1, "timed-out POST must not be retried");

        // 2. Hung HTML document navigation renders the static Request Timed Out page (no auto-reload loop, no POST write warning).
        let req = Request::builder()
            .method("GET")
            .uri("/app-slow")
            .header("accept", "text/html")
            .header("sec-fetch-dest", "document")
            .body(Body::empty())
            .unwrap();
        let resp = proxy_http_handler_with_deadline(state.clone(), req, short).await;
        assert_eq!(resp.status(), StatusCode::OK);
        let html = String::from_utf8_lossy(&axum::body::to_bytes(resp.into_body(), 1 << 20).await.unwrap()).to_string();
        assert!(html.contains("Request Timed Out") && html.contains("timed out"), "{html}");
        assert!(!html.contains("check before sending it again"), "GET timeout should not show POST write warning");
        assert!(!html.contains("/__desktop/ping") && !html.contains("setInterval"), "timeout page must not auto-poll or reload: {html}");

        // 3. SSE stream running ~500 ms (> 250 ms non-stream deadline) completes without being cut off.
        let req = Request::builder()
            .method("GET")
            .uri("/__vibesquad/runner/events")
            .header("accept", "text/event-stream")
            .body(Body::empty())
            .unwrap();
        let resp = proxy_http_handler_with_deadline(state.clone(), req, short).await;
        assert_eq!(resp.status(), StatusCode::OK);
        let body = axum::body::to_bytes(resp.into_body(), 1 << 20).await.unwrap();
        assert_eq!(String::from_utf8_lossy(&body), "data: ok\n\n".repeat(5));

        // 4. Long download running ~500 ms (> 250 ms non-stream deadline) completes without being cut off.
        let req = Request::builder()
            .method("GET")
            .uri("/__vibesquad/desktop/installer")
            .body(Body::empty())
            .unwrap();
        let resp = proxy_http_handler_with_deadline(state.clone(), req, short).await;
        assert_eq!(resp.status(), StatusCode::OK);
        let body = axum::body::to_bytes(resp.into_body(), 1 << 20).await.unwrap();
        assert_eq!(String::from_utf8_lossy(&body), "chunk".repeat(5));
    }

    #[tokio::test]
    async fn pooled_octet_stream_download_past_deadline_arrives_whole_while_ordinary_body_is_cut() {
        use axum::routing::get;
        let slow_stream = || {
            let s = futures_util::stream::unfold(0u32, |n| async move {
                if n >= 5 {
                    return None;
                }
                tokio::time::sleep(Duration::from_millis(100)).await;
                Some((Ok::<_, std::convert::Infallible>(axum::body::Bytes::from("chunk")), n + 1))
            });
            Body::from_stream(s)
        };
        let upstream = Router::new()
            .route(
                "/api/export",
                get(move || async move {
                    Response::builder()
                        .header("content-type", "application/octet-stream")
                        .body(slow_stream())
                        .unwrap()
                }),
            )
            .route(
                "/api/slow-json",
                get(move || async move {
                    Response::builder()
                        .header("content-type", "application/json")
                        .body(slow_stream())
                        .unwrap()
                }),
            );

        let host = spawn_upstream(upstream).await;
        // Pooled path (no local token).
        let state = direct_state(&host);
        assert!(state.local_token().is_none());
        let short = Some(Duration::from_millis(250));

        // 1. Slow application/octet-stream body on a non-extension path must arrive whole past the 250 ms deadline.
        let req = Request::builder().method("GET").uri("/api/export").body(Body::empty()).unwrap();
        let resp = proxy_http_handler_with_deadline(state.clone(), req, short).await;
        assert_eq!(resp.status(), StatusCode::OK);
        let body = axum::body::to_bytes(resp.into_body(), 1 << 20)
            .await
            .expect("octet-stream download must not be cut at the header deadline");
        assert_eq!(String::from_utf8_lossy(&body), "chunk".repeat(5));

        // 2. Slow ordinary application/json body is still cut at the deadline.
        let req = Request::builder().method("GET").uri("/api/slow-json").body(Body::empty()).unwrap();
        let resp = proxy_http_handler_with_deadline(state.clone(), req, short).await;
        assert_eq!(resp.status(), StatusCode::OK);
        let res = axum::body::to_bytes(resp.into_body(), 1 << 20).await;
        assert!(res.is_err(), "ordinary slow body on pooled path must be cut at the deadline");
    }

    #[tokio::test]
    async fn proven_hyper_post_is_not_replayed_on_post_connect_drop_while_get_retries() {
        use tokio::io::{AsyncReadExt, AsyncWriteExt};
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        let port = addr.port();
        let hits = Arc::new(AtomicUsize::new(0));
        let hits_srv = hits.clone();
        let saw_token = Arc::new(AtomicUsize::new(0));
        let saw_token_srv = saw_token.clone();

        tokio::spawn(async move {
            loop {
                let Ok((mut s, _)) = listener.accept().await else { break };
                let hits_srv = hits_srv.clone();
                let saw_token_srv = saw_token_srv.clone();
                tokio::spawn(async move {
                    let mut buf = [0u8; 4096];
                    let Ok(n) = s.read(&mut buf).await else { return };
                    let first = String::from_utf8_lossy(&buf[..n]);
                    let Some(after_prefix) = first.strip_prefix("GET /__vibesquad/local-proof?c=") else {
                        // Health probes from ensure_local_server_running (/api/auth/status, /).
                        let _ = s
                            .write_all(b"HTTP/1.1 200 OK\r\nContent-Length: 2\r\nConnection: close\r\n\r\nok")
                            .await;
                        return;
                    };
                    let nonce = after_prefix.split([' ', '&', '\r', '\n']).next().unwrap_or("");
                    let proof: String = local_proof::local_proof(TEST_TOKEN, nonce, port)
                        .iter()
                        .map(|b| format!("{:02x}", b))
                        .collect();
                    let body = format!("{{\"proof\":\"{}\",\"port\":{}}}", proof, port);
                    let reply = format!(
                        "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: keep-alive\r\n\r\n{}",
                        body.len(),
                        body
                    );
                    if s.write_all(reply.as_bytes()).await.is_err() {
                        return;
                    }
                    // Read the real proxied request on the same proven socket.
                    let mut req_buf = Vec::new();
                    loop {
                        let Ok(m) = s.read(&mut buf).await else { return };
                        if m == 0 {
                            return;
                        }
                        req_buf.extend_from_slice(&buf[..m]);
                        if req_buf.windows(4).any(|w| w == b"\r\n\r\n") {
                            break;
                        }
                    }
                    let head = String::from_utf8_lossy(&req_buf).to_ascii_lowercase();
                    if head.contains(&format!("{}: {}", LOCAL_TOKEN_HEADER, TEST_TOKEN)) {
                        saw_token_srv.fetch_add(1, Ordering::SeqCst);
                    }
                    let count = hits_srv.fetch_add(1, Ordering::SeqCst) + 1;
                    if count == 1 {
                        drop(s); // post-connect drop before response
                    } else {
                        let _ = s
                            .write_all(b"HTTP/1.1 200 OK\r\nContent-Length: 2\r\nConnection: close\r\n\r\nok")
                            .await;
                    }
                });
            }
        });

        let state = local_token_state(&addr.to_string());
        state.config.write().unwrap().server_mode = "local".into();
        assert_eq!(state.local_token().as_deref(), Some(TEST_TOKEN));

        // 1. Dropped POST on proven hyper path: sent once, 502, never replayed.
        let req = Request::builder()
            .method("POST")
            .uri("/api/mutate")
            .body(Body::from("{\"x\":1}"))
            .unwrap();
        let resp = proxy_http_handler(State(state.clone()), req).await;
        assert_eq!(resp.status(), StatusCode::BAD_GATEWAY);
        assert_eq!(hits.load(Ordering::SeqCst), 1, "proven POST must not be replayed");
        assert_eq!(saw_token.load(Ordering::SeqCst), 1, "request must have used the proven token path");

        // 2. Dropped GET on proven hyper path: retried once and succeeds with 200.
        hits.store(0, Ordering::SeqCst);
        saw_token.store(0, Ordering::SeqCst);
        let req = Request::builder().method("GET").uri("/api/read").body(Body::empty()).unwrap();
        let resp = proxy_http_handler(State(state.clone()), req).await;
        assert_eq!(resp.status(), StatusCode::OK);
        assert_eq!(hits.load(Ordering::SeqCst), 2, "proven GET must retry once after a post-connect drop");
        assert_eq!(saw_token.load(Ordering::SeqCst), 2);
        let _ = fs::remove_file(&state.local_token_file);
        let _ = fs::remove_dir_all(state.pid_path.parent().unwrap());
    }

    #[tokio::test]
    async fn proven_hyper_deadline_cuts_hung_post_and_slow_ordinary_body_but_keeps_octet_stream_whole() {
        use axum::routing::{get, post};
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        let port = addr.port();
        let hang_hits = Arc::new(AtomicUsize::new(0));
        let hang_hits_srv = hang_hits.clone();
        let token_hits = Arc::new(AtomicUsize::new(0));
        let token_hits_hang = token_hits.clone();
        let token_hits_json = token_hits.clone();
        let token_hits_bin = token_hits.clone();

        let slow_stream = || {
            let s = futures_util::stream::unfold(0u32, |n| async move {
                if n >= 5 {
                    return None;
                }
                tokio::time::sleep(Duration::from_millis(100)).await;
                Some((Ok::<_, std::convert::Infallible>(axum::body::Bytes::from("chunk")), n + 1))
            });
            Body::from_stream(s)
        };

        let upstream = Router::new()
            .route(
                "/__vibesquad/local-proof",
                get(move |q: axum::extract::Query<HashMap<String, String>>| async move {
                    let nonce = q.get("c").cloned().unwrap_or_default();
                    let proof: String = local_proof::local_proof(TEST_TOKEN, &nonce, port)
                        .iter()
                        .map(|b| format!("{:02x}", b))
                        .collect();
                    Json(json!({ "proof": proof, "port": port }))
                }),
            )
            .route(
                "/api/hang",
                post(move |headers: HeaderMap| {
                    let hang_hits_srv = hang_hits_srv.clone();
                    let token_hits_hang = token_hits_hang.clone();
                    async move {
                        if headers.get(LOCAL_TOKEN_HEADER).and_then(|v| v.to_str().ok()) == Some(TEST_TOKEN) {
                            token_hits_hang.fetch_add(1, Ordering::SeqCst);
                        }
                        hang_hits_srv.fetch_add(1, Ordering::SeqCst);
                        tokio::time::sleep(Duration::from_secs(2)).await;
                        "too late"
                    }
                }),
            )
            .route(
                "/api/slow-json",
                get(move |headers: HeaderMap| {
                    let token_hits_json = token_hits_json.clone();
                    async move {
                        if headers.get(LOCAL_TOKEN_HEADER).and_then(|v| v.to_str().ok()) == Some(TEST_TOKEN) {
                            token_hits_json.fetch_add(1, Ordering::SeqCst);
                        }
                        Response::builder()
                            .header("content-type", "application/json")
                            .body(slow_stream())
                            .unwrap()
                    }
                }),
            )
            .route(
                "/api/slow-bin",
                get(move |headers: HeaderMap| {
                    let token_hits_bin = token_hits_bin.clone();
                    async move {
                        if headers.get(LOCAL_TOKEN_HEADER).and_then(|v| v.to_str().ok()) == Some(TEST_TOKEN) {
                            token_hits_bin.fetch_add(1, Ordering::SeqCst);
                        }
                        Response::builder()
                            .header("content-type", "application/octet-stream")
                            .body(slow_stream())
                            .unwrap()
                    }
                }),
            );
        tokio::spawn(async move { axum::serve(listener, upstream).await.unwrap() });

        let state = local_token_state(&addr.to_string());
        assert_eq!(state.local_token().as_deref(), Some(TEST_TOKEN));
        let short = Some(Duration::from_millis(250));

        // 1. Hung POST -> 504 after one hit.
        let req = Request::builder().method("POST").uri("/api/hang").body(Body::empty()).unwrap();
        let resp = proxy_http_handler_with_deadline(state.clone(), req, short).await;
        assert_eq!(resp.status(), StatusCode::GATEWAY_TIMEOUT);
        assert_eq!(hang_hits.load(Ordering::SeqCst), 1, "hung proven POST must not be retried");

        // 2. Slow ordinary body -> cut at deadline.
        let req = Request::builder().method("GET").uri("/api/slow-json").body(Body::empty()).unwrap();
        let resp = proxy_http_handler_with_deadline(state.clone(), req, short).await;
        assert_eq!(resp.status(), StatusCode::OK);
        let res = axum::body::to_bytes(resp.into_body(), 1 << 20).await;
        assert!(res.is_err(), "slow ordinary body on proven path must be cut at deadline");

        // 3. Slow octet-stream body -> arrives whole past deadline.
        let req = Request::builder().method("GET").uri("/api/slow-bin").body(Body::empty()).unwrap();
        let resp = proxy_http_handler_with_deadline(state.clone(), req, short).await;
        assert_eq!(resp.status(), StatusCode::OK);
        let body = axum::body::to_bytes(resp.into_body(), 1 << 20)
            .await
            .expect("slow octet-stream body on proven path must arrive whole");
        assert_eq!(String::from_utf8_lossy(&body), "chunk".repeat(5));
        assert_eq!(token_hits.load(Ordering::SeqCst), 3, "all 3 requests must have used the proven token path");
        let _ = fs::remove_file(&state.local_token_file);
    }

    #[tokio::test]
    async fn hyper_try_send_error_retries_only_when_request_was_never_written() {
        // 1. Connection task dropped before send: hyper recovers the unsent request -> ConnectFailed (POST retryable).
        let (client_io, _server_io) = tokio::io::duplex(1024);
        let (mut sender, conn) = hyper::client::conn::http1::handshake(hyper_util::rt::TokioIo::new(client_io))
            .await
            .unwrap();
        drop(conn);
        let req = hyper::Request::builder()
            .method("POST")
            .uri("/api/mutate")
            .body(http_body_util::Full::new(axum::body::Bytes::from("{\"x\":1}")))
            .unwrap();
        let err = sender.try_send_request(req).await.unwrap_err();
        assert!(err.message().is_some(), "canceled unsent request must be recovered by hyper");
        let classified = classify_hyper_try_send_error("127.0.0.1:4180", err);
        assert!(matches!(classified, UpstreamError::ConnectFailed(_)), "got {classified:?}");
        assert!(should_retry_upstream(&Method::POST, &classified));

        // 2. Request written onto the wire, then peer drops before responding: hyper does NOT recover -> Transport (POST not retryable).
        let (client_io, mut server_io) = tokio::io::duplex(1024);
        let (mut sender, conn) = hyper::client::conn::http1::handshake(hyper_util::rt::TokioIo::new(client_io))
            .await
            .unwrap();
        tokio::spawn(async move {
            let _ = conn.await;
        });
        let server_task = tokio::spawn(async move {
            let mut buf = [0u8; 1024];
            let n = tokio::io::AsyncReadExt::read(&mut server_io, &mut buf).await.unwrap();
            assert!(n > 0, "server must have received request bytes");
            drop(server_io);
        });
        let req = hyper::Request::builder()
            .method("POST")
            .uri("/api/mutate")
            .body(http_body_util::Full::new(axum::body::Bytes::from("{\"x\":1}")))
            .unwrap();
        let err = sender.try_send_request(req).await.unwrap_err();
        server_task.await.unwrap();
        assert!(err.message().is_none(), "post-write error must not recover request");
        let classified = classify_hyper_try_send_error("127.0.0.1:4180", err);
        assert!(matches!(classified, UpstreamError::Transport(_)), "got {classified:?}");
        assert!(!should_retry_upstream(&Method::POST, &classified));
    }

    #[test]
    fn every_route_deadline_fits_its_pooled_client_read_timeout() {
        let empty = HeaderMap::new();
        // Walk every extended-deadline route in the table.
        for &(name, ref method, sample_path, expected, _) in EXTENDED_DEADLINE_ROUTES {
            let got = request_deadline(method, sample_path, &empty)
                .unwrap_or_else(|| panic!("extended route {name} ({sample_path}) must have a deadline"));
            assert_eq!(got, expected, "route {name} ({sample_path}) deadline mismatch");
            let client_rt = pooled_client_read_timeout(Some(got), POOLED_READ_TIMEOUT, POOLED_LONG_READ_TIMEOUT);
            assert!(
                got <= client_rt,
                "route {name} ({sample_path}) deadline ({got:?}) exceeds its pooled client read_timeout ({client_rt:?})"
            );
        }
        // Default routes must also fit their pooled client's read_timeout.
        for (method, path) in [
            (Method::GET, "/api/teams"),
            (Method::POST, "/api/messages"),
            (Method::GET, "/"),
            (Method::GET, "/__vibesquad/git/status"),
        ] {
            let got = request_deadline(&method, path, &empty).unwrap();
            let client_rt = pooled_client_read_timeout(Some(got), POOLED_READ_TIMEOUT, POOLED_LONG_READ_TIMEOUT);
            assert!(
                got <= client_rt,
                "default route {method} {path} deadline ({got:?}) exceeds its pooled client read_timeout ({client_rt:?})"
            );
        }
    }

    #[tokio::test]
    async fn pooled_long_deadline_route_survives_past_read_timeout_while_short_route_and_silent_body_are_cut() {
        use axum::routing::post;
        let upstream = Router::new()
            .route(
                "/__vibesquad/git/push",
                post(|| async {
                    tokio::time::sleep(Duration::from_millis(600)).await;
                    Json(json!({ "ok": true }))
                }),
            )
            .route(
                "/api/short-slow",
                post(|| async {
                    tokio::time::sleep(Duration::from_millis(600)).await;
                    Json(json!({ "ok": true }))
                }),
            )
            .route(
                "/__vibesquad/git/silent-stream",
                post(|| async {
                    let s = futures_util::stream::unfold(0u32, |n| async move {
                        if n == 0 {
                            Some((Ok::<_, std::convert::Infallible>(axum::body::Bytes::from("first")), 1))
                        } else if n == 1 {
                            tokio::time::sleep(Duration::from_millis(800)).await;
                            Some((Ok::<_, std::convert::Infallible>(axum::body::Bytes::from("late")), 2))
                        } else {
                            None
                        }
                    });
                    Response::builder()
                        .header("content-type", "application/octet-stream")
                        .body(Body::from_stream(s))
                        .unwrap()
                }),
            )
            .route(
                "/__vibesquad/git/silent-json",
                post(|| async {
                    let s = futures_util::stream::unfold(0u32, |n| async move {
                        if n == 0 {
                            Some((Ok::<_, std::convert::Infallible>(axum::body::Bytes::from("{\"a\":")), 1))
                        } else if n == 1 {
                            tokio::time::sleep(Duration::from_millis(800)).await;
                            Some((Ok::<_, std::convert::Infallible>(axum::body::Bytes::from("1}")), 2))
                        } else {
                            None
                        }
                    });
                    Response::builder()
                        .header("content-type", "application/json")
                        .body(Body::from_stream(s))
                        .unwrap()
                }),
            )
            .route(
                "/__vibesquad/git/trickle-json",
                post(|| async {
                    let s = futures_util::stream::unfold(0u32, |n| async move {
                        if n >= 12 {
                            return None;
                        }
                        tokio::time::sleep(Duration::from_millis(100)).await;
                        Some((Ok::<_, std::convert::Infallible>(axum::body::Bytes::from("x")), n + 1))
                    });
                    Response::builder()
                        .header("content-type", "application/json")
                        .body(Body::from_stream(s))
                        .unwrap()
                }),
            );

        let host = spawn_upstream(upstream).await;
        // Scaled down like the reviewer's repro: default pooled read_timeout = 200 ms, long client = 3 s.
        let read_timeout = Duration::from_millis(200);
        let long_read_timeout = Duration::from_secs(3);
        let short_client = build_pooled_client(&[], read_timeout).unwrap();
        let long_client = build_pooled_client(&[], long_read_timeout).unwrap();
        let state = {
            let base = direct_state(&host);
            let cfg = base.config.read().unwrap().clone();
            Arc::new(SharedAppState {
                config: RwLock::new(cfg),
                active_upstream: RwLock::new(None),
                setup_mode: AtomicBool::new(false),
                quitting: AtomicBool::new(false),
                needs_count: AtomicUsize::new(0),
                local_port: AtomicUsize::new(4189),
                http_client: RwLock::new(short_client),
                http_client_long: RwLock::new(long_client),
                pooled_read_timeout: read_timeout,
                ws_tls_connector: RwLock::new(base.ws_connector()),
                app_handle: RwLock::new(None),
                tray_needs_item: RwLock::new(None),
                tray_login_item: RwLock::new(None),
                tracker: Mutex::new(AgentAlertTracker::default()),
                updater: Mutex::new(updater::UpdaterState::default()),
                managed_server: Mutex::new(None),
                managed_spawned_at: Mutex::new(None),
                ensure_lock: tokio::sync::Mutex::new(()),
                pid_path: base.pid_path.clone(),
                last_notified_agent_id: RwLock::new(None),
                desktop_key: base.desktop_key.clone(),
                require_desktop_key: AtomicBool::new(false),
                local_token_file: base.local_token_file.clone(),
                test_drop_hyper_conn_once: AtomicBool::new(false),
            })
        };
        assert!(state.local_token().is_none(), "must exercise the pooled path");

        // 1. Long-deadline route (deadline 2 s > 200 ms read_timeout), headers after 600 ms -> 200 OK, answer arrives.
        let req = Request::builder().method("POST").uri("/__vibesquad/git/push").body(Body::empty()).unwrap();
        let resp = proxy_http_handler_with_deadline(state.clone(), req, Some(Duration::from_secs(2))).await;
        assert_eq!(resp.status(), StatusCode::OK, "long-deadline pooled route must not be cut at 200 ms read_timeout");
        let body = axum::body::to_bytes(resp.into_body(), 1 << 20).await.unwrap();
        let v: Value = serde_json::from_slice(&body).unwrap();
        assert_eq!(v["ok"].as_bool(), Some(true));

        // 2. Short-deadline route (deadline 180 ms <= 200 ms read_timeout), headers after 600 ms -> 504 with real elapsed time + POST warning.
        let req = Request::builder().method("POST").uri("/api/short-slow").body(Body::empty()).unwrap();
        let resp = proxy_http_handler_with_deadline(state.clone(), req, Some(Duration::from_millis(180))).await;
        assert_eq!(resp.status(), StatusCode::GATEWAY_TIMEOUT, "short-deadline route must still be cut");
        let body = axum::body::to_bytes(resp.into_body(), 1 << 20).await.unwrap();
        let v: Value = serde_json::from_slice(&body).unwrap();
        let detail = v["detail"].as_str().unwrap_or("");
        assert!(detail.contains("server may still finish") && detail.contains("check before sending it again"), "{v}");

        // 3. Silent streaming body on the long client (deadline 2 s, idle limit 200 ms, 800 ms gap) -> cut at ~200 ms.
        let t0 = tokio::time::Instant::now();
        let req = Request::builder().method("POST").uri("/__vibesquad/git/silent-stream").body(Body::empty()).unwrap();
        let resp = proxy_http_handler_with_deadline(state.clone(), req, Some(Duration::from_secs(2))).await;
        assert_eq!(resp.status(), StatusCode::OK);
        let res = axum::body::to_bytes(resp.into_body(), 1 << 20).await;
        assert!(res.is_err(), "silent stream on long pooled client must be cut after idle read_timeout");
        assert!(t0.elapsed() < Duration::from_millis(700), "silent stream should be cut near 200 ms, took {:?}", t0.elapsed());

        // 4. Silent ordinary body on the long client (deadline 2 s, idle limit 200 ms, 800 ms gap) -> cut at ~200 ms.
        let t0 = tokio::time::Instant::now();
        let req = Request::builder().method("POST").uri("/__vibesquad/git/silent-json").body(Body::empty()).unwrap();
        let resp = proxy_http_handler_with_deadline(state.clone(), req, Some(Duration::from_secs(2))).await;
        assert_eq!(resp.status(), StatusCode::OK);
        let res = axum::body::to_bytes(resp.into_body(), 1 << 20).await;
        assert!(res.is_err(), "silent ordinary body on long pooled client must be cut after idle read_timeout");
        assert!(t0.elapsed() < Duration::from_millis(700), "silent json should be cut near 200 ms, took {:?}", t0.elapsed());

        // 5. Trickling ordinary body on the long client (100 ms chunks < 200 ms idle, total 1.2 s > 600 ms deadline) -> cut at deadline.
        let req = Request::builder().method("POST").uri("/__vibesquad/git/trickle-json").body(Body::empty()).unwrap();
        let resp = proxy_http_handler_with_deadline(state.clone(), req, Some(Duration::from_millis(600))).await;
        assert_eq!(resp.status(), StatusCode::OK);
        let res = axum::body::to_bytes(resp.into_body(), 1 << 20).await;
        assert!(res.is_err(), "trickling ordinary body on long pooled client must still end at its total deadline");
    }

    #[tokio::test]
    async fn pooled_short_and_long_clients_both_enforce_ca_pinning() {
        use rustls::pki_types::{pem::PemObject, CertificateDer, PrivateKeyDer, PrivatePkcs8KeyDer};
        use tokio::io::{AsyncReadExt, AsyncWriteExt};

        // Throwaway P-256 test CA + leaf pairs for IP:127.0.0.1 (valid 2026-2126).
        // rustls-webpki forbids using a CA:TRUE cert as an end-entity cert, matching VibeSquad's real CA+leaf setup.
        const CA_A_PEM: &str = "-----BEGIN CERTIFICATE-----\n\
MIIBgzCCASigAwIBAgIUH7zgJPpa0/oEdgq4EgJlvHfj+hgwCgYIKoZIzj0EAwIw\n\
HjEcMBoGA1UEAwwTVmliZVNxdWFkIFRlc3QgQ0EgQTAgFw0yNjEyMjYwMTI4MTla\n\
GA8yMTI2MTIwMjAxMjgxOVowHjEcMBoGA1UEAwwTVmliZVNxdWFkIFRlc3QgQ0Eg\n\
QTBZMBMGByqGSM49AgEGCCqGSM49AwEHA0IABFh6oLQiD9JdqW0YrpFjocWfFfw6\n\
nbeVwE3McjzKu5oiwhQdRphNSyDbtporfx+eOm1QgjS3etJTsom+sbZ4b42jQjBA\n\
MA8GA1UdEwEB/wQFMAMBAf8wDgYDVR0PAQH/BAQDAgEGMB0GA1UdDgQWBBSmJHMi\n\
gTXhBgiclgzSveWIZU8EhTAKBggqhkjOPQQDAgNJADBGAiEAsAFERnf/TVMY9MWO\n\
SuVmfXrWQwnKZpmaR/ofFJtRW48CIQCyFedflHLf3MjWPb//OCxkHLAfnrQKFSAp\n\
Otm0HdQqNQ==\n\
-----END CERTIFICATE-----\n";
        const LEAF_A_PEM: &str = "-----BEGIN CERTIFICATE-----\n\
MIIBvjCCAWSgAwIBAgIUf2GjUIT2FRGcWCclgKNXSZkGxzgwCgYIKoZIzj0EAwIw\n\
HjEcMBoGA1UEAwwTVmliZVNxdWFkIFRlc3QgQ0EgQTAgFw0yNjEyMjYwMTI4MTla\n\
GA8yMTI2MTIwMjAxMjgxOVowFDESMBAGA1UEAwwJMTI3LjAuMC4xMFkwEwYHKoZI\n\
zj0CAQYIKoZIzj0DAQcDQgAEXwgUWDJ9RO2VjFpRuX6YbwaQSKrXyO3klBlqp6ns\n\
j38axDvy2VUYfg6JndQJlEldvr2u2dXcAg11KBkmCe3jMaOBhzCBhDAMBgNVHRMB\n\
Af8EAjAAMA8GA1UdEQQIMAaHBH8AAAEwDgYDVR0PAQH/BAQDAgeAMBMGA1UdJQQM\n\
MAoGCCsGAQUFBwMBMB0GA1UdDgQWBBS5jLQHTDlIPMBL8Mb3kOpVpnLX9TAfBgNV\n\
HSMEGDAWgBSmJHMigTXhBgiclgzSveWIZU8EhTAKBggqhkjOPQQDAgNIADBFAiEA\n\
5Ae+wwMM9s0yObv/Y9wPLue0GFH4l4N6t0kULcX3mVQCIBj9d27thg9/J/XSTG9S\n\
ATtNSTIRFzohUIIKXEmCdPQs\n\
-----END CERTIFICATE-----\n";
        const LEAF_A_KEY_DER: &[u8] = &[
            0x30, 0x81, 0x87, 0x02, 0x01, 0x00, 0x30, 0x13, 0x06, 0x07, 0x2a, 0x86, 0x48, 0xce, 0x3d, 0x02,
            0x01, 0x06, 0x08, 0x2a, 0x86, 0x48, 0xce, 0x3d, 0x03, 0x01, 0x07, 0x04, 0x6d, 0x30, 0x6b, 0x02,
            0x01, 0x01, 0x04, 0x20, 0x1f, 0xec, 0x8e, 0xcb, 0xfe, 0x55, 0x4b, 0xf4, 0xb4, 0xb9, 0x30, 0x89,
            0xec, 0xcf, 0x73, 0x42, 0x42, 0x2f, 0x35, 0x00, 0x53, 0x6d, 0xa7, 0x08, 0x0a, 0x65, 0x62, 0x48,
            0xaf, 0xce, 0xd1, 0x48, 0xa1, 0x44, 0x03, 0x42, 0x00, 0x04, 0x5f, 0x08, 0x14, 0x58, 0x32, 0x7d,
            0x44, 0xed, 0x95, 0x8c, 0x5a, 0x51, 0xb9, 0x7e, 0x98, 0x6f, 0x06, 0x90, 0x48, 0xaa, 0xd7, 0xc8,
            0xed, 0xe4, 0x94, 0x19, 0x6a, 0xa7, 0xa9, 0xec, 0x8f, 0x7f, 0x1a, 0xc4, 0x3b, 0xf2, 0xd9, 0x55,
            0x18, 0x7e, 0x0e, 0x89, 0x9d, 0xd4, 0x09, 0x94, 0x49, 0x5d, 0xbe, 0xbd, 0xae, 0xd9, 0xd5, 0xdc,
            0x02, 0x0d, 0x75, 0x28, 0x19, 0x26, 0x09, 0xed, 0xe3, 0x31,
        ];
        const LEAF_B_PEM: &str = "-----BEGIN CERTIFICATE-----\n\
MIIBvjCCAWSgAwIBAgIUcYZYxMM/gxHbC6t+UK5N3S8ysjowCgYIKoZIzj0EAwIw\n\
HjEcMBoGA1UEAwwTVmliZVNxdWFkIFRlc3QgQ0EgQjAgFw0yNjEyMjYwMTI4MjBa\n\
GA8yMTI2MTIwMjAxMjgyMFowFDESMBAGA1UEAwwJMTI3LjAuMC4xMFkwEwYHKoZI\n\
zj0CAQYIKoZIzj0DAQcDQgAEusyzjpGIAn02qaH+Vp/ZclMf4clfI3Xp+25YCFKC\n\
3IdZLQjWAUOkaBelsKTt4VLU5eMw0BljtPe7sLscFe5j4qOBhzCBhDAMBgNVHRMB\n\
Af8EAjAAMA8GA1UdEQQIMAaHBH8AAAEwDgYDVR0PAQH/BAQDAgeAMBMGA1UdJQQM\n\
MAoGCCsGAQUFBwMBMB0GA1UdDgQWBBQ+MKE9nhkz2ct5ZIg2vNveJQhDxTAfBgNV\n\
HSMEGDAWgBSIKn9CVs1XxbjU2B007wpZGgnq2zAKBggqhkjOPQQDAgNIADBFAiEA\n\
hWrKf0afpRv0O3WZeiAxIa2sFLBMhjxY5KB2Q2ogkCsCIB8SuofN+tCTD8A/k+Re\n\
tc4CZDxS35CwvMkjMtRYZeNt\n\
-----END CERTIFICATE-----\n";
        const LEAF_B_KEY_DER: &[u8] = &[
            0x30, 0x81, 0x87, 0x02, 0x01, 0x00, 0x30, 0x13, 0x06, 0x07, 0x2a, 0x86, 0x48, 0xce, 0x3d, 0x02,
            0x01, 0x06, 0x08, 0x2a, 0x86, 0x48, 0xce, 0x3d, 0x03, 0x01, 0x07, 0x04, 0x6d, 0x30, 0x6b, 0x02,
            0x01, 0x01, 0x04, 0x20, 0x04, 0x59, 0x2f, 0xad, 0xea, 0x75, 0xd1, 0xc5, 0x61, 0x36, 0x86, 0xe7,
            0x97, 0xf4, 0xef, 0x2a, 0x1c, 0xa2, 0xf6, 0xbe, 0x45, 0x4b, 0x4d, 0xcc, 0x81, 0x57, 0x5f, 0xf4,
            0x37, 0x8e, 0x77, 0xce, 0xa1, 0x44, 0x03, 0x42, 0x00, 0x04, 0xba, 0xcc, 0xb3, 0x8e, 0x91, 0x88,
            0x02, 0x7d, 0x36, 0xa9, 0xa1, 0xfe, 0x56, 0x9f, 0xd9, 0x72, 0x53, 0x1f, 0xe1, 0xc9, 0x5f, 0x23,
            0x75, 0xe9, 0xfb, 0x6e, 0x58, 0x08, 0x52, 0x82, 0xdc, 0x87, 0x59, 0x2d, 0x08, 0xd6, 0x01, 0x43,
            0xa4, 0x68, 0x17, 0xa5, 0xb0, 0xa4, 0xed, 0xe1, 0x52, 0xd4, 0xe5, 0xe3, 0x30, 0xd0, 0x19, 0x63,
            0xb4, 0xf7, 0xbb, 0xb0, 0xbb, 0x1c, 0x15, 0xee, 0x63, 0xe2,
        ];

        let _ = rustls::crypto::ring::default_provider().install_default();

        async fn spawn_tls_ok_server(cert_pem: &str, key_der: &[u8]) -> (u16, Arc<AtomicUsize>) {
            let certs: Vec<CertificateDer<'static>> = CertificateDer::pem_slice_iter(cert_pem.as_bytes())
                .map(|c| c.unwrap())
                .collect();
            let key = PrivateKeyDer::Pkcs8(PrivatePkcs8KeyDer::from(key_der.to_vec()));
            let server_cfg = Arc::new(
                rustls::ServerConfig::builder()
                    .with_no_client_auth()
                    .with_single_cert(certs, key)
                    .unwrap(),
            );
            let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
            let port = listener.local_addr().unwrap().port();
            let hits = Arc::new(AtomicUsize::new(0));
            let hits_srv = hits.clone();
            tokio::spawn(async move {
                loop {
                    let Ok((mut tcp, _)) = listener.accept().await else { break };
                    let cfg = server_cfg.clone();
                    let hits_srv = hits_srv.clone();
                    tokio::spawn(async move {
                        let mut conn = rustls::ServerConnection::new(cfg).unwrap();
                        let mut raw = [0u8; 4096];
                        let mut out = Vec::new();
                        let mut app = [0u8; 4096];
                        let mut replied = false;
                        loop {
                            while conn.wants_write() {
                                out.clear();
                                if conn.write_tls(&mut out).is_err() || out.is_empty() {
                                    break;
                                }
                                if tcp.write_all(&out).await.is_err() {
                                    return;
                                }
                            }
                            if replied {
                                return;
                            }
                            let Ok(n) = tcp.read(&mut raw).await else { return };
                            if n == 0 {
                                return;
                            }
                            let mut slice = &raw[..n];
                            while !slice.is_empty() {
                                if conn.read_tls(&mut slice).is_err() || conn.process_new_packets().is_err() {
                                    return;
                                }
                            }
                            if let Ok(m) = std::io::Read::read(&mut conn.reader(), &mut app) {
                                if m > 0 {
                                    hits_srv.fetch_add(1, Ordering::SeqCst);
                                    let _ = std::io::Write::write_all(
                                        &mut conn.writer(),
                                        b"HTTP/1.1 200 OK\r\nContent-Length: 2\r\nConnection: close\r\n\r\nok",
                                    );
                                    conn.send_close_notify();
                                    replied = true;
                                }
                            }
                        }
                    });
                }
            });
            (port, hits)
        }

        let (good_port, good_hits) = spawn_tls_ok_server(LEAF_A_PEM, LEAF_A_KEY_DER).await;
        let (bad_port, bad_hits) = spawn_tls_ok_server(LEAF_B_PEM, LEAF_B_KEY_DER).await;

        let ca_pems = vec![CA_A_PEM.as_bytes().to_vec()];
        let short_client = build_pooled_client(&ca_pems, POOLED_READ_TIMEOUT).unwrap();
        let long_client = build_pooled_client(&ca_pems, POOLED_LONG_READ_TIMEOUT).unwrap();

        // Both clients trust the pinned CA.
        for (label, client) in [("short", &short_client), ("long", &long_client)] {
            let r = client.get(format!("https://127.0.0.1:{}/ok", good_port)).send().await
                .unwrap_or_else(|e| panic!("{label} client should trust pinned CA: {e}"));
            assert_eq!(r.status(), reqwest::StatusCode::OK, "{label}");
            assert_eq!(r.text().await.unwrap(), "ok", "{label}");
        }
        assert_eq!(good_hits.load(Ordering::SeqCst), 2);

        // Both clients refuse a wrong certificate before any HTTP request is sent.
        for (label, client) in [("short", &short_client), ("long", &long_client)] {
            let err = client.get(format!("https://127.0.0.1:{}/ok", bad_port)).send().await.unwrap_err();
            assert!(err.is_connect() || err.is_request(), "{label}: expected TLS/connect error, got {err}");
        }
        assert_eq!(bad_hits.load(Ordering::SeqCst), 0, "wrong certificate must be refused before HTTP write");
    }

    #[tokio::test]
    async fn proven_hyper_unsent_post_retries_once_and_reproves_server_before_sending_token() {
        use tokio::io::{AsyncReadExt, AsyncWriteExt};
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        let port = addr.port();
        let proof_nonces: Arc<Mutex<Vec<String>>> = Arc::new(Mutex::new(Vec::new()));
        let proof_nonces_srv = proof_nonces.clone();
        let post_hits = Arc::new(AtomicUsize::new(0));
        let post_hits_srv = post_hits.clone();
        let token_hits = Arc::new(AtomicUsize::new(0));
        let token_hits_srv = token_hits.clone();
        let fail_second_proof = Arc::new(AtomicBool::new(false));
        let fail_second_proof_srv = fail_second_proof.clone();

        tokio::spawn(async move {
            loop {
                let Ok((mut s, _)) = listener.accept().await else { break };
                let proof_nonces_srv = proof_nonces_srv.clone();
                let post_hits_srv = post_hits_srv.clone();
                let token_hits_srv = token_hits_srv.clone();
                let fail_second_proof_srv = fail_second_proof_srv.clone();
                tokio::spawn(async move {
                    let mut buf = [0u8; 4096];
                    let Ok(n) = s.read(&mut buf).await else { return };
                    let first = String::from_utf8_lossy(&buf[..n]);
                    let Some(after_prefix) = first.strip_prefix("GET /__vibesquad/local-proof?c=") else {
                        let _ = s
                            .write_all(b"HTTP/1.1 200 OK\r\nContent-Length: 2\r\nConnection: close\r\n\r\nok")
                            .await;
                        return;
                    };
                    let nonce = after_prefix.split([' ', '&', '\r', '\n']).next().unwrap_or("").to_string();
                    let proof_num = {
                        let mut v = proof_nonces_srv.lock().unwrap();
                        v.push(nonce.clone());
                        v.len()
                    };
                    let proof: String = if fail_second_proof_srv.load(Ordering::SeqCst) && proof_num >= 2 {
                        "00".repeat(32)
                    } else {
                        local_proof::local_proof(TEST_TOKEN, &nonce, port)
                            .iter()
                            .map(|b| format!("{:02x}", b))
                            .collect()
                    };
                    let body = format!("{{\"proof\":\"{}\",\"port\":{}}}", proof, port);
                    let reply = format!(
                        "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: keep-alive\r\n\r\n{}",
                        body.len(),
                        body
                    );
                    if s.write_all(reply.as_bytes()).await.is_err() {
                        return;
                    }
                    let mut req_buf = Vec::new();
                    loop {
                        let Ok(m) = s.read(&mut buf).await else { return };
                        if m == 0 {
                            return;
                        }
                        req_buf.extend_from_slice(&buf[..m]);
                        if req_buf.windows(4).any(|w| w == b"\r\n\r\n") {
                            break;
                        }
                    }
                    let head = String::from_utf8_lossy(&req_buf).to_ascii_lowercase();
                    if head.contains(&format!("{}: {}", LOCAL_TOKEN_HEADER, TEST_TOKEN)) {
                        token_hits_srv.fetch_add(1, Ordering::SeqCst);
                    }
                    post_hits_srv.fetch_add(1, Ordering::SeqCst);
                    let _ = s
                        .write_all(b"HTTP/1.1 200 OK\r\nContent-Length: 2\r\nConnection: close\r\n\r\nok")
                        .await;
                });
            }
        });

        let state = local_token_state(&addr.to_string());
        state.config.write().unwrap().server_mode = "local".into();
        // 1. Force hyper's conn task to drop before try_send_request on attempt 1 -> unsent POST recovered -> retried once, re-proved with a fresh nonce.
        state.test_drop_hyper_conn_once.store(true, Ordering::SeqCst);
        let req = Request::builder()
            .method("POST")
            .uri("/api/mutate")
            .body(Body::from("{\"x\":1}"))
            .unwrap();
        let resp = proxy_http_handler(State(state.clone()), req).await;
        assert_eq!(resp.status(), StatusCode::OK, "unsent POST must retry once and succeed");
        assert_eq!(post_hits.load(Ordering::SeqCst), 1, "POST must arrive on the server exactly once");
        assert_eq!(token_hits.load(Ordering::SeqCst), 1, "token must be sent on the proven retry socket");
        {
            let nonces = proof_nonces.lock().unwrap();
            assert_eq!(nonces.len(), 2, "retry must re-prove the server before sending the token: {nonces:?}");
            assert_ne!(nonces[0], nonces[1], "each proof challenge must use a fresh nonce");
        }

        // 2. If the retry hits a listener that fails the proof check, fail closed and never send the token.
        proof_nonces.lock().unwrap().clear();
        post_hits.store(0, Ordering::SeqCst);
        token_hits.store(0, Ordering::SeqCst);
        fail_second_proof.store(true, Ordering::SeqCst);
        state.test_drop_hyper_conn_once.store(true, Ordering::SeqCst);
        let req = Request::builder()
            .method("POST")
            .uri("/api/mutate")
            .body(Body::from("{\"x\":2}"))
            .unwrap();
        let resp = proxy_http_handler(State(state.clone()), req).await;
        assert_eq!(resp.status(), StatusCode::BAD_GATEWAY, "failed proof on retry must fail closed");
        assert_eq!(proof_nonces.lock().unwrap().len(), 2, "both attempts must have challenged the listener");
        assert_eq!(post_hits.load(Ordering::SeqCst), 0, "POST must not be sent after failed proof");
        assert_eq!(token_hits.load(Ordering::SeqCst), 0, "token must never be sent after failed proof");

        let _ = fs::remove_file(&state.local_token_file);
        let _ = fs::remove_dir_all(state.pid_path.parent().unwrap());
    }

    #[test]
    fn pages_guard_against_reload_loops() {
        let cfg = DesktopConfig::default();
        for html in [ui_pages::render_reconnecting_page(&cfg, ""), ui_pages::render_unreachable_page(&cfg, "")] {
            assert!(html.contains("vs.reconnect.reloads") && html.contains("MAX_RELOADS = 3"));
        }
        let r = ui_pages::render_reconnecting_page(&cfg, "");
        assert!(!r.contains("
    checkNow();
"), "no immediate check on load");
        assert!(ui_pages::desktop_bridge_script("", "").contains("removeItem('vs.reconnect.reloads')"));
    }

    #[test]
    fn restore_path_covers_chat_squad_page_and_squads_home() {
        // Chat, squad page and Squads Home are all query routes; each round-trips exactly.
        for route in ["/?team=vibesquad&agent=abc-123", "/?team=vibesquad", "/?view=squads", "/?team=vibesquad&view=squads#x"] {
            assert_eq!(ui_pages::restore_path(route, ""), route);
        }
        // Nothing saved: plain root (the app's own default), legacy hash still honoured.
        assert_eq!(ui_pages::restore_path("", ""), "/");
        assert_eq!(ui_pages::restore_path("", "#/chat/1"), "/#/chat/1");
        // Unsafe routes are rejected.
        assert_eq!(ui_pages::restore_path("//evil.example/x", ""), "/");
        assert_eq!(ui_pages::restore_path("/\\evil.example", ""), "/");
        assert_eq!(ui_pages::restore_path("/__desktop/setup", ""), "/");
    }

    #[test]
    fn bridge_restores_saved_route_and_saves_on_history_changes() {
        let js = ui_pages::desktop_bridge_script("", "/?team=t&agent=a");
        assert!(js.contains(r#"const savedRoute = "/?team=t&agent=a";"#));
        assert!(js.contains("history[fn]") && js.contains("popstate"));
        assert!(js.contains("route: window.location.pathname"));
    }

    #[test]
    fn buddy_running_to_idle_emits_finished_toast() {
        let state = make_test_state();
        // Seed with a Buddy agent in running state
        let seed = r#"{"entries":[{"agent":{"id":"a1","title":"BRAINSTORM · MyLane","status":"running","labels":{"role":"brainstorm","lane":"deploy","team":"vibesquad"},"lastMessage":"Here is my analysis of the issue."}}]}"#;
        inspect_ws_frame(&state, seed);
        let tracker = state.tracker.lock().unwrap();
        assert!(tracker.running_agents.contains("a1"));
        assert!(tracker.seeded);
        drop(tracker);

        // Transition to idle (non-seed)
        let update = r#"{"agent":{"id":"a1","title":"BRAINSTORM · MyLane","status":"idle","updatedAt":"2026-11-01T10:00:00Z","labels":{"role":"brainstorm","lane":"deploy","team":"vibesquad"},"lastMessage":"Here is my analysis of the issue."}}"#;
        inspect_ws_frame(&state, update);
        let tracker = state.tracker.lock().unwrap();
        assert!(!tracker.running_agents.contains("a1"));
        assert!(tracker.finished_dedupe.iter().any(|k| k.starts_with("a1::finished:")));
        drop(tracker);

        // Repeat idle should NOT add another dedupe entry (already deduped)
        let tracker = state.tracker.lock().unwrap();
        let count = tracker.finished_dedupe.iter().filter(|k| k.starts_with("a1::finished:")).count();
        assert_eq!(count, 1);
    }

    #[test]
    fn lead_running_to_idle_emits_finished_toast() {
        let state = make_test_state();
        // Seed with a Lead agent in running state
        let seed = r#"{"entries":[{"agent":{"id":"lead1","title":"★ LEAD","status":"running","labels":{"role":"lead","lane":"core","team":"vibesquad"},"lastMessage":"Dispatched worker."}}]}"#;
        inspect_ws_frame(&state, seed);

        // Transition to idle
        let update = r#"{"agent":{"id":"lead1","title":"★ LEAD","status":"idle","updatedAt":"2026-11-01T11:00:00Z","labels":{"role":"lead","lane":"core","team":"vibesquad"},"lastMessage":"Dispatched worker."}}"#;
        inspect_ws_frame(&state, update);
        let tracker = state.tracker.lock().unwrap();
        assert!(tracker.finished_dedupe.iter().any(|k| k.starts_with("lead1::finished:")));
    }

    #[test]
    fn worker_running_to_idle_does_not_emit_finished_toast() {
        let state = make_test_state();
        let seed = r#"{"entries":[{"agent":{"id":"w1","title":"Worker","status":"running","labels":{"role":"worker","lane":"deploy"}}}]}"#;
        inspect_ws_frame(&state, seed);

        let update = r#"{"agent":{"id":"w1","title":"Worker","status":"idle","updatedAt":"2026-11-01T12:00:00Z","labels":{"role":"worker","lane":"deploy"}}}"#;
        inspect_ws_frame(&state, update);
        let tracker = state.tracker.lock().unwrap();
        assert!(!tracker.finished_dedupe.iter().any(|k| k.starts_with("w1::finished:")));
    }

    #[test]
    fn seed_does_not_emit_finished_toast() {
        let state = make_test_state();
        // The initial seed has agents going from unknown -> idle, should NOT trigger finished toast
        let seed = r#"{"entries":[{"agent":{"id":"b1","title":"BRAINSTORM","status":"idle","updatedAt":"2026-11-01T08:00:00Z","labels":{"role":"brainstorm","lane":"deploy"},"lastMessage":"Done."}}]}"#;
        inspect_ws_frame(&state, seed);
        let tracker = state.tracker.lock().unwrap();
        assert!(tracker.finished_dedupe.is_empty());
    }

    #[test]
    fn strip_bom_handles_utf8_bom_and_preserves_corrupt_config() {
        assert_eq!(strip_bom("\u{feff}{\"updateChannel\":\"beta\"}"), "{\"updateChannel\":\"beta\"}");
        assert_eq!(strip_bom_bytes(&[0xEF, 0xBB, 0xBF, b'{', b'}']), b"{}");

        let tmp = std::env::temp_dir().join(format!("vs-bom-test-{}", std::process::id()));
        let _ = fs::remove_dir_all(&tmp);
        fs::create_dir_all(&tmp).unwrap();
        std::env::set_var("VIBESQUAD_DESKTOP_CONFIG_DIR", &tmp);

        let cfg_path = tmp.join("desktop-config.json");
        // Write UTF-8 BOM + valid JSON
        let mut bom_bytes = vec![0xEF, 0xBB, 0xBF];
        bom_bytes.extend_from_slice(b"{\n  \"serverMode\": \"local\",\n  \"updateChannel\": \"beta\"\n}");
        fs::write(&cfg_path, &bom_bytes).unwrap();

        let loaded = load_config();
        assert_eq!(loaded.server_mode, "local");
        assert_eq!(loaded.update_channel, "beta");
        assert!(get_config_warning().is_none());

        // File on disk should have had its BOM scrubbed
        let rewritten = fs::read(&cfg_path).unwrap();
        assert!(!rewritten.starts_with(&[0xEF, 0xBB, 0xBF]));

        // Corrupt JSON should record a warning and NEVER overwrite the file on disk
        let corrupt = b"{broken json";
        fs::write(&cfg_path, corrupt).unwrap();
        let fallback = load_config();
        assert_eq!(fallback.update_channel, "stable");
        assert!(get_config_warning().unwrap_or_default().contains("Invalid JSON in desktop-config.json"));
        assert_eq!(fs::read(&cfg_path).unwrap(), corrupt);

        let _ = fs::remove_dir_all(&tmp);
    }

    #[test]
    fn migrate_legacy_server_mode_maps_relay_and_unknown_to_local() {
        let mut cfg = DesktopConfig::default();
        cfg.server_mode = "relay".to_string();
        cfg.server_host = "127.0.0.1:4180".to_string();
        assert!(migrate_legacy_server_mode(&mut cfg));
        assert_eq!(cfg.server_mode, "local");
        assert_eq!(cfg.server_host, default_server_host());

        let mut cfg = DesktopConfig::default();
        cfg.server_mode = "something-else".to_string();
        assert!(migrate_legacy_server_mode(&mut cfg));
        assert_eq!(cfg.server_mode, "local");
        assert_eq!(cfg.server_host, default_server_host());

        let mut cfg = DesktopConfig::default();
        cfg.server_mode = "local".to_string();
        assert!(!migrate_legacy_server_mode(&mut cfg));

        let mut cfg = DesktopConfig::default();
        cfg.server_mode = "remote".to_string();
        assert!(!migrate_legacy_server_mode(&mut cfg));

        let mut cfg = DesktopConfig::default();
        cfg.server_mode = String::new();
        assert!(!migrate_legacy_server_mode(&mut cfg));
    }

    #[test]
    fn local_request_guard_policy() {
        let port = 4189usize;
        let hdrs = |pairs: &[(&str, &str)]| {
            let mut h = HeaderMap::new();
            for (k, v) in pairs {
                h.insert(HeaderName::from_bytes(k.as_bytes()).unwrap(), HeaderValue::from_str(v).unwrap());
            }
            h
        };
        let host = ("host", "127.0.0.1:4189");
        // Allowed: every app origin, top-level/programmatic navigation, same-origin fetch, no Origin at all.
        for origin in allowed_local_origins(port) {
            assert_eq!(check_local_request(&hdrs(&[host, ("origin", &origin), ("sec-fetch-site", "cross-site")]), port), Ok(()), "{origin}");
        }
        assert_eq!(check_local_request(&hdrs(&[host]), port), Ok(()));
        assert_eq!(check_local_request(&hdrs(&[("host", "localhost:4189")]), port), Ok(()));
        assert_eq!(check_local_request(&hdrs(&[host, ("sec-fetch-site", "none")]), port), Ok(()));
        assert_eq!(check_local_request(&hdrs(&[host, ("sec-fetch-site", "same-origin")]), port), Ok(()));
        assert_eq!(check_local_request(&hdrs(&[host, ("sec-fetch-site", "cross-site"), ("referer", "http://localhost:4189/x")]), port), Ok(()));
        // Refused: foreign/null Origin, foreign Host, cross-site or same-site without an app Origin/Referer.
        for origin in ["https://evil.example", "null", "http://127.0.0.1:4180", "http://127.0.0.1:41890"] {
            assert!(check_local_request(&hdrs(&[host, ("origin", origin), ("sec-fetch-site", "same-origin")]), port).is_err(), "{origin}");
        }
        assert!(check_local_request(&hdrs(&[("host", "evil.example:4189")]), port).is_err());
        assert!(check_local_request(&hdrs(&[]), port).is_err());
        assert!(check_local_request(&hdrs(&[host, ("sec-fetch-site", "cross-site")]), port).is_err());
        assert!(check_local_request(&hdrs(&[host, ("sec-fetch-site", "same-site")]), port).is_err());
        assert!(check_local_request(&hdrs(&[host, ("sec-fetch-site", "cross-site"), ("referer", "https://evil.example/")]), port).is_err());
        // Host/Origin compare case-insensitively (still exact otherwise).
        assert_eq!(check_local_request(&hdrs(&[("host", "LOCALHOST:4189"), ("origin", "HTTP://127.0.0.1:4189")]), port), Ok(()));
        assert!(check_local_request(&hdrs(&[host, ("origin", "HTTP://EVIL.example")]), port).is_err());
        // Duplicate Host / Origin / Sec-Fetch-Site / Referer are refused, even when the first value is allowed.
        for (name, good, bad) in [
            ("host", "127.0.0.1:4189", "evil.example:4189"),
            ("origin", "http://127.0.0.1:4189", "https://evil.example"),
            ("sec-fetch-site", "same-origin", "cross-site"),
            ("referer", "http://127.0.0.1:4189/", "https://evil.example/"),
        ] {
            let mut h = if name == "host" { HeaderMap::new() } else { hdrs(&[host]) };
            h.append(HeaderName::from_bytes(name.as_bytes()).unwrap(), HeaderValue::from_str(good).unwrap());
            h.append(HeaderName::from_bytes(name.as_bytes()).unwrap(), HeaderValue::from_str(bad).unwrap());
            assert_eq!(check_local_request(&h, port), Err("duplicate header"), "{name}");
        }
    }

    #[tokio::test]
    async fn guard_blocks_cross_site_requests_before_the_token_is_attached() {
        use std::sync::atomic::AtomicUsize as Counter;
        // Upstream counts hits and echoes the cookie, so a blocked request provably never left the proxy.
        let hits = Arc::new(Counter::new(0));
        let hits_up = hits.clone();
        let upstream = Router::new().fallback(move |headers: HeaderMap| {
            let hits = hits_up.clone();
            async move {
                hits.fetch_add(1, Ordering::SeqCst);
                headers.get("cookie").and_then(|v| v.to_str().ok()).unwrap_or("").to_string()
            }
        });
        let state = direct_state(&spawn_upstream(upstream).await);
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let port = listener.local_addr().unwrap().port();
        state.local_port.store(port as usize, Ordering::SeqCst);
        let app = build_router(state.clone());
        tokio::spawn(async move { axum::serve(listener, app).await.unwrap() });
        let client = reqwest::Client::new();
        let base = format!("http://127.0.0.1:{}", port);
        let send = |method: reqwest::Method, path: &str, hdrs: Vec<(&'static str, String)>| {
            let mut b = client.request(method, format!("{}{}", base, path));
            for (k, v) in hdrs { b = b.header(k, v); }
            b.send()
        };

        for path in ["/api/teams", "/__vibesquad/x", "/__vibesquad/providers", "/__desktop/status"] {
            for hdrs in [
                vec![("origin", "https://evil.example".to_string())],
                vec![("origin", "null".to_string())],
                vec![("sec-fetch-site", "cross-site".to_string())],
                vec![("host", "evil.example".to_string())],
            ] {
                let resp = send(reqwest::Method::POST, path, hdrs.clone()).await.unwrap();
                assert_eq!(resp.status(), reqwest::StatusCode::FORBIDDEN, "{path} {hdrs:?}");
            }
        }
        assert_eq!(hits.load(Ordering::SeqCst), 0, "a blocked request reached the upstream");

        // The real app still goes through, with the token attached.
        for hdrs in [
            vec![],
            vec![("origin", base.clone()), ("sec-fetch-site", "same-origin".to_string())],
            vec![("origin", "http://tauri.localhost".to_string()), ("sec-fetch-site", "cross-site".to_string())],
            vec![("sec-fetch-site", "none".to_string())],
        ] {
            let resp = send(reqwest::Method::POST, "/api/teams", hdrs.clone()).await.unwrap();
            assert_eq!(resp.status(), reqwest::StatusCode::OK, "{hdrs:?}");
            assert!(resp.text().await.unwrap().contains("vs_device=t"), "{hdrs:?}");
        }
        assert_eq!(hits.load(Ordering::SeqCst), 4);
    }

    #[test]
    fn is_local_host_is_an_exact_match() {
        for h in ["localhost", "localhost:4180", "127.0.0.1", "127.0.0.1:4180", "http://127.0.0.1:4180/x", "[::1]", "[::1]:4180", "LOCALHOST:1"] {
            assert!(is_local_host(h), "{h}");
        }
        for h in ["localhost.evil.com", "localhost.evil.com:4180", "127.0.0.1.nip.io", "127.0.0.1.nip.io:4180", "127.0.0.10:4180", "[::1].evil", "[::1]:x", "localhost:4180:1", "evil.com", "10.0.0.5:4180"] {
            assert!(!is_local_host(h), "{h}");
        }
    }

    #[test]
    fn local_token_file_must_be_64_lowercase_hex() {
        let dir = std::env::temp_dir().join(format!("vs-desktop-token-{}", std::process::id()));
        fs::create_dir_all(&dir).unwrap();
        let f = dir.join("local-token");
        assert_eq!(read_local_token(&f), None);
        let good = "ab".repeat(32);
        fs::write(&f, format!("\u{feff}{}\n", good)).unwrap();
        assert_eq!(read_local_token(&f).as_deref(), Some(good.as_str()));
        for bad in ["AB".repeat(32), "ab".repeat(31), "zz".repeat(32)] {
            fs::write(&f, bad).unwrap();
            assert_eq!(read_local_token(&f), None);
        }
        let _ = fs::remove_dir_all(&dir);
        assert_eq!(random_hex_key().len(), 64);
        assert_ne!(random_hex_key(), random_hex_key());
        assert_eq!(strip_local_cookies("a=1; vs_desktop=x; vs_local=y;vs_device=z"), "a=1; vs_device=z");
    }

    #[tokio::test]
    async fn desktop_key_gates_the_proxy_and_the_local_token_is_attached() {
        use std::sync::atomic::AtomicUsize as Counter;
        // Upstream echoes the token header and cookie it received.
        let hits = Arc::new(Counter::new(0));
        let hits_up = hits.clone();
        let token = "cd".repeat(32);
        // The upstream answers the loopback proof with the token (X1 prove-local): without that the proxy never
        // sends the header (a_rogue_listener_never_sees_the_token_... covers that side).
        let up_listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let up_port = up_listener.local_addr().unwrap().port();
        let proof_token = token.clone();
        let upstream = Router::new()
            .route(
                "/__vibesquad/local-proof",
                get(move |q: axum::extract::Query<HashMap<String, String>>| {
                    let proof_token = proof_token.clone();
                    async move {
                        let nonce = q.get("c").cloned().unwrap_or_default();
                        let proof: String = local_proof::local_proof(&proof_token, &nonce, up_port).iter().map(|b| format!("{:02x}", b)).collect();
                        Json(json!({ "proof": proof, "port": up_port }))
                    }
                }),
            )
            .fallback(move |headers: HeaderMap| {
            let hits = hits_up.clone();
            async move {
                hits.fetch_add(1, Ordering::SeqCst);
                let h = |n: &str| headers.get(n).and_then(|v| v.to_str().ok()).unwrap_or("").to_string();
                format!("token={} cookie={}", h(LOCAL_TOKEN_HEADER), h("cookie"))
            }
        });
        tokio::spawn(async move { axum::serve(up_listener, upstream).await.unwrap() });
        let upstream_host = format!("127.0.0.1:{}", up_port);
        let dir = std::env::temp_dir().join(format!("vs-desktop-gate-{}", std::process::id()));
        fs::create_dir_all(&dir).unwrap();
        fs::write(dir.join("local-token"), &token).unwrap();
        let state = {
            let base = make_test_state();
            let st = SharedAppState {
                config: RwLock::new(DesktopConfig { server_mode: "direct".into(), server_host: upstream_host.clone(), ..DesktopConfig::default() }),
                active_upstream: RwLock::new(None),
                setup_mode: AtomicBool::new(false),
                quitting: AtomicBool::new(false),
                needs_count: AtomicUsize::new(0),
                local_port: AtomicUsize::new(0),
                http_client: RwLock::new(base.client()),
                http_client_long: RwLock::new(base.long_client()),
                pooled_read_timeout: base.pooled_read_timeout,
                ws_tls_connector: RwLock::new(base.ws_connector()),
                app_handle: RwLock::new(None),
                tray_needs_item: RwLock::new(None),
        tray_login_item: RwLock::new(None),
                tracker: Mutex::new(AgentAlertTracker::default()),
                updater: Mutex::new(updater::UpdaterState::default()),
                managed_server: Mutex::new(None),
        managed_spawned_at: Mutex::new(None),
        ensure_lock: tokio::sync::Mutex::new(()),
        pid_path: std::env::temp_dir().join("vs-test-pid-other").join("server.pid"),
                last_notified_agent_id: RwLock::new(None),
                desktop_key: random_hex_key(),
                require_desktop_key: AtomicBool::new(true),
                local_token_file: dir.join("local-token"),
                test_drop_hyper_conn_once: AtomicBool::new(false),
            };
            Arc::new(st)
        };
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let port = listener.local_addr().unwrap().port();
        state.local_port.store(port as usize, Ordering::SeqCst);
        let app = build_router(state.clone());
        tokio::spawn(async move { axum::serve(listener, app).await.unwrap() });
        let client = reqwest::Client::builder().redirect(reqwest::redirect::Policy::none()).build().unwrap();
        let base = format!("http://127.0.0.1:{}", port);

        // No cookie (any local process): refused before anything is attached, /__desktop/* included.
        for path in ["/api/teams", "/__vibesquad/x", "/__desktop/status", "/"] {
            let r = client.post(format!("{}{}", base, path)).send().await.unwrap();
            assert_eq!(r.status(), reqwest::StatusCode::FORBIDDEN, "{path}");
        }
        let wrong = format!("{}=nope", DESKTOP_COOKIE);
        assert_eq!(client.get(format!("{}/api/teams", base)).header("cookie", wrong).send().await.unwrap().status(), reqwest::StatusCode::FORBIDDEN);
        assert_eq!(hits.load(Ordering::SeqCst), 0);

        // Boot: a wrong key sets nothing; the right one sets the cookie and redirects to a same-origin path only.
        let bad = client.get(format!("{}/__desktop/boot?k=nope", base)).send().await.unwrap();
        assert_eq!(bad.status(), reqwest::StatusCode::FORBIDDEN);
        assert!(bad.headers().get("set-cookie").is_none());
        let boot = client.get(format!("{}/__desktop/boot?k={}&next=%2F%3Fteam%3Defi", base, state.desktop_key)).send().await.unwrap();
        assert_eq!(boot.status(), reqwest::StatusCode::FOUND);
        assert_eq!(boot.headers().get("location").unwrap(), "/?team=efi");
        let set_cookie = boot.headers().get("set-cookie").unwrap().to_str().unwrap().to_string();
        assert!(set_cookie.starts_with(&format!("{}={};", DESKTOP_COOKIE, state.desktop_key)), "{set_cookie}");
        assert!(set_cookie.contains("HttpOnly") && set_cookie.contains("SameSite=Strict"), "{set_cookie}");
        for next in ["%2F%2Fevil.example", "https%3A%2F%2Fevil.example", "%2F%5Cevil.example"] {
            let r = client.get(format!("{}/__desktop/boot?k={}&next={}", base, state.desktop_key, next)).send().await.unwrap();
            assert_eq!(r.headers().get("location").unwrap(), "/", "{next}");
        }

        // With the cookie: proxied, local token attached, machine-only cookies never forwarded.
        let cookie = format!("{}={}; vs_local=abc; other=1", DESKTOP_COOKIE, state.desktop_key);
        let r = client
            .post(format!("{}/api/teams", base))
            .header("cookie", cookie)
            .header(LOCAL_TOKEN_HEADER, "spoofed")
            .send()
            .await
            .unwrap();
        assert_eq!(r.status(), reqwest::StatusCode::OK);
        assert_eq!(r.text().await.unwrap(), format!("token={} cookie=other=1", token));
        assert_eq!(hits.load(Ordering::SeqCst), 1);

        // Headless (desktop key off): reachable without the cookie, so it carries no local token.
        state.require_desktop_key.store(false, Ordering::SeqCst);
        let r = client.post(format!("{}/api/teams", base)).send().await.unwrap();
        assert_eq!(r.text().await.unwrap(), "token= cookie=");
        let _ = fs::remove_dir_all(&dir);
    }

    #[tokio::test]
    async fn ws_proxy_echoes_and_forwards_subprotocol_and_mode_routes_render_first_time_screen() {
        use axum::routing::get;

        let upstream = Router::new().route(
            "/ws",
            get(|ws: WebSocketUpgrade, req: Request| async move {
                let protos = extract_ws_protocols(req.headers());
                let chosen = protos.first().cloned().unwrap_or_default();
                let mut ws = ws;
                if !protos.is_empty() {
                    ws = ws.protocols(protos);
                }
                ws.on_upgrade(move |mut socket| async move {
                    let _ = socket.send(AxumWsMessage::Text(format!("proto={}", chosen))).await;
                })
            }),
        );
        let upstream_host = spawn_upstream(upstream).await;
        let state = direct_state(&upstream_host);
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let port = listener.local_addr().unwrap().port();
        state.local_port.store(port as usize, Ordering::SeqCst);
        let app = build_router(state.clone());
        tokio::spawn(async move { axum::serve(listener, app).await.unwrap() });

        // 1. WebSocket upgrade with Sec-WebSocket-Protocol: vs.bearer.secret123
        let ws_url = format!("ws://127.0.0.1:{}/ws", port);
        let mut ws_req = ws_url.into_client_request().unwrap();
        ws_req
            .headers_mut()
            .insert("Sec-WebSocket-Protocol", HeaderValue::from_static("vs.bearer.secret123"));
        let (mut ws_stream, ws_resp) = connect_async_tls_with_config(ws_req, None, false, None)
            .await
            .unwrap();
        assert_eq!(
            ws_resp
                .headers()
                .get("sec-websocket-protocol")
                .and_then(|v| v.to_str().ok()),
            Some("vs.bearer.secret123")
        );
        if let Some(Ok(TungMessage::Text(msg))) = ws_stream.next().await {
            assert_eq!(msg.as_str(), "proto=vs.bearer.secret123");
        } else {
            panic!("expected text frame from upstream ws");
        }

        // 2. /__desktop/mode, /__desktop/setup?mode=choice, and /?first-run=1 render the mode choice page
        let client = reqwest::Client::new();
        for path in ["/__desktop/mode", "/__desktop/setup?mode=choice", "/?first-run=1"] {
            state.setup_mode.store(true, Ordering::SeqCst);
            let resp = client
                .get(format!("http://127.0.0.1:{}{}", port, path))
                .header("accept", "text/html")
                .send()
                .await
                .unwrap();
            assert_eq!(resp.status(), reqwest::StatusCode::OK, "{path}");
            let html = resp.text().await.unwrap();
            assert!(html.contains("data-testid=\"desktop-mode-choice\""), "{path}");
            assert!(!state.setup_mode.load(Ordering::SeqCst), "{path}");
        }

        // 3. Reconnecting, Unreachable, Mode Choice, and Pair pages all expose /__desktop/mode and Check for Updates
        let cfg = DesktopConfig::default();
        let mode_html = ui_pages::render_mode_choice_page(&cfg, None);
        let reconnect_html = ui_pages::render_reconnecting_page(&cfg, "");
        let unreachable_html = ui_pages::render_unreachable_page(&cfg, "");
        let pair_html = ui_pages::render_pair_page(&cfg, None);
        assert!(reconnect_html.contains("href=\"/__desktop/mode\""));
        assert!(reconnect_html.contains(".actions { display:flex;"));
        assert!(unreachable_html.contains("href=\"/__desktop/mode\""));
        assert!(pair_html.contains("data-testid=\"back-to-mode-choice\""));
        assert!(!pair_html.contains("id=\"serverHost\"\n          name=\"serverHost\"\n          value=\"\"\n          placeholder=\"server-ip:4180 or meshnet-host:4180\"\n          autocomplete=\"off\"\n          spellcheck=\"false\"\n          required"));
        for html in [&mode_html, &pair_html, &unreachable_html, &reconnect_html] {
            assert!(html.contains("data-testid=\"desktop-check-update-btn\""), "missing desktop-check-update-btn");
        }
    }
}

/// idea-525: desktop pairing verifies the fetched CA against the pairing fingerprint, like Android's VsTrust.pin.
/// Fixtures: throwaway self-signed P-256 certs made with openssl; the fingerprints were computed independently with
/// `openssl x509 -outform DER | sha256sum`, not by the code under test.
#[cfg(test)]
mod ca_pin_tests {
    use super::*;

    const CA_PEM: &str = "-----BEGIN CERTIFICATE-----
MIIBoTCCAUegAwIBAgIUEhyTcAThKyaEOiMse1vLdUiY6NowCgYIKoZIzj0EAwIw
JTEjMCEGA1UEAwwaVmliZVNxdWFkIFRlc3QgQ0EgaWRlYS01MjUwIBcNMjYxMTIz
MjE1MTU4WhgPMjEyNjEwMzAyMTUxNThaMCUxIzAhBgNVBAMMGlZpYmVTcXVhZCBU
ZXN0IENBIGlkZWEtNTI1MFkwEwYHKoZIzj0CAQYIKoZIzj0DAQcDQgAEURHvnJp3
6dCiM2ueg3QktpHYdLRUQpYvIV18t8C9+SsV2UVMZBaOzOhGwSA7lRNcS9hmbtX3
RQ3l5DSRrfeKC6NTMFEwHQYDVR0OBBYEFPCRA/T9get5PEGl5X9ROsFoIdJPMB8G
A1UdIwQYMBaAFPCRA/T9get5PEGl5X9ROsFoIdJPMA8GA1UdEwEB/wQFMAMBAf8w
CgYIKoZIzj0EAwIDSAAwRQIgT3LUcwLOTAMLzmjeQRiYUKT4/mh+4AlM4hCIXs1p
8AQCIQDgVOhla8iHlYrWNL2y3umbk38tXx1iKfNyoo8MunaP2g==
-----END CERTIFICATE-----
";
    const CA_FP: &str = "1fde58a3eda467f9e457288330a67eb68f00a1a2c82fa3ef1df1f31dd95bf3d3";

    const ATTACKER_PEM: &str = "-----BEGIN CERTIFICATE-----
MIIBhDCCASmgAwIBAgIUdDOn7tAtM6lajODEzP6QTPokBtowCgYIKoZIzj0EAwIw
FjEUMBIGA1UEAwwLQXR0YWNrZXIgQ0EwIBcNMjYxMTIzMjE1MTU4WhgPMjEyNjEw
MzAyMTUxNThaMBYxFDASBgNVBAMMC0F0dGFja2VyIENBMFkwEwYHKoZIzj0CAQYI
KoZIzj0DAQcDQgAENIpzK9VJyDF0ou/UJp3Ndw7FBCb6P2jQbl4s8FIRlqhswwbW
LKy7Ysgk2hXalfX2Y8jz6jDXrLAXrWpLPqjlXKNTMFEwHQYDVR0OBBYEFP4jMGKP
wh8p1nC3zkmILR+aVIh5MB8GA1UdIwQYMBaAFP4jMGKPwh8p1nC3zkmILR+aVIh5
MA8GA1UdEwEB/wQFMAMBAf8wCgYIKoZIzj0EAwIDSQAwRgIhANgqaoNNydLbk4hG
RQxrhPZv/63EXw/CHBb7PHzh17nBAiEA9+ZN0sfdH3Hyfg8BEDsmjW6ysrLbg1Ae
nG0dzSgf1FU=
-----END CERTIFICATE-----
";
    const ATTACKER_FP: &str = "d2ee6d2ce78ab1234ec27548eb207e9b951cfc4a338b973e4060c2f5fc6cc795";

    fn colon_upper(hex: &str) -> String {
        hex.as_bytes()
            .chunks(2)
            .map(|p| std::str::from_utf8(p).unwrap().to_ascii_uppercase())
            .collect::<Vec<_>>()
            .join(":")
    }

    #[test]
    fn matching_fingerprint_passes_in_every_accepted_form() {
        let der = verify_ca_pem(CA_PEM.as_bytes(), Some(CA_FP)).expect("full lowercase fp");
        assert_eq!(sha256_hex(&der), CA_FP);
        // The server's caFingerprint().full form (AB:CD:…) and the dialog's 8-byte short prefix.
        assert!(verify_ca_pem(CA_PEM.as_bytes(), Some(colon_upper(CA_FP).as_str())).is_ok());
        assert!(verify_ca_pem(CA_PEM.as_bytes(), Some(&CA_FP[..16])).is_ok());
        assert!(verify_ca_pem(CA_PEM.as_bytes(), Some(colon_upper(&CA_FP[..16]).as_str())).is_ok());
    }

    #[test]
    fn mismatched_fingerprint_is_refused() {
        // A network attacker substitutes their own CA for the PC's.
        assert_eq!(verify_ca_pem(ATTACKER_PEM.as_bytes(), Some(CA_FP)), Err(CaPinError::Mismatch));
        assert_eq!(verify_ca_pem(CA_PEM.as_bytes(), Some(ATTACKER_FP)), Err(CaPinError::Mismatch));
        // One flipped hex digit, at the start and at the end.
        let mut first = CA_FP.to_string();
        first.replace_range(0..1, "0");
        assert_eq!(verify_ca_pem(CA_PEM.as_bytes(), Some(first.as_str())), Err(CaPinError::Mismatch));
        let mut last = CA_FP.to_string();
        last.replace_range(63..64, "4");
        assert_eq!(verify_ca_pem(CA_PEM.as_bytes(), Some(last.as_str())), Err(CaPinError::Mismatch));
    }

    #[test]
    fn missing_fingerprint_is_refused_by_the_verifier() {
        assert_eq!(verify_ca_pem(CA_PEM.as_bytes(), None), Err(CaPinError::Missing));
        assert_eq!(normalize_ca_fp(""), None);
    }

    #[test]
    fn remote_pairing_without_a_fingerprint_is_refused_up_front() {
        // idea-525 lead decision (a): no trust on first use. Empty / whitespace-only is refused with the
        // where-to-find-it message, before any fetch, trusted-cas write, or code send.
        for missing in ["", "   ", "\t\n"] {
            let err = require_pair_fp(missing).unwrap_err();
            assert_eq!(err, PAIR_FP_MISSING_ERR, "{missing:?}");
            assert!(err.contains("Pair a device"), "message must say where the fingerprint is");
        }
        for bad in ["zz11223344556677", &CA_FP[..15]] {
            assert_eq!(require_pair_fp(bad), Err(PAIR_FP_INVALID_ERR), "{bad:?}");
        }
        assert_eq!(require_pair_fp(&colon_upper(CA_FP)).as_deref(), Ok(CA_FP));
        assert_eq!(require_pair_fp(&CA_FP[..16]).as_deref(), Ok(&CA_FP[..16]));
    }

    #[tokio::test]
    async fn fetch_and_pin_refuses_a_missing_fingerprint_before_any_request() {
        // Unroutable TEST-NET-1 host: if the guard didn't run first this would be a network error (Unreachable).
        let state = super::tests::make_test_state();
        for (fp, want) in [("", CaPinError::Missing), ("  ", CaPinError::Missing), ("nothex", CaPinError::InvalidFingerprint)] {
            match fetch_and_pin_remote_ca(&state, "192.0.2.1:4180", fp).await {
                Err(CaFetchError::Pin(got)) => assert_eq!(got, want, "{fp:?}"),
                other => panic!("{fp:?}: expected Pin({want:?}), got {other:?}"),
            }
        }
    }

    #[test]
    fn pair_failure_reports_mismatch_then_bad_ca_then_connection_error() {
        let (st, msg) = pair_failure(Some("10.0.0.5:4180"), Some("x"), "later: refused");
        assert_eq!(st, StatusCode::FORBIDDEN);
        assert!(msg.contains("Security check failed") && msg.contains("10.0.0.5:4180"));
        // M3: a malformed /ca.crt on the first host is not overwritten by a fallback host's connection error.
        let (st, msg) = pair_failure(None, Some("10.0.0.5:4180 served a /ca.crt that is not a single valid certificate"), "192.168.1.2:4180: connection refused");
        assert_eq!(st, StatusCode::BAD_GATEWAY);
        assert!(msg.contains("not a single valid certificate") && !msg.contains("connection refused"), "{msg}");
        let (st, msg) = pair_failure(None, None, "10.0.0.5:4180: timed out");
        assert_eq!(st, StatusCode::BAD_GATEWAY);
        assert!(msg.contains("Could not reach") && msg.contains("timed out"));
    }

    #[test]
    fn invalid_fingerprint_is_refused_not_treated_as_missing() {
        let too_long = format!("{}0", CA_FP);
        for bad in [&CA_FP[..15], "zz11223344556677", too_long.as_str(), "   "] {
            assert_eq!(verify_ca_pem(CA_PEM.as_bytes(), Some(bad)), Err(CaPinError::InvalidFingerprint), "{bad:?}");
        }
    }

    #[test]
    fn malformed_pem_is_refused() {
        let body = CA_PEM.lines().filter(|l| !l.starts_with("-----")).collect::<Vec<_>>().join("\n");
        let no_end = CA_PEM.replace("-----END CERTIFICATE-----\n", "");
        let bad_b64 = CA_PEM.replacen("MIIBoTCC", "MIIB!!CC", 1);
        let not_a_cert = "-----BEGIN CERTIFICATE-----\nAAAA\n-----END CERTIFICATE-----\n".to_string();
        let key_only = "-----BEGIN PRIVATE KEY-----\nAAAA\n-----END PRIVATE KEY-----\n".to_string();
        let bundle = format!("{}{}", CA_PEM, ATTACKER_PEM);
        for (name, pem) in [
            ("empty", String::new()),
            ("garbage", "not a certificate".to_string()),
            ("bare base64", body),
            ("no END line", no_end),
            ("bad base64", bad_b64),
            ("DER is not a certificate", not_a_cert),
            ("private key only", key_only),
            ("two-cert bundle", bundle),
        ] {
            assert_eq!(verify_ca_pem(pem.as_bytes(), Some(CA_FP)), Err(CaPinError::Malformed), "{name}");
            assert_eq!(parse_single_cert_der(pem.as_bytes()), Err(CaPinError::Malformed), "{name} (parser)");
        }
    }

    #[test]
    fn only_the_verified_certificate_is_written_back() {
        let der = verify_ca_pem(CA_PEM.as_bytes(), Some(CA_FP)).unwrap();
        let pem = der_to_pem(&der);
        assert_eq!(parse_single_cert_der(pem.as_bytes()).unwrap(), der);
        assert!(reqwest::Certificate::from_pem(pem.as_bytes()).is_ok());
    }

    #[test]
    fn pinned_pair_client_builds_from_the_verified_ca() {
        let der = verify_ca_pem(CA_PEM.as_bytes(), Some(CA_FP)).unwrap();
        assert!(pinned_pair_client(&der).is_ok());
        assert!(pinned_pair_client(b"not der").is_err());
    }

    #[test]
    fn ct_eq_compares_whole_slices() {
        assert!(ct_eq(b"abcd", b"abcd"));
        assert!(!ct_eq(b"abcd", b"abce"));
        assert!(!ct_eq(b"abcd", b"abc"));
        assert!(ct_eq(b"", b""));
    }

    #[test]
    fn pairing_link_fp_matches_the_rust_normalizer() {
        // server/auth.mjs pairFpQuery(): `&fp=<64 lowercase hex>`.
        let link = format!("https://10.0.0.5:4180/pair?code=123456&fp={}", CA_FP);
        let u = url::Url::parse(&link).unwrap();
        let fp = u.query_pairs().find(|(k, _)| k == "fp").map(|(_, v)| v.into_owned()).unwrap();
        assert_eq!(normalize_ca_fp(&fp).as_deref(), Some(CA_FP));
    }
}

#[cfg(test)]
mod try_frame_proxy_tests {
    use super::*;

    #[test]
    fn try_frame_asset_matcher_allows_only_get_head_with_valid_token() {
        let tok = "abcdefghijklmnopqrstuvwxyz012345";
        assert!(is_try_frame_asset(&Method::GET, &format!("/__vibesquad/try-frame/{tok}/")));
        assert!(is_try_frame_asset(&Method::HEAD, &format!("/__vibesquad/try-frame/{tok}/assets/app.js")));
        assert!(is_try_frame_asset(&Method::GET, &format!("/__vibesquad/try-frame/{tok}/my%20hero.png")));
        assert!(is_try_frame_asset(&Method::GET, &format!("/__vibesquad/try-frame/{tok}/assets/app.js?v=3")));
        assert!(is_try_frame_asset(&Method::GET, &format!("/__vibesquad/try-frame/{tok}/?screen=main")));
        assert!(is_try_frame_asset(&Method::GET, &format!("/__vibesquad/try-frame/{tok}/100%2520.png")));
        for bad in [
            format!("/__vibesquad/try-frame/{tok}"),
            "/__vibesquad/try-frame".to_string(),
            "/__vibesquad/try-frame/".to_string(),
            "/__vibesquad/try-frame/short/".to_string(),
            format!("/__vibesquad/try-frame/{}/", "a".repeat(65)),
            format!("/__vibesquad/try-frame/{}%61/", "a".repeat(22)),
            format!("/__vibesquad/try-frame/{tok}\\evil"),
            format!("/__vibesquad/try-frame/{tok}/a\\b"),
            format!("/__vibesquad/try-frame/{tok}//assets/a.js"),
            format!("/__vibesquad/try-frame/{tok}/../api/teams"),
            format!("/__vibesquad/try-frame/{tok}/./index.html"),
            format!("/__vibesquad/try-frame/{tok}/a%2fb"),
            format!("/__vibesquad/try-frame/{tok}/a%5cb"),
            format!("/__vibesquad/try-frame/{tok}/%2e%2e/api/teams"),
            format!("/__vibesquad/try-frame/{tok}/%252e%252e/api/teams"),
            format!("/__vibesquad/try-frame/{tok}/%252f/api/teams"),
            format!("/__vibesquad/try-frame/{tok}/%255c/api/teams"),
            format!("/__vibesquad/try-frame/{tok}/%2500"),
            format!("/__vibesquad/try-frame/{tok}/%25%32%65%25%32%65/x"),
            format!("/__vibesquad/try-frame/{tok}/a%00b"),
            format!("/__vibesquad/try-frame/{tok}/%zz"),
            format!("/__vibesquad/try-frame/{tok}/%2"),
            format!("/__vibesquad/try-frame/{tok}/100%25.png"),
            format!("/__vibesquad/try-frame/{tok}/%25zz"),
            format!("/__vibesquad/try-frame/{tok}?x=/"),
            format!("/__vibesquad/try-frame?x=/__vibesquad/try-frame/{tok}/"),
            format!("/__vibesquad/try-frame/{tok}/#frag"),
            format!("/__vibesquad/try-frame/{tok}/a b"),
            format!("/__vibesquad/try-frame/{tok}/a\0b"),
            format!("http://127.0.0.1:41234/__vibesquad/try-frame/{tok}/"),
            format!("//127.0.0.1:41234/__vibesquad/try-frame/{tok}/"),
            "/__vibesquad/try-builds".to_string(),
        ] {
            assert!(!is_try_frame_asset(&Method::GET, &bad), "expected false for {bad}");
        }
        assert!(!is_try_frame_asset(&Method::POST, &format!("/__vibesquad/try-frame/{tok}/")));
        assert!(!is_try_frame_asset(&Method::POST, "/__vibesquad/try-frame"));
    }

    #[test]
    fn try_frame_local_check_allows_null_origin_and_blocks_foreign_origin() {
        let mut h = HeaderMap::new();
        h.insert("host", "127.0.0.1:41234".parse().unwrap());
        h.insert("origin", "null".parse().unwrap());
        h.insert("sec-fetch-site", "cross-site".parse().unwrap());
        assert!(check_local_try_frame_request(&h, 41234).is_ok());

        h.insert("origin", "https://evil.example".parse().unwrap());
        assert!(check_local_try_frame_request(&h, 41234).is_err());

        h.insert("origin", "null".parse().unwrap());
        h.insert("host", "evil.example:41234".parse().unwrap());
        assert!(check_local_try_frame_request(&h, 41234).is_err());
    }
}
