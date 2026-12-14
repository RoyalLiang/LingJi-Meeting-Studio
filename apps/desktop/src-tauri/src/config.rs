use fs2::FileExt;
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use std::{
    collections::BTreeMap,
    fs::{self, File, OpenOptions},
    net::TcpListener,
    path::{Path, PathBuf},
};

#[derive(Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Config {
    pub api_url: String,
}
pub struct ClientLock(File);

impl Drop for ClientLock {
    fn drop(&mut self) {
        // A forked helper may briefly retain a duplicate handle during desktop restart.
        let _ = FileExt::unlock(&self.0);
    }
}

pub struct Binding {
    pub listener: TcpListener,
    pub origin: String,
    pub profile: PathBuf,
    pub store_id: [u8; 16],
    pub _lock: ClientLock,
}

pub fn api_origin(value: &str) -> Result<String, String> {
    let url = url::Url::parse(value).map_err(|_| "服务地址无效")?;
    let loopback = matches!(url.host_str(), Some("localhost" | "127.0.0.1" | "[::1]"));
    if !(url.scheme() == "https" || (url.scheme() == "http" && loopback))
        || !url.username().is_empty()
        || url.password().is_some()
        || url.query().is_some()
        || url.fragment().is_some()
        || url.path() != "/"
    {
        return Err("API 地址须为 HTTPS 根地址，本机开发可使用 http://127.0.0.1:3030；不得包含账户、路径、查询或片段".into());
    }
    Ok(url.origin().ascii_serialization())
}

pub fn read_config(directory: &Path) -> Result<Config, String> {
    let value = if let Ok(value) = std::env::var("TTS_RECORD_API_URL") {
        value
    } else {
        let path = directory.join("client.json");
        if path.exists() {
            serde_json::from_slice::<Config>(&fs::read(path).map_err(|e| e.to_string())?)
                .map_err(|e| e.to_string())?
                .api_url
        } else {
            "http://127.0.0.1:3030".into()
        }
    };
    Ok(Config {
        api_url: api_origin(&value)?,
    })
}

pub fn acquire_lock(directory: &Path) -> Result<ClientLock, String> {
    fs::create_dir_all(directory).map_err(|e| e.to_string())?;
    let lock = OpenOptions::new()
        .read(true)
        .write(true)
        .create(true)
        .truncate(false)
        .open(directory.join("client.lock"))
        .map_err(|e| e.to_string())?;
    lock.try_lock_exclusive()
        .map_err(|_| "此客户端已打开，请使用已有窗口".to_string())?;
    Ok(ClientLock(lock))
}

#[cfg(test)]
pub fn bind(directory: &Path, api_url: &str) -> Result<Binding, String> {
    bind_with_lock(directory, api_url, acquire_lock(directory)?)
}

fn unavailable_port(error: &std::io::Error) -> bool {
    // Winsock reports WSAEACCES for excluded or exclusively bound ports.
    error.kind() == std::io::ErrorKind::AddrInUse
        || (cfg!(windows) && error.raw_os_error() == Some(10013))
}

pub fn bind_with_lock(directory: &Path, api_url: &str, lock: ClientLock) -> Result<Binding, String> {
    let registry = directory.join("profiles.json");
    let mut profiles: BTreeMap<String, u16> = if registry.exists() {
        serde_json::from_slice(&fs::read(&registry).map_err(|e| e.to_string())?)
            .map_err(|e| e.to_string())?
    } else {
        BTreeMap::new()
    };
    let hash = Sha256::digest(api_url.as_bytes());
    let listener = if let Some(port) = profiles.get(api_url) {
        // A terminating helper can briefly inherit the listener on a profile restart.
        let deadline = std::time::Instant::now() + std::time::Duration::from_millis(300);
        loop {
            match TcpListener::bind(("127.0.0.1", *port)) {
                Ok(listener) => break listener,
                Err(e) if e.kind() == std::io::ErrorKind::AddrInUse && std::time::Instant::now() < deadline => {
                    std::thread::sleep(std::time::Duration::from_millis(20));
                }
                Err(e) if e.kind() == std::io::ErrorKind::AddrInUse => return Err(format!("本机端口 {port} 被占用；请释放此端口后重试。为保留离线队列，客户端不会自动更换来源地址。")),
                Err(e) => return Err(e.to_string()),
            }
        }
    } else {
        let start = 49_152 + u16::from_le_bytes([hash[0], hash[1]]) % 16_384;
        let mut available = None;
        for n in 0..16_384 {
            let port = 49_152 + ((u32::from(start - 49_152) + n) % 16_384) as u16;
            if profiles.values().any(|value| *value == port) { continue; }
            match TcpListener::bind(("127.0.0.1", port)) {
                Ok(listener) => { available = Some(listener); break; }
                Err(error) if unavailable_port(&error) => continue,
                Err(error) => return Err(format!("本机会议服务无法绑定端口：{error}")),
            }
        }
        available.ok_or("没有可用的本机会议服务端口")?
    };
    let port = listener.local_addr().map_err(|error| error.to_string())?.port();
    listener.set_nonblocking(true).map_err(|e| e.to_string())?;
    profiles.insert(api_url.to_string(), port);
    fs::write(
        registry.with_extension("tmp"),
        serde_json::to_vec_pretty(&profiles).unwrap(),
    )
    .map_err(|e| e.to_string())?;
    fs::rename(registry.with_extension("tmp"), registry).map_err(|e| e.to_string())?;
    let profile = directory.join("profiles").join(format!("{:x}", hash));
    fs::create_dir_all(&profile).map_err(|e| e.to_string())?;
    Ok(Binding {
        listener,
        origin: format!("http://127.0.0.1:{port}"),
        profile,
        store_id: hash[..16].try_into().unwrap(),
        _lock: lock,
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn skips_windows_excluded_ports_during_initial_allocation() {
        use std::io::{Error, ErrorKind};
        assert!(unavailable_port(&Error::from(ErrorKind::AddrInUse)));
        assert_eq!(
            unavailable_port(&Error::from_raw_os_error(10013)),
            cfg!(windows)
        );
        assert!(!unavailable_port(&Error::from(ErrorKind::PermissionDenied)));
    }
    #[test]
    fn rejects_unsafe_urls() {
        for url in [
            "file:///a",
            "http://example.com",
            "https://a:b@example.com",
            "https://example.com/api",
            "https://example.com/?token=x",
            "https://example.com/#x",
        ] {
            assert!(api_origin(url).is_err(), "{url}");
        }
        assert_eq!(
            api_origin("https://example.com/").unwrap(),
            "https://example.com"
        );
        assert!(api_origin("http://127.0.0.1:3030").is_ok());
    }
    #[test]
    fn profiles_survive_restart_and_do_not_reuse_origins() {
        let root = std::env::temp_dir().join(format!("tts-profile-{}", std::process::id()));
        let _ = fs::remove_dir_all(&root);
        let first = bind(&root, "https://a.test").unwrap();
        let origin = first.origin.clone();
        assert!(bind(&root, "https://b.test").is_err());
        #[cfg(unix)]
        let _inherited_handle = first._lock.0.try_clone().unwrap();
        let retained_listener = first.listener.try_clone().unwrap();
        drop(first);
        let releasing = std::thread::spawn(move || {
            std::thread::sleep(std::time::Duration::from_millis(60));
            drop(retained_listener);
        });
        let second = bind(&root, "https://a.test").unwrap();
        releasing.join().unwrap();
        assert_eq!(origin, second.origin);
        drop(second);
        let third = bind(&root, "https://b.test").unwrap();
        assert_ne!(origin, third.origin);
        drop(third);
        fs::remove_dir_all(root).unwrap();
    }
    #[test]
    fn fresh_profile_skips_occupied_port_but_registered_origin_stays_fixed() {
        let root = tempfile::tempdir().unwrap();
        let (api, occupied) = (0..128).find_map(|i| {
            let api = format!("https://fresh-profile-{i}.test");
            let hash = Sha256::digest(api.as_bytes());
            let initial = 49_152 + u16::from_le_bytes([hash[0], hash[1]]) % 16_384;
            TcpListener::bind(("127.0.0.1", initial)).ok().map(|listener| (api, listener))
        }).expect("reserve a fresh profile's initial port");
        let first = bind(root.path(), &api).unwrap();
        assert_ne!(first.listener.local_addr().unwrap(), occupied.local_addr().unwrap());

        // Keep the registered port occupied throughout, without racing another bind.
        let _blocker = first.listener;
        drop(first._lock);
        let lock = acquire_lock(root.path()).unwrap();
        assert!(bind_with_lock(root.path(), &api, lock).is_err());
    }

}
