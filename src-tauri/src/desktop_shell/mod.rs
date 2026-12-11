mod cli_manager;
mod component_updates;
mod computer_control;
mod desktop_bridge;
mod desktop_browser;
#[cfg(target_os = "windows")]
mod desktop_browser_dispatch;
// Linux 上右侧浏览器是 iframe，导航判定用不到，但它的测试照跑。
#[cfg_attr(target_os = "linux", allow(dead_code))]
mod desktop_browser_policy;
mod desktop_pet;
mod desktop_terminal;
mod remote_workspaces;
mod shell_installer;
mod startup_diagnostics;
mod tunnel_lifecycle;

#[cfg(all(test, target_os = "windows"))]
#[link(name = "pisper_test_resource", kind = "static")]
extern "C" {}

use std::{
    io::{BufRead, BufReader, Read, Write},
    path::{Path, PathBuf},
    process::{Child, Command, Stdio},
    sync::{
        atomic::{AtomicBool, Ordering},
        mpsc, Arc, Mutex,
    },
    thread,
    time::{Duration, Instant},
};
use tauri::{
    menu::{CheckMenuItem, Menu, MenuBuilder, MenuItem},
    tray::TrayIconBuilder,
    webview::{NewWindowResponse, PageLoadEvent},
    AppHandle, Manager, RunEvent, Url, WebviewUrl, WebviewWindowBuilder,
};
use tauri_plugin_opener::OpenerExt;

const READY_PREFIX: &str = "PISPER_SIDECAR_READY ";
const SIDECAR_TIMEOUT: Duration = Duration::from_secs(30);
const SIDECAR_DESCRIPTOR_NAME: &str = "desktop-sidecar.json";
const DESKTOP_BRIDGE_SCRIPT: &str = include_str!("desktop-bridge.js");

#[derive(serde::Deserialize)]
pub(crate) struct SidecarReady {
    pub(crate) url: String,
    #[serde(rename = "bootstrapUrl")]
    pub(crate) bootstrap_url: String,
    pub(crate) pid: u32,
    #[serde(default, rename = "desktopPetRunning")]
    pub(crate) desktop_pet_running: bool,
    #[serde(default, rename = "remoteEnabled")]
    pub(crate) remote_enabled: bool,
}

#[derive(serde::Deserialize, serde::Serialize)]
#[serde(rename_all = "camelCase")]
struct SidecarDescriptor {
    version: u8,
    url: String,
    token: String,
    pid: u32,
}

struct ManagedSidecar {
    child: Child,
    pid: u32,
}

struct SidecarState(Mutex<Option<ManagedSidecar>>);
#[derive(Default)]
struct DesktopTunnelState(
    Mutex<tunnel_lifecycle::TunnelLifecycle<Arc<crate::iroh_tunnel::TunnelServer>>>,
);

#[derive(serde::Serialize)]
#[serde(rename_all = "camelCase")]
struct DesktopTunnelStatus {
    version: u8,
    endpoint: Option<crate::iroh_tunnel::TunnelEndpoint>,
    error: Option<String>,
}

struct LifecycleState {
    quitting: AtomicBool,
}
struct TrayMenuState {
    show: MenuItem<tauri::Wry>,
    pet: CheckMenuItem<tauri::Wry>,
    petdex: MenuItem<tauri::Wry>,
    quit: MenuItem<tauri::Wry>,
}
struct PetContextMenuState {
    menu: Menu<tauri::Wry>,
    show: MenuItem<tauri::Wry>,
    petdex: MenuItem<tauri::Wry>,
    hide: MenuItem<tauri::Wry>,
    quit: MenuItem<tauri::Wry>,
}

fn platform_binary_name() -> &'static str {
    if cfg!(windows) {
        "pisper-sidecar.exe"
    } else {
        "pisper-sidecar"
    }
}

fn pipe_logs<R: Read + Send + 'static>(reader: R, label: &'static str) {
    thread::spawn(move || {
        for line in BufReader::new(reader).lines().map_while(Result::ok) {
            eprintln!("[{label}] {line}");
        }
    });
}

fn development_root() -> PathBuf {
    Path::new(env!("CARGO_MANIFEST_DIR"))
        .parent()
        .expect("src-tauri must have a project parent")
        .to_path_buf()
}

fn frontend_root(app: &tauri::App, app_root: &Path) -> Result<PathBuf, String> {
    if !cfg!(debug_assertions) {
        if let Some(installed) = component_updates::installed_component(
            app.handle(),
            pisper_component_updater::Component::Desktop,
        ) {
            return installed
                .frontend_root()
                .ok_or_else(|| "Installed Pisper desktop payload is missing.".to_string());
        }
        let packaged = app
            .path()
            .resource_dir()
            .map_err(|error| error.to_string())?
            .join("desktop")
            .join("dist");
        if packaged.join("index.html").is_file() {
            return Ok(packaged);
        }
    }
    Ok(app_root.join("dist"))
}

fn sidecar_command(app: &tauri::App, allow_installed: bool) -> Result<(Command, bool), String> {
    let mut command;
    let app_root;
    let using_installed;

    if cfg!(debug_assertions) {
        using_installed = false;
        app_root = development_root();
        command = Command::new("node");
        command.arg(app_root.join("runtime").join("sidecar.mjs"));
        command.current_dir(&app_root);
    } else if allow_installed {
        let installed = component_updates::installed_component(
            app.handle(),
            pisper_component_updater::Component::Runtime,
        )
        .ok_or_else(|| "No installed Pisper runtime component is active.".to_string())?;
        using_installed = true;
        app_root = installed
            .runtime_root()
            .ok_or_else(|| "Installed Pisper runtime payload is missing.".to_string())?;
        command = Command::new(installed.executable());
    } else {
        using_installed = false;
        let executable_dir = std::env::current_exe()
            .map_err(|error| error.to_string())?
            .parent()
            .ok_or_else(|| "Pisper executable has no parent directory.".to_string())?
            .to_path_buf();
        app_root = app
            .path()
            .resource_dir()
            .map_err(|error| error.to_string())?
            .join("sidecar-runtime");
        command = Command::new(executable_dir.join(platform_binary_name()));
    }

    let frontend_root = frontend_root(app, &app_root)?;
    let tunnel_status_path = app
        .path()
        .app_local_data_dir()
        .map_err(|error| error.to_string())?
        .join("iroh-tunnel-status.json");
    command
        .env("PISPER_APP_ROOT", &app_root)
        .env("PISPER_FRONTEND_ROOT", frontend_root)
        .env("PISPER_PARENT_PID", std::process::id().to_string())
        .env("PISPER_EXIT_ON_STDIN_CLOSE", "1")
        .env("PISPER_IROH_STATUS_FILE", tunnel_status_path)
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped());

    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        command.creation_flags(0x0800_0000);
    }

    Ok((command, using_installed))
}

fn start_sidecar_process(mut command: Command) -> Result<(Child, SidecarReady), String> {
    let mut child = command
        .spawn()
        .map_err(|error| format!("Failed to start Pisper sidecar: {error}"))?;
    let stdout = child
        .stdout
        .take()
        .ok_or_else(|| "Pisper sidecar stdout was not captured.".to_string())?;
    let stderr = child
        .stderr
        .take()
        .ok_or_else(|| "Pisper sidecar stderr was not captured.".to_string())?;
    let (ready_tx, ready_rx) = mpsc::sync_channel(1);

    thread::spawn(move || {
        for line in BufReader::new(stdout).lines().map_while(Result::ok) {
            if let Some(payload) = line.strip_prefix(READY_PREFIX) {
                let parsed = serde_json::from_str::<SidecarReady>(payload)
                    .map_err(|error| format!("Invalid sidecar readiness payload: {error}"));
                let _ = ready_tx.send(parsed);
            } else {
                eprintln!("[sidecar] {line}");
            }
        }
    });
    pipe_logs(stderr, "sidecar:error");

    match ready_rx.recv_timeout(SIDECAR_TIMEOUT) {
        Ok(Ok(ready)) => Ok((child, ready)),
        Ok(Err(error)) => {
            force_stop_sidecar_process(&mut child);
            Err(error)
        }
        Err(_) => {
            force_stop_sidecar_process(&mut child);
            Err("Pisper sidecar did not become ready within 30 seconds.".to_string())
        }
    }
}

fn start_sidecar(app: &tauri::App) -> Result<(Child, SidecarReady), String> {
    let installed_available = component_updates::installed_component(
        app.handle(),
        pisper_component_updater::Component::Runtime,
    )
    .is_some()
        && !cfg!(debug_assertions);
    let (command, using_installed) = sidecar_command(app, installed_available)?;
    match start_sidecar_process(command) {
        Ok(result) => Ok(result),
        Err(component_error) if using_installed => {
            eprintln!("[component-update] Installed runtime failed; using bundled runtime: {component_error}");
            if let Ok(root) = component_updates::components_root(app.handle()) {
                let _ = pisper_component_updater::deactivate_component(
                    &root,
                    pisper_component_updater::Component::Runtime,
                );
            }
            let (fallback, _) = sidecar_command(app, false)?;
            start_sidecar_process(fallback).map_err(|fallback_error| {
                format!(
                    "Installed runtime failed ({component_error}); bundled runtime also failed ({fallback_error})"
                )
            })
        }
        Err(error) => Err(error),
    }
}

fn tunnel_status_path(app: &AppHandle) -> Result<PathBuf, String> {
    Ok(app
        .path()
        .app_local_data_dir()
        .map_err(|error| error.to_string())?
        .join("iroh-tunnel-status.json"))
}

fn write_tunnel_status(
    path: &Path,
    endpoint: Option<crate::iroh_tunnel::TunnelEndpoint>,
    error: Option<String>,
) -> Result<(), String> {
    if let Some(parent) = path.parent() {
        std::fs::create_dir_all(parent).map_err(|error| error.to_string())?;
    }
    let temporary = path.with_extension("json.tmp");
    let payload = serde_json::to_vec(&DesktopTunnelStatus {
        version: 1,
        endpoint,
        error,
    })
    .map_err(|error| error.to_string())?;
    std::fs::write(&temporary, payload).map_err(|error| error.to_string())?;
    std::fs::rename(temporary, path).map_err(|error| error.to_string())
}

fn start_desktop_tunnel(app: &AppHandle) {
    let Some(state) = app.try_state::<DesktopTunnelState>() else {
        return;
    };
    // 密钥准备和启动登记也与 stop 串行，避免快速重启时并发创建不同密钥。
    let mut lifecycle = state.0.lock().expect("desktop tunnel state poisoned");
    let Some(generation) = lifecycle.start() else {
        return;
    };
    let Ok(data_dir) = app.path().app_local_data_dir() else {
        lifecycle.fail(generation, || {});
        return;
    };
    let status_path = data_dir.join("iroh-tunnel-status.json");
    let secret = match crate::iroh_tunnel::load_or_create_secret(&data_dir.join("iroh-secret.key"))
    {
        Ok(secret) => secret,
        Err(error) => {
            lifecycle.fail(generation, || {
                let _ = write_tunnel_status(&status_path, None, Some(error));
            });
            return;
        }
    };
    let app = app.clone();
    // 绑定任务完成后负责回收过期 server；只取消已登记 server 的发布任务。
    tauri::async_runtime::spawn(async move {
        let server = match crate::iroh_tunnel::start_server(
            "127.0.0.1:5174".parse().expect("固定回环地址必须有效"),
            secret,
            crate::iroh_tunnel::production_relay_mode(),
        )
        .await
        {
            Ok(server) => Arc::new(server),
            Err(error) => {
                if let Some(state) = app.try_state::<DesktopTunnelState>() {
                    state
                        .0
                        .lock()
                        .expect("desktop tunnel state poisoned")
                        .fail(generation, || {
                            let _ = write_tunnel_status(&status_path, None, Some(error));
                        });
                }
                return;
            }
        };
        let installed = if let Some(state) = app.try_state::<DesktopTunnelState>() {
            let publisher_app = app.clone();
            let publisher_server = server.clone();
            let installed = state
                .0
                .lock()
                .expect("desktop tunnel state poisoned")
                .install(generation, server.clone(), || {
                    tokio::spawn(publish_desktop_tunnel(
                        publisher_app,
                        publisher_server,
                        status_path,
                        generation,
                    ))
                })
                .is_ok();
            installed
        } else {
            false
        };
        if !installed {
            server.shutdown().await;
        }
    });
}

async fn publish_desktop_tunnel(
    app: AppHandle,
    server: Arc<crate::iroh_tunnel::TunnelServer>,
    status_path: PathBuf,
    generation: tunnel_lifecycle::Generation,
) {
    let publish = |endpoint| {
        let Some(state) = app.try_state::<DesktopTunnelState>() else {
            return false;
        };
        let lifecycle = state.0.lock().expect("desktop tunnel state poisoned");
        // 检查世代与临时文件写入、rename 在同一锁内，旧代无法覆盖或争用新代文件。
        lifecycle.publish(generation, || {
            let _ = write_tunnel_status(&status_path, Some(endpoint), None);
        })
    };
    // 先公布直连信息；relay 就绪后再次覆盖，移动端即可跨公网连接。
    let initial = server.endpoint(Duration::from_millis(300)).await;
    let needs_relay = initial.relay_url.is_none();
    if !publish(initial) {
        return;
    }
    if needs_relay && !publish(server.endpoint(Duration::from_secs(20)).await) {
        return;
    }
    // 网络切换会改变直连候选地址；周期性刷新状态文件，下一次配对即可拿到新地址。
    loop {
        tokio::time::sleep(Duration::from_secs(15)).await;
        if !publish(server.endpoint(Duration::from_secs(3)).await) {
            return;
        }
    }
}

fn stop_desktop_tunnel(app: &AppHandle) {
    if let Some(state) = app.try_state::<DesktopTunnelState>() {
        let server = state
            .0
            .lock()
            .expect("desktop tunnel state poisoned")
            .stop(|| {
                if let Ok(path) = tunnel_status_path(app) {
                    let _ = std::fs::remove_file(&path);
                    let _ = std::fs::remove_file(path.with_extension("json.tmp"));
                }
            });
        if let Some(server) = server {
            tauri::async_runtime::spawn(async move {
                server.shutdown().await;
            });
        }
    }
}

#[tauri::command]
fn desktop_iroh_set_enabled(app: AppHandle, enabled: bool) {
    if enabled {
        start_desktop_tunnel(&app);
    } else {
        stop_desktop_tunnel(&app);
    }
}

fn sidecar_descriptor_path(app: &AppHandle) -> Result<PathBuf, String> {
    Ok(app
        .path()
        .app_local_data_dir()
        .map_err(|error| error.to_string())?
        .join(SIDECAR_DESCRIPTOR_NAME))
}

fn publish_sidecar_descriptor(app: &AppHandle, ready: &SidecarReady) -> Result<(), String> {
    let bootstrap = Url::parse(&ready.bootstrap_url).map_err(|error| error.to_string())?;
    let token = bootstrap
        .query_pairs()
        .find_map(|(name, value)| (name == "token").then(|| value.into_owned()))
        .ok_or_else(|| "Pisper sidecar bootstrap URL has no desktop token.".to_string())?;
    let path = sidecar_descriptor_path(app)?;
    if let Some(parent) = path.parent() {
        std::fs::create_dir_all(parent).map_err(|error| error.to_string())?;
    }
    let payload = serde_json::to_vec(&SidecarDescriptor {
        version: 1,
        url: ready.url.clone(),
        token,
        pid: ready.pid,
    })
    .map_err(|error| error.to_string())?;
    let mut options = std::fs::OpenOptions::new();
    options.create(true).truncate(true).write(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        options.mode(0o600);
    }
    let mut file = options.open(path).map_err(|error| error.to_string())?;
    file.write_all(&payload)
        .map_err(|error| error.to_string())?;
    file.flush().map_err(|error| error.to_string())
}

fn remove_sidecar_descriptor(app: &AppHandle, pid: u32) {
    let Ok(path) = sidecar_descriptor_path(app) else {
        return;
    };
    let owned = std::fs::read(&path)
        .ok()
        .and_then(|payload| serde_json::from_slice::<SidecarDescriptor>(&payload).ok())
        .is_some_and(|descriptor| descriptor.pid == pid);
    if owned {
        let _ = std::fs::remove_file(path);
    }
}

fn wait_for_sidecar_exit(child: &mut Child, timeout: Duration) -> bool {
    let deadline = Instant::now() + timeout;
    while Instant::now() < deadline {
        match child.try_wait() {
            Ok(Some(_)) => return true,
            Ok(None) => thread::sleep(Duration::from_millis(50)),
            Err(_) => return false,
        }
    }
    false
}

#[cfg(windows)]
fn terminate_sidecar_tree(pid: u32) {
    let pid = pid.to_string();
    let _ = Command::new("taskkill.exe")
        .args(["/PID", pid.as_str(), "/T", "/F"])
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .status();
}

#[cfg(not(windows))]
fn terminate_sidecar_tree(_: u32) {}

fn force_stop_sidecar_process(child: &mut Child) {
    terminate_sidecar_tree(child.id());
    let _ = child.kill();
    let _ = child.wait();
}

// 正常退出和更新前退出都要收的尾：终端、隧道和 Runtime 子进程。
fn stop_background_work(app: &AppHandle) {
    if let Some(state) = app.try_state::<desktop_terminal::DesktopTerminalState>() {
        desktop_terminal::close_all(&state);
    }
    stop_desktop_tunnel(app);
    stop_sidecar(app);
}

// Windows 安装程序把上一版的随包目录改名挪进 .pisper-old（瞬间完成），不再在安装时逐个删上万个文件；
// 这里等启动忙完后在后台删掉。被占用删不掉的留到下次启动再删。
#[cfg(target_os = "windows")]
const RETIRED_INSTALL_DIR: &str = ".pisper-old";

#[cfg(target_os = "windows")]
fn remove_retired_install_files(app: &AppHandle) {
    let Ok(resource_dir) = app.path().resource_dir() else {
        return;
    };
    let retired = resource_dir.join(RETIRED_INSTALL_DIR);
    if !retired.is_dir() {
        return;
    }
    thread::spawn(move || {
        thread::sleep(Duration::from_secs(20));
        if let Err(error) = std::fs::remove_dir_all(&retired) {
            eprintln!("Failed to remove files left by the previous version: {error}");
        }
    });
}

// 自更新退出前：Windows 上更新器启动安装程序后直接结束进程，不经过 RunEvent::Exit，
// 所以这里要自己收尾，安装程序才能覆盖 sidecar 等文件。
pub(crate) fn prepare_for_update_exit(app: &AppHandle) {
    stop_background_work(app);
    app.cleanup_before_exit();
}

pub(crate) fn stop_sidecar(app: &AppHandle) {
    let Some(state) = app.try_state::<SidecarState>() else {
        return;
    };
    let Some(managed) = state.0.lock().expect("sidecar state poisoned").take() else {
        return;
    };
    remove_sidecar_descriptor(app, managed.pid);
    let mut child = managed.child;

    if let Some(mut stdin) = child.stdin.take() {
        let _ = stdin.write_all(b"shutdown\n");
        let _ = stdin.flush();
    }

    if !wait_for_sidecar_exit(&mut child, Duration::from_secs(5)) {
        force_stop_sidecar_process(&mut child);
    }
}

fn same_origin(left: &Url, right: &Url) -> bool {
    left.scheme() == right.scheme()
        && left.host_str() == right.host_str()
        && left.port_or_known_default() == right.port_or_known_default()
}

fn create_main_window(app: &tauri::App, ready: &SidecarReady) -> Result<(), String> {
    let url = Url::parse(&ready.bootstrap_url).map_err(|error| error.to_string())?;
    let allowed = Url::parse(&ready.url).map_err(|error| error.to_string())?;
    let navigation_app = app.handle().clone();
    let new_window_app = app.handle().clone();

    WebviewWindowBuilder::new(app, "main", WebviewUrl::External(url))
        // Tauri's native Windows file-drop handler intercepts HTML5 drag events used by React Flow.
        .disable_drag_drop_handler()
        .title("Pisper")
        .decorations(!cfg!(target_os = "windows"))
        .inner_size(1440.0, 920.0)
        // 最小宽度需要容纳侧栏 + 页头（标题/搜索/操作区）：过窄会导致
        // 页头标题被压缩成逐字换行（见 PageHeader），因此保持 1080 起步。
        .min_inner_size(1080.0, 680.0)
        .center()
        .initialization_script(DESKTOP_BRIDGE_SCRIPT)
        .on_page_load(|window, payload| {
            if payload.event() == PageLoadEvent::Started {
                desktop_browser::close_all(window.app_handle());
                computer_control::close_all(window.app_handle());
            }
        })
        .on_navigation(move |target| {
            if same_origin(target, &allowed) || target.scheme() == "about" {
                return true;
            }
            if matches!(target.scheme(), "http" | "https" | "mailto") {
                let _ = navigation_app
                    .opener()
                    .open_url(target.to_string(), None::<&str>);
            }
            false
        })
        .on_new_window(move |target, _| {
            if matches!(target.scheme(), "http" | "https" | "mailto") {
                let _ = new_window_app
                    .opener()
                    .open_url(target.to_string(), None::<&str>);
            }
            NewWindowResponse::Deny
        })
        .build()
        .map_err(|error| error.to_string())?;
    Ok(())
}

fn show_main_window(app: &AppHandle) {
    if let Some(window) = app.get_webview_window("main") {
        let _ = window.show();
        let _ = window.unminimize();
        let _ = window.set_focus();
    }
}

pub(crate) fn set_tray_language(app: &AppHandle, language: &str) {
    let english = language == "en-US";
    if let Some(menu) = app.try_state::<TrayMenuState>() {
        let _ = menu.show.set_text(if english {
            "Show Pisper"
        } else {
            "显示 Pisper"
        });
        let _ = menu.pet.set_text(if english {
            "Desktop pet"
        } else {
            "桌面宠物"
        });
        let _ = menu.petdex.set_text(if english {
            "Pet provided by Petdex"
        } else {
            "桌宠来自 Petdex"
        });
        let _ = menu.quit.set_text(if english {
            "Quit Pisper"
        } else {
            "退出 Pisper"
        });
    }
    if let Some(menu) = app.try_state::<PetContextMenuState>() {
        let _ = menu.show.set_text(if english {
            "Show Pisper"
        } else {
            "显示 Pisper"
        });
        let _ = menu.petdex.set_text(if english {
            "Pet provided by Petdex"
        } else {
            "桌宠来自 Petdex"
        });
        let _ = menu.hide.set_text(if english {
            "Hide desktop pet"
        } else {
            "隐藏桌宠"
        });
        let _ = menu.quit.set_text(if english {
            "Quit Pisper"
        } else {
            "退出 Pisper"
        });
    }
}

pub(crate) fn sync_desktop_pet_menu_enabled(app: &AppHandle, enabled: bool) {
    if let Some(menu) = app.try_state::<TrayMenuState>() {
        let _ = menu.pet.set_checked(enabled);
        let _ = menu.petdex.set_enabled(enabled);
    }
}

fn request_desktop_pet_enabled(app: &AppHandle, enabled: bool) {
    let Some(window) = app.get_webview_window("main") else {
        return;
    };
    let _ = window.eval(format!(
        "void window.pisperDesktop?.setPetEnabled?.({enabled});"
    ));
}

fn quit_application(app: &AppHandle) {
    if let Some(state) = app.try_state::<LifecycleState>() {
        state.quitting.store(true, Ordering::SeqCst);
    }
    stop_sidecar(app);
    app.exit(0);
}

fn handle_desktop_menu_event(app: &AppHandle, id: &str) {
    match id {
        "tray_show" | "pet_show" => show_main_window(app),
        "tray_pet" => {
            if let Some(menu) = app.try_state::<TrayMenuState>() {
                request_desktop_pet_enabled(app, menu.pet.is_checked().unwrap_or(false));
            }
        }
        "tray_petdex" | "pet_petdex" => {
            let _ = app.opener().open_url("https://petdex.dev", None::<&str>);
        }
        "pet_hide" => request_desktop_pet_enabled(app, false),
        "tray_quit" | "pet_quit" => quit_application(app),
        _ => {}
    }
}

fn create_pet_context_menu(app: &tauri::App) -> tauri::Result<()> {
    let show = MenuItem::with_id(app, "pet_show", "显示 Pisper", true, None::<&str>)?;
    let petdex = MenuItem::with_id(app, "pet_petdex", "桌宠来自 Petdex", true, None::<&str>)?;
    let hide = MenuItem::with_id(app, "pet_hide", "隐藏桌宠", true, None::<&str>)?;
    let quit = MenuItem::with_id(app, "pet_quit", "退出 Pisper", true, None::<&str>)?;
    let menu = MenuBuilder::new(app)
        .item(&show)
        .item(&petdex)
        .separator()
        .item(&hide)
        .item(&quit)
        .build()?;
    app.manage(PetContextMenuState {
        menu,
        show,
        petdex,
        hide,
        quit,
    });
    Ok(())
}

pub(crate) fn show_desktop_pet_context_menu(app: &AppHandle) -> bool {
    let Some(window) = app.get_webview_window("desktop-pet") else {
        return false;
    };
    let Some(state) = app.try_state::<PetContextMenuState>() else {
        return false;
    };
    window.popup_menu(&state.menu).is_ok()
}

fn create_tray(app: &tauri::App) -> tauri::Result<()> {
    let show = MenuItem::with_id(app, "tray_show", "显示 Pisper", true, None::<&str>)?;
    let pet = CheckMenuItem::with_id(app, "tray_pet", "桌面宠物", true, false, None::<&str>)?;
    let petdex = MenuItem::with_id(app, "tray_petdex", "桌宠来自 Petdex", false, None::<&str>)?;
    let quit = MenuItem::with_id(app, "tray_quit", "退出 Pisper", true, None::<&str>)?;
    let menu = MenuBuilder::new(app)
        .item(&show)
        .item(&pet)
        .item(&petdex)
        .separator()
        .item(&quit)
        .build()?;
    let mut builder = TrayIconBuilder::new()
        .menu(&menu)
        .show_menu_on_left_click(false)
        .tooltip("Pisper")
        .on_tray_icon_event(|tray, event| {
            if let tauri::tray::TrayIconEvent::Click {
                button: tauri::tray::MouseButton::Left,
                button_state: tauri::tray::MouseButtonState::Up,
                ..
            } = event
            {
                show_main_window(tray.app_handle());
            }
        });
    if let Some(icon) = app.default_window_icon().cloned() {
        builder = builder.icon(icon);
    }
    builder.build(app)?;
    app.manage(TrayMenuState {
        show,
        pet,
        petdex,
        quit,
    });
    Ok(())
}

pub fn run() {
    let process_args = std::env::args_os().skip(1).collect::<Vec<_>>();
    let cli_args = process_args
        .first()
        .is_some_and(|value| value == "--pisper-cli")
        .then(|| process_args[1..].to_vec());
    #[cfg(target_os = "windows")]
    if cli_args.is_none() && tauri::webview_version().is_err() {
        startup_diagnostics::show_before_runtime(startup_diagnostics::WEBVIEW2_GUIDANCE);
        std::process::exit(1);
    }
    let mut builder = tauri::Builder::default()
        .on_menu_event(|app, event| handle_desktop_menu_event(app, event.id().as_ref()));
    if cli_args.is_none() {
        builder = builder.plugin(tauri_plugin_single_instance::init(|app, _, _| {
            show_main_window(app);
        }));
    }
    let cli_args_for_setup = cli_args.clone();
    let builder = builder
        .plugin(tauri_plugin_dialog::init())
        // 桌面程序自更新（shell_installer）：只从 Rust 侧调用，前端拿不到插件自己的命令。
        .plugin(tauri_plugin_updater::Builder::new().build())
        .plugin(tauri_plugin_notification::init())
        .plugin(
            tauri_plugin_opener::Builder::new()
                .open_js_links_on_click(false)
                .build(),
        )
        .plugin(
            tauri_plugin_window_state::Builder::default()
                .with_state_flags(
                    tauri_plugin_window_state::StateFlags::POSITION
                        | tauri_plugin_window_state::StateFlags::SIZE
                        | tauri_plugin_window_state::StateFlags::MAXIMIZED,
                )
                .build(),
        )
        .manage(shell_installer::ShellInstallerState::default())
        .manage(desktop_terminal::DesktopTerminalState::default())
        .manage(computer_control::ComputerState::default())
        .manage(LifecycleState {
            quitting: AtomicBool::new(false),
        })
        .invoke_handler(tauri::generate_handler![
            remote_workspaces::desktop_remote_list,
            remote_workspaces::desktop_remote_pair,
            remote_workspaces::desktop_remote_open,
            remote_workspaces::desktop_remote_forget,
            desktop_bridge::desktop_get_app_info,
            desktop_bridge::desktop_window_action,
            desktop_bridge::desktop_pick_directory,
            desktop_bridge::desktop_pick_files,
            desktop_bridge::desktop_set_language,
            cli_manager::desktop_get_cli_status,
            cli_manager::desktop_install_cli,
            cli_manager::desktop_uninstall_cli,
            shell_installer::desktop_shell_installer_status,
            shell_installer::desktop_check_shell_installer,
            shell_installer::desktop_download_shell_installer,
            shell_installer::desktop_set_shell_installer_auto_download,
            shell_installer::desktop_install_shell_update,
            desktop_bridge::desktop_open_url,
            desktop_bridge::desktop_open_asset,
            desktop_bridge::desktop_open_releases,
            desktop_bridge::desktop_open_update_log,
            desktop_bridge::desktop_get_notification_status,
            desktop_bridge::desktop_open_notification_settings,
            desktop_bridge::desktop_show_notification,
            desktop_terminal::desktop_terminal_profiles,
            desktop_terminal::desktop_terminal_create,
            desktop_terminal::desktop_terminal_write,
            desktop_terminal::desktop_terminal_resize,
            desktop_terminal::desktop_terminal_close,
            desktop_terminal::desktop_terminal_close_all,
            desktop_browser::desktop_browser_open,
            desktop_browser::desktop_browser_evaluate,
            desktop_browser::desktop_browser_capture,
            desktop_browser::desktop_browser_adopt,
            desktop_browser::desktop_browser_navigate,
            desktop_browser::desktop_browser_action,
            desktop_browser::desktop_browser_sync,
            desktop_browser::desktop_browser_close,
            computer_control::desktop_computer_begin,
            computer_control::desktop_computer_end,
            computer_control::desktop_computer_screenshot,
            computer_control::desktop_computer_act,
            desktop_pet::desktop_pet_apply_enabled,
            desktop_pet::desktop_pet_set_visible,
            desktop_pet::desktop_pet_start_dragging,
            desktop_pet::desktop_pet_show_context_menu,
            desktop_pet::desktop_pet_sync_menu,
            desktop_pet::desktop_show_main_window,
            desktop_iroh_set_enabled,
        ])
        .setup(move |app| {
            desktop_bridge::cleanup_open_assets(app.handle());
            if let Some(args) = cli_args_for_setup.as_deref() {
                let exit_code = match cli_manager::run_bundled_cli(app, args) {
                    Ok(code) => code,
                    Err(error) => {
                        eprintln!("{error}");
                        1
                    }
                };
                app.handle().exit(exit_code);
                return Ok(());
            }

            let mut stage = startup_diagnostics::StartupStage::Resources;
            let mut missing_resource = None;
            let result = (|| -> Result<(), Box<dyn std::error::Error>> {
                if !cfg!(debug_assertions) {
                    let executable = std::env::current_exe()?;
                    let executable_dir =
                        executable.parent().ok_or("Missing executable directory")?;
                    if let Some(missing) = startup_diagnostics::missing_bundled_file(
                        executable_dir,
                        &app.path().resource_dir()?,
                        platform_binary_name(),
                    ) {
                        missing_resource = Some(missing);
                        return Err(format!("Required bundled file is missing: {missing}").into());
                    }
                }
                if let Err(error) = cli_manager::refresh_managed_cli(app.handle()) {
                    eprintln!("Failed to refresh the managed Pisper CLI: {error}");
                }

                app.manage(DesktopTunnelState::default());
                stop_desktop_tunnel(app.handle());
                stage = startup_diagnostics::StartupStage::Runtime;
                let (child, ready) = start_sidecar(app)?;
                app.manage(SidecarState(Mutex::new(Some(ManagedSidecar {
                    child,
                    pid: ready.pid,
                }))));
                app.manage(remote_workspaces::DesktopRemoteState::new(
                    app.handle(),
                    ready.bootstrap_url.clone(),
                )?);
                app.manage(desktop_pet::DesktopPetWindowState::new(
                    ready.bootstrap_url.clone(),
                ));
                if ready.remote_enabled {
                    start_desktop_tunnel(app.handle());
                }
                if let Err(error) = publish_sidecar_descriptor(app.handle(), &ready) {
                    stop_sidecar(app.handle());
                    return Err(error.into());
                }
                stage = startup_diagnostics::StartupStage::Desktop;
                let result = create_tray(app)
                    .map_err(|error| error.to_string())
                    .and_then(|_| create_pet_context_menu(app).map_err(|error| error.to_string()))
                    .and_then(|_| create_main_window(app, &ready))
                    .and_then(|_| {
                        sync_desktop_pet_menu_enabled(app.handle(), ready.desktop_pet_running);
                        if ready.desktop_pet_running {
                            desktop_pet::create_pet_window(app.handle(), &ready.bootstrap_url)?;
                            desktop_pet::show_pet_window(app.handle())
                        } else {
                            Ok(())
                        }
                    });
                if let Err(error) = result {
                    stop_sidecar(app.handle());
                    return Err(error.into());
                }
                // 壳安装包的整理和定时检查都在后台任务里，不拖慢启动。
                shell_installer::start(app.handle());
                #[cfg(target_os = "windows")]
                remove_retired_install_files(app.handle());
                Ok(())
            })();
            if result.is_err() {
                stop_sidecar(app.handle());
                stop_desktop_tunnel(app.handle());
                // 不把底层错误中的个人路径、令牌或会话数据写入弹窗与日志。
                let mut message = startup_diagnostics::guidance(stage).to_string();
                if let Some(missing) = missing_resource {
                    message.push_str(&format!("\n缺失文件 / Missing file: {missing}"));
                }
                eprintln!("{message}");
                startup_diagnostics::show(app.handle(), &message);
            }
            Ok(())
        })
        .on_window_event(|window, event| {
            if window.label() != "main" {
                return;
            }
            if let tauri::WindowEvent::CloseRequested { api, .. } = event {
                let quitting = window
                    .app_handle()
                    .state::<LifecycleState>()
                    .quitting
                    .load(Ordering::SeqCst);
                if !quitting {
                    api.prevent_close();
                    let _ = window.hide();
                }
            }
        });

    let application = match builder.build(tauri::generate_context!()) {
        Ok(application) => application,
        Err(_) => {
            let message = startup_diagnostics::guidance(startup_diagnostics::StartupStage::Desktop);
            eprintln!("{message}");
            #[cfg(target_os = "windows")]
            startup_diagnostics::show_before_runtime(message);
            std::process::exit(1);
        }
    };
    application.run(|app, event| {
        #[cfg(target_os = "macos")]
        if matches!(&event, RunEvent::Reopen { .. }) {
            show_main_window(app);
        }
        // 退出请求时事件循环还在：这时把内置浏览器的登录写下来，到 Exit 时 WebView 已经在拆了。
        if matches!(&event, RunEvent::ExitRequested { .. }) {
            desktop_browser::keep_logins_before_exit();
        }
        if matches!(&event, RunEvent::Exit | RunEvent::ExitRequested { .. }) {
            stop_background_work(app);
        }
    });
}
