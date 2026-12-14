use crate::menu_status::{present, Presentation, Report, UpdatePresentation};
use std::sync::Mutex;
use std::time::{Duration, Instant};
use tauri::{
    menu::{CheckMenuItem, IsMenuItem, Menu, MenuItem, PredefinedMenuItem},
    tray::{MouseButton, MouseButtonState, TrayIcon, TrayIconBuilder, TrayIconEvent},
    AppHandle, Emitter, Manager, Wry,
};

pub struct StatusBar {
    tray: TrayIcon<Wry>,
    menu: Menu<Wry>,
    report: Mutex<Option<(Report, Instant)>>,
    changed: tokio::sync::Notify,
    last: Mutex<Option<Presentation>>,
    record: MenuItem<Wry>,
    status: MenuItem<Wry>,
    connection: MenuItem<Wry>,
    queue: MenuItem<Wry>,
    pause: MenuItem<Wry>,
    resume: MenuItem<Wry>,
    finish: MenuItem<Wry>,
    settings: MenuItem<Wry>,
    update_check: MenuItem<Wry>,
    update_background: CheckMenuItem<Wry>,
    update_install: MenuItem<Wry>,
    last_update: Mutex<Option<UpdatePresentation>>,
}

pub(crate) fn show(app: &AppHandle) {
    crate::resident::show(app);
}

impl StatusBar {
    pub fn new(app: &AppHandle, api_origin: &str) -> tauri::Result<Self> {
        let item = |id: &str, label: &str, enabled: bool| {
            MenuItem::with_id(app, id, label, enabled, None::<&str>)
        };
        let version = item(
            "status-version",
            &format!("聆记 · {}", crate::preview_updates::PRODUCT_VERSION.trim()),
            false,
        )?;
        let server = item("status-server", &format!("服务：{api_origin}"), false)?;
        let record = item("status-record", "未选择会议", false)?;
        let status = item("status-capture", "正在读取会议状态…", false)?;
        let connection = item("status-connection", "后台状态待确认", false)?;
        let queue = item("status-queue", "待上传音频：待确认", false)?;
        let open = item("status-open", "打开聆记", true)?;
        let pause = item("status-pause", "暂停记录", false)?;
        let resume = item("status-resume", "继续本场", false)?;
        let finish = item("status-finish", "结束本场…", false)?;
        let settings = item("status-settings", "设置与诊断…", false)?;
        let update_check = item("status-update-check", "检查更新…", false)?;
        let update_background = CheckMenuItem::with_id(
            app,
            "status-update-background",
            "自动下载更新",
            false,
            false,
            None::<&str>,
        )?;
        let update_install = item("status-update-install", "重启更新", false)?;
        let hide = item("status-hide", "隐藏窗口", true)?;
        let quit = item("status-quit", "退出聆记…", true)?;
        let first = PredefinedMenuItem::separator(app)?;
        let second = PredefinedMenuItem::separator(app)?;
        let third = PredefinedMenuItem::separator(app)?;
        let updates_separator = PredefinedMenuItem::separator(app)?;
        let menu = Menu::with_items(
            app,
            &[
                &version,
                &server,
                &record,
                &status,
                &connection,
                &queue,
                &first,
                &open,
                &pause,
                &resume,
                &finish,
                &second,
                &settings,
                &updates_separator,
                &update_check,
                &hide,
                &third,
                &quit,
            ],
        )?;
        let tray = TrayIconBuilder::with_id("lingji-status")
            .icon(if cfg!(target_os = "macos") { tauri::include_image!("icons/menu-bar.png") } else { tauri::include_image!("icons/tray.png") })
            .icon_as_template(cfg!(target_os = "macos"))
            .tooltip("聆记 · 打开会议或右键查看状态")
            .menu(&menu)
            .show_menu_on_left_click(cfg!(target_os = "linux"))
            .on_tray_icon_event(|tray, event| {
                if let TrayIconEvent::Click {
                    button: MouseButton::Left,
                    button_state: MouseButtonState::Up,
                    ..
                } = event
                {
                    show(tray.app_handle());
                }
            })
            .on_menu_event(|app, event| match event.id.as_ref() {
                "status-open" => show(app),
                "status-hide" => {
                    if let Some(w) = app.get_webview_window("main") {
                        let _ = w.hide();
                    }
                }
                "status-quit" => crate::resident::request_quit(app),
                "status-pause"
                | "status-resume"
                | "status-finish"
                | "status-settings"
                | "status-update-check"
                | "status-update-background"
                | "status-update-install" => {
                    if !app.state::<crate::Client>().resident.renderer_ready() && ["status-pause","status-resume","status-finish"].contains(&event.id.as_ref()) {
                        if event.id.as_ref() == "status-resume" { show(app); }
                        let handle=app.clone(); let action=if event.id.as_ref()=="status-finish" {"finish"} else {"toggle"};
                        tauri::async_runtime::spawn(async move { if let Err(error)=crate::recording_widget::native_action(&handle,action).await { eprintln!("[native-control] {error}"); } });
                        return;
                    }
                    show(app);
                    if let Some(w) = app.get_webview_window("main") {
                        let _ = w.emit("client-menu-action", event.id.as_ref());
                    }
                }
                _ => {}
            })
            .build(app)?;
        #[cfg(target_os = "macos")]
        tray.with_inner_tray_icon(|inner| {
            let Some(mtm) = objc2::MainThreadMarker::new() else { return; };
            if let Some(image) = inner.ns_status_item().and_then(|item| item.button(mtm)).and_then(|button| button.image()) {
                // Keep the padded mark aligned with the system-sized menu icons.
                let mut size = image.size();
                size.width *= 18.0 / size.height;
                size.height = 18.0;
                image.setSize(size);
                #[cfg(feature = "smoke-test")]
                assert_eq!(image.size().height, 18.0);
            }
        })?;
        Ok(Self {
            tray,
            menu,
            report: Mutex::new(None),
            changed: tokio::sync::Notify::new(),
            last: Mutex::new(None),
            record,
            status,
            connection,
            queue,
            pause,
            resume,
            finish,
            settings,
            update_check,
            update_background,
            update_install,
            last_update: Mutex::new(None),
        })
    }
    pub fn report(&self, report: Report) {
        let mut last = self.report.lock().unwrap();
        let changed = last.as_ref().is_none_or(|(prior, time)| *prior != report || time.elapsed() >= prior.display_ttl(false));
        *last = Some((report, Instant::now()));
        if changed { self.request_refresh(); }
    }
    pub fn request_refresh(&self) {
        self.changed.notify_one();
    }
    pub fn fresh(&self, active: bool) -> bool {
        self.report.lock().unwrap().as_ref().is_some_and(|(report, time)|
            time.elapsed() < report.display_ttl(active))
    }
    pub fn fresh_idle(&self) -> bool {
        self.report.lock().unwrap().as_ref().is_some_and(|(report, time)|
            report.idle() && time.elapsed() < report.display_ttl(false))
    }
    pub async fn wait_for_refresh(&self, active: bool) {
        let delay = if active { Duration::from_secs(1) } else {
            let last = self.report.lock().unwrap();
            match last.as_ref() {
                Some((report, time)) if report.idle() => {
                    let remaining = report.display_ttl(false).saturating_sub(time.elapsed());
                    if remaining.is_zero() { Duration::from_secs(13) } else { remaining }
                }
                _ => Duration::from_secs(2),
            }
        };
        let _ = tokio::time::timeout(delay, self.changed.notified()).await;
    }
    pub fn has_pending(&self) -> bool {
        self.report
            .lock()
            .unwrap()
            .as_ref()
            .is_some_and(|(r, _)| r.pending_count != Some(0))
    }
    fn update_item_visibility(
        &self,
        item: &dyn IsMenuItem<Wry>,
        after: &str,
        visible: bool,
    ) -> tauri::Result<()> {
        let items = self.menu.items()?;
        let kind = item.kind();
        let exists = items.iter().any(|existing| existing.id() == kind.id());
        if visible && !exists {
            let position = items
                .iter()
                .position(|existing| existing.id().as_ref() == after)
                .map_or(items.len(), |index| index + 1);
            self.menu.insert(item, position)?;
        } else if !visible && exists {
            self.menu.remove(item)?;
        }
        Ok(())
    }
    fn apply_update_presentation(&self, updates: &UpdatePresentation) -> tauri::Result<()> {
        self.update_check.set_text(&updates.check_label)?;
        self.update_install.set_text(&updates.install_label)?;
        self.update_check.set_enabled(updates.check)?;
        self.update_background.set_enabled(updates.background)?;
        self.update_background.set_checked(updates.auto_download)?;
        self.update_install.set_enabled(updates.install)?;
        self.update_item_visibility(
            &self.update_background,
            "status-update-check",
            updates.background_visible,
        )?;
        self.update_item_visibility(
            &self.update_install,
            if updates.background_visible {
                "status-update-background"
            } else {
                "status-update-check"
            },
            updates.install_visible,
        )?;
        Ok(())
    }
    pub fn refresh(&self, native_active: bool, updates: UpdatePresentation) {
        {
            let mut last = self.last_update.lock().unwrap();
            if last.as_ref() != Some(&updates) {
                if self.apply_update_presentation(&updates).is_ok() {
                    *last = Some(updates);
                }
            }
        }
        let guard = self.report.lock().unwrap();
        let empty = Report::default();
        let (report, fresh) = guard
            .as_ref()
            .map(|(r, time)| (r, time.elapsed() < r.display_ttl(native_active)))
            .unwrap_or((&empty, false));
        let view = present(report, native_active, fresh);
        drop(guard);
        {
            let mut last = self.last.lock().unwrap();
            if last.as_ref() == Some(&view) {
                return;
            }
            *last = Some(view.clone());
        }
        let _ = self.tray.set_title(Some(&view.title));
        let _ = self
            .tray
            .set_tooltip(Some(format!("聆记 · {} · {}", view.status, view.queue)));
        let _ = self.record.set_text(&view.record);
        let _ = self.status.set_text(&view.status);
        let _ = self.connection.set_text(&view.connection);
        let _ = self.queue.set_text(&view.queue);
        let _ = self.pause.set_enabled(view.pause);
        let _ = self.resume.set_enabled(view.resume);
        let _ = self.finish.set_enabled(view.finish);
        let _ = self.settings.set_enabled(view.settings);
    }
}
