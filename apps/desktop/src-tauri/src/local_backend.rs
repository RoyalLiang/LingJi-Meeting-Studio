use serde::Deserialize;
use shared_child::SharedChild;
use std::{
    fs::{self, OpenOptions},
    io::{BufRead, BufReader, Write},
    path::Path,
    process::{ChildStdin, Command, Stdio},
    sync::{atomic::{AtomicBool, Ordering}, mpsc, Arc, Mutex},
    thread,
    time::Duration,
};
use tauri::{Emitter, Manager};

#[derive(Deserialize)]
struct Handshake {
    protocol: u32,
    url: String,
    cookie: String,
    sqlite: String,
}

pub struct LocalBackend {
    child: Arc<SharedChild>,
    stopping: Arc<AtomicBool>,
    input: Mutex<Option<ChildStdin>>,
    pub url: String,
    pub cookie: String,
    pub native_root: std::path::PathBuf,
    pub native_instance: String,
}

impl LocalBackend {
    pub fn start(app: &tauri::AppHandle, directory: &Path) -> Result<Self, String> {
        let resources = app
            .path()
            .resource_dir()
            .map_err(|e| format!("客户端资源目录不可用：{e}"))?;
        let mut runtime =
            resources
                .join("runtime")
                .join(if cfg!(windows) { "node.exe" } else { "node" });
        let mut entry = resources.join("client-backend/services/records/src/desktop-backend.mjs");
        if cfg!(debug_assertions) && !runtime.is_file() {
            let dev = Path::new(env!("CARGO_MANIFEST_DIR")).join("resources");
            runtime = dev
                .join("runtime")
                .join(if cfg!(windows) { "node.exe" } else { "node" });
            entry = dev.join("client-backend/services/records/src/desktop-backend.mjs");
        }
        if !runtime.is_file() || !entry.is_file() {
            return Err("安装包缺少客户端后台运行时；开发环境请先运行 node scripts/prepare-client-backend.mjs".into());
        }
        let root = directory.join("backend");
        let mut identity = [0u8; 16];
        getrandom::fill(&mut identity).map_err(|_| "原生录音连接标识不可用")?;
        let native_instance: String = identity.iter().map(|byte| format!("{byte:02x}")).collect();
        fs::create_dir_all(&root).map_err(|e| e.to_string())?;
        let log = root.join("runtime.log");
        let mut log_options = OpenOptions::new();
        log_options.create(true).append(true);
        #[cfg(unix)]
        {
            use std::os::unix::fs::{OpenOptionsExt, PermissionsExt};
            fs::set_permissions(&root, fs::Permissions::from_mode(0o700))
                .map_err(|e| e.to_string())?;
            log_options.mode(0o600);
        }
        let log_file = log_options.open(&log).map_err(|e| e.to_string())?;
        let asr = entry.ancestors().nth(4).ok_or("本地语音资源目录不可用")?.join("local-asr");
        let mut command = Command::new(runtime);
        command
            .arg(entry)
            .arg(&root)
            .current_dir(&root)
            .env_clear()
            .env("NODE_ENV", "desktop")
            .env("LINGJI_NATIVE_INPUT", "1")
            .env("LINGJI_LOCAL_ASR_DIR", asr)
            .env("PATH", "/usr/bin:/bin:/usr/sbin:/sbin")
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped());
        #[cfg(all(target_os = "macos", feature = "app-store"))]
        command.env("LINGJI_MACOS_SANDBOX_MODULE", resources.join("runtime/sandbox-bookmarks.node"));
        for key in ["HOME", "USERPROFILE", "TEMP", "TMP", "TMPDIR", "SystemRoot", "HTTP_PROXY", "HTTPS_PROXY", "ALL_PROXY", "NO_PROXY", "http_proxy", "https_proxy", "all_proxy", "no_proxy", "DBUS_SESSION_BUS_ADDRESS", "XDG_RUNTIME_DIR", "XDG_CURRENT_DESKTOP", "RECORD_INTEGRATIONS_KEY_FILE"] {
            if let Some(value) = std::env::var_os(key) {
                command.env(key, value);
            }
        }
        #[cfg(windows)]
        { use std::os::windows::process::CommandExt; command.creation_flags(0x08000000); }
        let integration_key = crate::profile_credential::prepare(&root)?;
        if integration_key.is_some() { command.env("LINGJI_DESKTOP_KEY_INPUT", "1"); }
        let mut child = command
            .spawn()
            .map_err(|e| format!("客户端后台无法启动：{e}"))?;
        // A pipe keeps the per-launch recording/tunnel credential out of
        // the backend's environment and any grandchildren it spawns.
        let input = child.stdin.as_mut().expect("piped stdin");
        let mut sent = input.write_all(&identity);
        identity.fill(0);
        if let Some(mut key) = integration_key {
            sent = sent.and_then(|_| input.write_all(&key));
            key.fill(0);
        }
        if let Err(e) = sent {
            let _ = child.kill();
            let _ = child.wait();
            return Err(e.to_string());
        }
        let stdout = child.stdout.take().ok_or("客户端后台握手不可用")?;
        if let Some(stderr) = child.stderr.take() {
            thread::spawn(move || {
                let mut bytes = log_file.metadata().map(|m| m.len()).unwrap_or(0);
                let mut writer = Some(log_file);
                let mut retry_rotation = std::time::Instant::now();
                for line in BufReader::new(stderr).lines().map_while(Result::ok) {
                    let message: String = line.chars().take(512).collect();
                    if bytes + message.len() as u64 + 1 > 2 * 1024 * 1024 {
                        if std::time::Instant::now() < retry_rotation { continue; }
                        writer.take();
                        let archived = fs::rename(&log, log.with_file_name("runtime.prev.log")).is_ok();
                        writer = log_options.open(&log).ok();
                        if !archived {
                            retry_rotation = std::time::Instant::now() + Duration::from_secs(10);
                            continue;
                        }
                        bytes = 0;
                    }
                    if let Some(file) = writer.as_mut() {
                        if writeln!(file, "{message}").is_err() { continue; }
                    }
                    bytes += message.len() as u64 + 1;
                }
            });
        }
        let (send, receive) = mpsc::channel();
        thread::spawn(move || {
            let mut line = String::new();
            let result = BufReader::new(stdout)
                .read_line(&mut line)
                .map_err(|e| e.to_string())
                .and_then(|_| {
                    serde_json::from_str::<Handshake>(&line)
                        .map_err(|_| "客户端后台未返回有效握手".to_string())
                });
            let _ = send.send(result);
        });
        let ready = receive.recv_timeout(Duration::from_secs(120));
        let handshake = match ready {
            Ok(Ok(value)) => value,
            _ => {
                let _ = child.kill();
                let _ = child.wait();
                return Err("客户端后台启动失败，请检查独立数据目录中的 runtime.log".into());
            }
        };
        let sqlite: Vec<u32> = handshake
            .sqlite
            .split('.')
            .filter_map(|value| value.parse().ok())
            .collect();
        if sqlite.as_slice() < [3, 51, 3].as_slice() {
            let _ = child.kill();
            let _ = child.wait();
            return Err("客户端 SQLite 运行时版本不受支持".into());
        }
        let valid_url = url::Url::parse(&handshake.url).is_ok_and(|url|
            url.scheme() == "http" && url.host_str() == Some("127.0.0.1") && url.port().is_some());
        if handshake.protocol != 1
            || !valid_url
            || !handshake.cookie.starts_with("record_session=")
            || handshake.cookie.contains(['\r', '\n'])
        {
            let _ = child.kill();
            let _ = child.wait();
            return Err("客户端后台握手校验失败".into());
        }
        let input = Mutex::new(child.stdin.take());
        let child = Arc::new(SharedChild::new(child).map_err(|e| e.to_string())?);
        let stopping = Arc::new(AtomicBool::new(false));
        let app = app.clone();
        let exit_log = root.join("runtime.log");
        watch_exit(child.clone(), stopping.clone(), move |status| {
            if let Ok(mut file) = OpenOptions::new().append(true).open(&exit_log) {
                let _ = writeln!(file, "[client-backend] unexpected exit: {status}");
            }
            let _ = app.emit("client-backend-exited", status);
        });
        Ok(Self {
            input,
            child,
            stopping,
            url: handshake.url,
            cookie: handshake.cookie,
            native_root: root.join("audio/native"),
            native_instance,
        })
    }
}

fn watch_exit(child: Arc<SharedChild>, stopping: Arc<AtomicBool>, report: impl FnOnce(String) + Send + 'static) {
    thread::spawn(move || {
        if let Ok(status) = child.wait() {
            if !stopping.load(Ordering::Acquire) {
                report(status.to_string());
            }
        }
    });
}

impl LocalBackend {
    pub fn stop(&self) -> Result<(), String> {
        self.stopping.store(true, Ordering::Release);
        self.input.lock().unwrap_or_else(|error|error.into_inner()).take();
        let child=&self.child;
        for _ in 0..40 {
            if child.try_wait().map_err(|e|e.to_string())?.is_some() {return Ok(());}
            thread::sleep(Duration::from_millis(100));
        }
        if child.kill().is_err() && child.try_wait().map_err(|e|e.to_string())?.is_none() {return Err("记录服务未完全退出，未启动安装；请重启客户端后重试".into());}
        child.wait().map(|_|()).map_err(|e|e.to_string())
    }
}
impl Drop for LocalBackend {
    fn drop(&mut self) {let _=self.stop();}
}
#[cfg(test)]
mod shutdown_tests {
    use super::*;
    #[test]
    fn sudden_backend_exit_reports_the_process_status() {
        #[cfg(unix)]
        let mut command = Command::new("/bin/sh");
        #[cfg(unix)]
        command.args(["-c", "exit 7"]);
        #[cfg(windows)]
        let mut command = Command::new("cmd.exe");
        #[cfg(windows)]
        command.args(["/d", "/c", "exit 7"]);
        let child = Arc::new(SharedChild::spawn(&mut command).unwrap());
        let (send, receive) = mpsc::channel();
        watch_exit(child, Arc::new(AtomicBool::new(false)), move |s| send.send(s).unwrap());
        assert!(receive.recv_timeout(Duration::from_secs(5)).unwrap().contains('7'));
    }

    #[test]
    fn handoff_waits_until_the_owned_backend_has_finished_after_eof() {
        #[cfg(unix)]
        let mut command={let mut command=Command::new("/bin/sh");command.args(["-c","cat >/dev/null; sleep 0.2"]);command};
        #[cfg(windows)]
        let mut command={let mut command=Command::new("powershell.exe");command.args(["-NoProfile","-NonInteractive","-Command","$input | Out-Null; Start-Sleep -Milliseconds 200"]);command};
        let mut child=command.stdin(Stdio::piped()).stdout(Stdio::null()).stderr(Stdio::null()).spawn().unwrap();
        let backend=LocalBackend{input:Mutex::new(child.stdin.take()),child:Arc::new(SharedChild::new(child).unwrap()),stopping:Arc::new(AtomicBool::new(false)),url:String::new(),cookie:String::new(),native_root:std::path::PathBuf::new(),native_instance:String::new()};
        let (send, receive) = mpsc::channel();
        watch_exit(backend.child.clone(), backend.stopping.clone(), move |s| send.send(s).unwrap());
        backend.stop().unwrap();
        assert!(backend.child.try_wait().unwrap().is_some());
        assert!(matches!(receive.recv_timeout(Duration::from_secs(5)), Err(mpsc::RecvTimeoutError::Disconnected)));
        backend.stop().unwrap();
    }
}

// Only the owning native client knows the tunnel credential; it never enters the WebView.
pub fn network_proxy(app: &tauri::AppHandle) -> Option<url::Url> {
    let state = app.try_state::<crate::Client>()?;
    let backend = state._backend.as_ref()?;
    let mut url = url::Url::parse(&backend.url).ok()?;
    url.set_username("lingji").ok()?;
    url.set_password(Some(&backend.native_instance)).ok()?;
    Some(url)
}
