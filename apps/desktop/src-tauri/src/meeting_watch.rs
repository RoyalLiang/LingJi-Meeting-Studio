use serde::Serialize;
use std::sync::{
    atomic::{AtomicU64, Ordering},
    Arc, Mutex,
};
use tauri::{AppHandle, Emitter};

#[derive(Default)]
pub struct MeetingWatch {
    generation: Arc<AtomicU64>,
    worker: Mutex<Option<(String, std::thread::Thread)>>,
}
#[derive(Clone, Serialize)]
#[serde(rename_all = "camelCase")]
struct Signal {
    token: String,
    sampled_at: u64,
    input: bool,
    output: bool,
    error: Option<String>,
    #[cfg(target_os = "macos")]
    targets: Vec<TargetActivity>,
}
impl MeetingWatch {
    #[cfg(target_os = "macos")]
    pub fn active(&self) -> bool {
        self.worker.lock().map(|worker| worker.is_some()).unwrap_or(true)
    }

    pub fn configure(
        &self,
        app: AppHandle,
        enabled: bool,
        browser: bool,
        feishu: bool,
        token: String,
    ) -> Result<bool, String> {
        if !cfg!(any(target_os = "macos", target_os = "windows")) {
            return Ok(false);
        }
        let mut current = self.worker.lock().map_err(|_| "监听状态不可用")?;
        if !enabled {
            if current.as_ref().is_some_and(|(active, _)| active == &token) {
                self.generation.fetch_add(1, Ordering::SeqCst);
                if let Some((_, worker)) = current.take() { worker.unpark(); }
            }
            return Ok(true);
        }
        if token.is_empty() || token.len() > 80 || (!browser && !feishu) {
            return Err("请选择监听目标".into());
        }
        let version = self.generation.fetch_add(1, Ordering::SeqCst) + 1;
        let generation = self.generation.clone();
        if let Some((_, worker)) = current.take() { worker.unpark(); }
        let key = token.clone();
        let handle = std::thread::Builder::new().name("lingji-meeting-watch".into()).spawn(move || {
            while generation.load(Ordering::SeqCst) == version {
                let result = sample(browser, feishu);
                #[cfg(target_os = "macos")]
                let (input, output, error, targets) = match result {
                    Ok(targets) => (
                        targets.iter().any(|target| target.input),
                        targets.iter().any(|target| target.output),
                        None,
                        targets,
                    ),
                    Err(_) => (false, false, Some("audio_activity_unavailable".into()), vec![]),
                };
                #[cfg(not(target_os = "macos"))]
                let (input, output, error) = match result {
                    Ok((input, output)) => (input, output, None),
                    Err(_) => (false, false, Some("audio_activity_unavailable".into())),
                };
                let sampled_at = std::time::SystemTime::now()
                    .duration_since(std::time::UNIX_EPOCH)
                    .unwrap_or_default()
                    .as_millis() as u64;
                if generation.load(Ordering::SeqCst) != version {
                    break;
                }
                let _ = app.emit_to(
                    "main",
                    "meeting-activity",
                    Signal {
                        token: token.clone(),
                        sampled_at,
                        input,
                        output,
                        error,
                        #[cfg(target_os = "macos")]
                        targets,
                    },
                );
                // A stop or replacement releases the sleeper immediately.
                if generation.load(Ordering::SeqCst) == version {
                    std::thread::park_timeout(std::time::Duration::from_secs(2));
                }
            }
        }).map_err(|error| error.to_string())?;
        *current = Some((key, handle.thread().clone()));
        Ok(true)
    }
}
impl Drop for MeetingWatch {
    fn drop(&mut self) {
        self.generation.fetch_add(1, Ordering::SeqCst);
        if let Ok(Some((_, worker))) = self.worker.get_mut() { worker.unpark(); }
    }
}
#[cfg(any(test, target_os = "macos"))]
fn selected(bundle: &str, browser: bool, feishu: bool) -> Option<&'static str> {
    match bundle {
        "com.google.Chrome" | "com.google.Chrome.helper" | "com.google.Chrome.helper.renderer"
            if browser => Some("chrome"),
        "com.microsoft.edgemac" | "com.microsoft.edgemac.helper" | "com.microsoft.edgemac.helper.renderer"
            if browser => Some("edge"),
        "com.electron.lark" | "com.electron.lark.helper" | "com.electron.lark.helper.renderer"
        | "com.electron.lark.helper.plugin" | "com.electron.lark.iron"
        | "com.bytedance.macos.feishu" | "com.bytedance.macos.feishu.helper"
        | "com.bytedance.macos.feishu.helper.renderer" | "com.bytedance.macos.feishu.helper.plugin"
        | "com.bytedance.macos.feishu.iron" if feishu => Some("feishu"),
        _ => None,
    }
}

#[cfg(target_os = "macos")]
#[derive(Clone, Debug, Serialize, PartialEq)]
struct TargetActivity {
    app: &'static str,
    input: bool,
    output: bool,
    pids: Vec<i32>,
}

#[cfg(not(any(target_os = "macos", target_os = "windows")))]
fn sample(_browser: bool, _feishu: bool) -> Result<(bool, bool), String> {
    Err("unsupported".into())
}
#[cfg(target_os = "macos")]
fn sample(browser: bool, feishu: bool) -> Result<Vec<TargetActivity>, String> {
    macos::sample(browser, feishu)
}

#[cfg(any(test, target_os = "windows"))]
fn windows_session_pid(status: i32, pid: u32) -> Result<Option<u32>, &'static str> {
    // WASAPI can return a success code with the creator PID for a cross-process session.
    if status < 0 {
        return Err("audio_process_identity_unavailable");
    }
    Ok((pid != 0 && pid != std::process::id()).then_some(pid))
}

#[cfg(any(test, target_os = "windows"))]
fn selected_windows(path: &str, browser: bool, feishu: bool) -> bool {
    let name = path
        .rsplit(['\\', '/'])
        .next()
        .unwrap_or("")
        .to_ascii_lowercase();
    (browser && ["chrome.exe", "msedge.exe"].contains(&name.as_str()))
        || (feishu && ["feishu.exe", "lark.exe"].contains(&name.as_str()))
}
#[cfg(target_os = "windows")]
#[path = "meeting_watch_windows.rs"]
mod windows;
#[cfg(target_os = "windows")]
fn sample(browser: bool, feishu: bool) -> Result<(bool, bool), String> {
    windows::sample(browser, feishu)
}

#[cfg(target_os = "macos")]
mod macos {
    use std::{ffi::c_void, ptr::null};
    #[repr(C)]
    struct Address {
        selector: u32,
        scope: u32,
        element: u32,
    }
    type Ref = *const c_void;
    #[link(name = "CoreAudio", kind = "framework")]
    extern "C" {
        fn AudioObjectGetPropertyDataSize(
            object: u32,
            address: *const Address,
            qualifier_size: u32,
            qualifier: *const c_void,
            size: *mut u32,
        ) -> i32;
        fn AudioObjectGetPropertyData(
            object: u32,
            address: *const Address,
            qualifier_size: u32,
            qualifier: *const c_void,
            size: *mut u32,
            data: *mut c_void,
        ) -> i32;
    }
    #[link(name = "CoreFoundation", kind = "framework")]
    extern "C" {
        fn CFStringGetCString(value: Ref, buffer: *mut i8, size: isize, encoding: u32) -> u8;
        fn CFRelease(value: Ref);
    }
    fn address(selector: [u8; 4]) -> Address {
        Address {
            selector: u32::from_be_bytes(selector),
            scope: u32::from_be_bytes(*b"glob"),
            element: 0,
        }
    }
    unsafe fn property<T: Default>(object: u32, selector: [u8; 4]) -> Result<T, String> {
        let mut value = T::default();
        let mut size = std::mem::size_of::<T>() as u32;
        let status = AudioObjectGetPropertyData(
            object,
            &address(selector),
            0,
            null(),
            &mut size,
            (&mut value as *mut T).cast(),
        );
        if status != 0 || size as usize != std::mem::size_of::<T>() {
            return Err("audio_property_unavailable".into());
        }
        Ok(value)
    }
    // A background process with no bundle ID and proven idle IO cannot
    // be keeping a meeting alive. Preserve uncertainty for all other cases.
    unsafe fn possibly_active(object: u32) -> bool {
        property::<u32>(object, *b"piri") != Ok(0) || property::<u32>(object, *b"piro") != Ok(0)
    }

    pub(super) fn sample(browser: bool, feishu: bool) -> Result<Vec<super::TargetActivity>, String> {
        unsafe {
            let mut size = 0;
            if AudioObjectGetPropertyDataSize(1, &address(*b"prs#"), 0, null(), &mut size) != 0
                || size % 4 != 0
                || size > 1024 * 1024
            {
                return Err("audio_processes_unavailable".into());
            }
            let mut objects = vec![0u32; size as usize / 4];
            if AudioObjectGetPropertyData(
                1,
                &address(*b"prs#"),
                0,
                null(),
                &mut size,
                objects.as_mut_ptr().cast(),
            ) != 0
                || size % 4 != 0
                || size as usize > objects.len() * 4
            {
                return Err("audio_processes_unavailable".into());
            }
            objects.truncate(size as usize / 4);
            let mut targets: Vec<super::TargetActivity> = Vec::new();
            let mut unknown = false;
            let mut selected_unknown = false;
            for object in objects {
                let Ok(pid) = property::<i32>(object, *b"ppid") else { unknown |= possibly_active(object); continue };
                if pid <= 0 {
                    unknown |= possibly_active(object);
                    continue;
                }
                if pid as u32 == std::process::id() {
                    continue;
                }
                let mut bundle: Ref = null();
                let mut bytes = std::mem::size_of::<Ref>() as u32;
                if AudioObjectGetPropertyData(
                    object,
                    &address(*b"pbid"),
                    0,
                    null(),
                    &mut bytes,
                    (&mut bundle as *mut Ref).cast(),
                ) != 0
                    || bundle.is_null()
                {
                    unknown |= possibly_active(object);
                    continue;
                }
                let mut name = [0i8; 1024];
                let valid =
                    CFStringGetCString(bundle, name.as_mut_ptr(), name.len() as isize, 0x0800_0100)
                        != 0;
                // CoreAudio transfers ownership of the bundle CFString to the caller.
                CFRelease(bundle);
                if !valid {
                    unknown |= possibly_active(object);
                    continue;
                }
                let id = std::ffi::CStr::from_ptr(name.as_ptr()).to_string_lossy();
                let Some(app) = super::selected(&id, browser, feishu) else { continue };
                let input = property::<u32>(object, *b"piri");
                let output = property::<u32>(object, *b"piro");
                let (Ok(input), Ok(output)) = (input, output) else {
                    selected_unknown = true;
                    continue;
                };
                if input == 0 && output == 0 { continue; }
                if let Some(target) = targets.iter_mut().find(|target| target.app == app) {
                    target.input |= input != 0;
                    target.output |= output != 0;
                    if !target.pids.contains(&pid) { target.pids.push(pid); }
                } else {
                    targets.push(super::TargetActivity { app, input: input != 0, output: output != 0, pids: vec![pid] });
                }
            }
            if selected_unknown || (unknown && targets.is_empty()) {
                return Err("audio_process_identity_unavailable".into());
            }
            Ok(targets)
        }
    }
}
#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn windows_shared_session_keeps_the_creator_pid() {
        assert_eq!(windows_session_pid(0x0889000d, 123), Ok(Some(123)));
        assert_eq!(windows_session_pid(0, 123), Ok(Some(123)));
        assert!(windows_session_pid(-1, 123).is_err());
        assert_eq!(windows_session_pid(0, 0), Ok(None));
        assert_eq!(windows_session_pid(0, std::process::id()), Ok(None));
    }
    #[test]
    fn windows_targets_use_exact_executable_names_and_selected_categories() {
        assert!(selected_windows(
            r"C:\Program Files\Google\Chrome\Application\chrome.exe",
            true,
            false
        ));
        assert!(selected_windows(
            r"C:\Users\Test\Feishu\Feishu.exe",
            false,
            true
        ));
        assert!(selected_windows(r"C:\Apps\MSedge.EXE", true, false));
        assert!(!selected_windows(r"C:\Apps\chrome.exe", false, true));
        for path in [
            "tts-client.exe",
            "chrome-helper.exe",
            "notchrome.exe",
            "Feishu.exe.bak",
            "chrome.exe/other.exe",
        ] {
            assert!(!selected_windows(path, true, true));
        }
    }
    #[test]
    fn targets_exclude_self_safari_and_notification_helpers() {
        assert_eq!(selected("com.google.Chrome.helper", true, false), Some("chrome"));
        assert_eq!(selected("com.microsoft.edgemac.helper", true, false), Some("edge"));
        for suffix in ["", ".helper", ".helper.renderer", ".helper.plugin", ".iron"] {
            let bundle = format!("com.bytedance.macos.feishu{suffix}");
            assert_eq!(selected(&bundle, false, true), Some("feishu"));
            assert_eq!(selected(&bundle, true, false), None);
        }
        assert_eq!(selected("com.electron.lark.helper.renderer", false, true), Some("feishu"));
        assert_eq!(selected("com.google.Chrome.helper", false, true), None);
        for id in [
            "com.citrolabs.ego.lite",
            "com.apple.WebKit.WebContent",
            "com.google.Chrome.framework.AlertNotificationService",
            "com.electron.lark-spoof",
            "com.bytedance.macos.feishu-notifier",
            "com.bytedance.macos.feishu.iron.other",
        ] {
            assert_eq!(selected(id, true, true), None);
        }
    }
}
