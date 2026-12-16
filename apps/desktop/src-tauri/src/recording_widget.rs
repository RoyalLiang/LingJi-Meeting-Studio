use crate::{resident, Client};
use serde::{Deserialize, Serialize};
use std::sync::Mutex;
use tauri::{AppHandle, Emitter, Manager, State, WebviewUrl, WebviewWindow};
use tauri_plugin_dialog::{DialogExt, MessageDialogButtons};

pub fn native_heartbeat(app: &AppHandle) {
    let client = app.state::<Client>();
    let Some(status) = client.captures.native_status() else { return; };
    let report = Report { recording:status.recording,microphone_on:status.microphone_on,paused:status.paused,can_resume:status.can_resume,busy:false,suppress_auto_minimize:false,duration_ms:status.duration_ms,rms:status.rms };
    let widget = app.state::<RecordingWidget>();
    let mut notify = true;
    let hide = widget.0.lock().is_ok_and(|mut widget| {
        notify = widget.needs_report(&report);
        let hide = widget.active() && !report.recording && !report.paused;
        widget.update(report.clone());
        hide
    });
    if hide { hide_floating(app); }
    if notify { let _ = app.emit_to("recording-widget", "recording-widget-state", report); }
    // The native backlog cannot establish that the renderer's queued audio is empty.
    let pending_count = (status.pending_count > 0).then_some(status.pending_count);
    client.menu_bar.report(crate::menu_status::Report { authenticated:true,record_title:"当前会议".into(),capture:if status.recording {"recording"} else if status.paused {"paused"} else {"sealed"}.into(),recording:status.recording,busy:false,pending_count,connection:"local".into() });
}

const WIDTH: f64 = 340.0;
const HEIGHT: f64 = 42.0;
const TOP_GAP: f64 = 16.0;

fn dock_position(area: &tauri::PhysicalRect<i32, u32>, scale: f64) -> tauri::PhysicalPosition<i32> {
    let width = (WIDTH * scale).round() as u32;
    tauri::PhysicalPosition::new(
        area.position.x + (area.size.width.saturating_sub(width) / 2) as i32,
        area.position.y + (TOP_GAP * scale).round() as i32,
    )
}

fn dock(reference: &WebviewWindow, floating: &WebviewWindow) -> Result<(), String> {
    let monitor = match reference.current_monitor().map_err(|e| e.to_string())? {
        Some(monitor) => Some(monitor),
        None => reference.primary_monitor().map_err(|e| e.to_string())?,
    };
    if let Some(monitor) = monitor {
        let position = dock_position(monitor.work_area(), monitor.scale_factor());
        if floating.outer_position().map_err(|e| e.to_string())? != position {
            floating.set_position(position).map_err(|e| e.to_string())?;
        }
    }
    Ok(())
}

#[derive(Clone, Debug, Default, Deserialize, Serialize, PartialEq)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct Report {
    pub recording: bool,
    pub microphone_on: bool,
    pub paused: bool,
    pub can_resume: bool,
    pub busy: bool,
    #[serde(default)]
    pub suppress_auto_minimize: bool,
    pub duration_ms: u64,
    pub rms: f64,
}
#[derive(Default)]
struct Widget {
    report: Report,
    pending_start: bool,
    ready: bool,
    creating: bool,
    #[cfg(feature = "smoke-test")]
    hold_ready: bool,
}
impl Widget {
    fn active(&self) -> bool { self.report.recording || self.report.paused || self.report.busy }
    fn needs_report(&self, next: &Report) -> bool {
        next.recording || next.busy || self.pending_start || &self.report != next
    }
    fn update(&mut self, report: Report) -> bool {
        if report.recording && !self.report.recording && !report.suppress_auto_minimize {
            self.pending_start = true;
        }
        if report.suppress_auto_minimize || (!report.recording && !report.paused) {
            self.pending_start = false;
        }
        let open = self.pending_start && self.ready && !report.busy && !report.suppress_auto_minimize;
        self.report = report;
        open
    }
    fn hidden(&mut self) -> bool {
        self.pending_start = self.report.recording || self.report.paused;
        self.pending_start
    }
    fn restored(&mut self) {
        self.pending_start = false;
    }
}
#[derive(Default)]
pub struct RecordingWidget(Mutex<Widget>);

#[cfg(feature = "smoke-test")]
impl RecordingWidget {
    pub fn hold_ready(&self) {
        if let Ok(mut widget) = self.0.lock() {
            widget.hold_ready = true;
            widget.ready = false;
        }
    }
    pub fn recording(&self) -> bool {
        self.0
            .lock()
            .is_ok_and(|widget| widget.report.recording && !widget.report.busy)
    }
    pub fn ready(&self) -> bool {
        self.0.lock().is_ok_and(|widget| widget.ready)
    }
    pub fn can_resume(&self) -> bool {
        self.0.lock().is_ok_and(|widget| widget.report.can_resume)
    }
    pub fn duration_ms(&self) -> u64 {
        self.0
            .lock()
            .map(|widget| widget.report.duration_ms)
            .unwrap_or(0)
    }
}

fn hide_floating(app: &AppHandle) {
    let handle = app.clone();
    let _ = app.run_on_main_thread(move || {
        if let Some(floating) = handle.get_webview_window("recording-widget") {
            let _ = floating.hide();
        }
    });
}

#[tauri::command]
pub async fn recording_widget_update(
    app: AppHandle,
    window: WebviewWindow,
    client: State<'_, Client>,
    widget: State<'_, RecordingWidget>,
    report: Report,
) -> Result<(), String> {
    crate::authorize(&window, &client)?;
    if !report.rms.is_finite()
        || !(0.0..=1.0).contains(&report.rms)
        || (report.recording && report.paused)
    {
        return Err("invalid recording status".into());
    }
    let (open, was_active) = {
        let mut current = widget.0.lock().map_err(|_| "recording status unavailable")?;
        if !current.needs_report(&report) { return Ok(()); }
        let active = current.active();
        (current.update(report.clone()), active)
    };
    if report.recording || report.paused || report.busy {
        prepare(&app, &client)?;
    }
    app.emit_to("recording-widget", "recording-widget-state", report.clone())
        .map_err(|e| e.to_string())?;
    if open {
        show_when_ready(&app).await?;
    }
    if was_active && !report.recording && !report.paused && !report.busy {
        hide_floating(&app);
    }
    Ok(())
}
pub fn prepare(app: &AppHandle, client: &Client) -> Result<(), String> {
    if app.get_webview_window("recording-widget").is_some() {
        return Ok(());
    }
    let state = app.state::<RecordingWidget>();
    {
        let mut widget = state.0.lock().map_err(|_| "recording status unavailable")?;
        if widget.creating {
            return Ok(());
        }
        widget.creating = true;
        widget.ready = false;
    }
    let result = (|| {
        let builder = tauri::WebviewWindowBuilder::new(
            app,
            "recording-widget",
            WebviewUrl::External(
                format!("{}#recording-widget", client.api.startup_url())
                    .parse()
                    .map_err(|_| "invalid client origin")?,
            ),
        )
        .title("聆记 · 正在记录")
        .inner_size(WIDTH, HEIGHT)
        .visible(false)
        .resizable(false)
        .decorations(false)
        .transparent(true)
        .background_color(tauri::webview::Color(0, 0, 0, 0))
        .shadow(false)
        .always_on_top(true)
        .skip_taskbar(true)
        .focused(false)
        .on_navigation({
            let origin = client.origin.clone();
            move |url| url.origin().ascii_serialization() == origin
        })
        .on_new_window(|_, _| tauri::webview::NewWindowResponse::Deny);
        #[cfg(target_os = "macos")]
        let builder = builder.data_store_identifier(client.store_id);
        #[cfg(not(target_os = "macos"))]
        let builder = builder.data_directory(client.profile.clone());
        #[cfg(target_os = "windows")]
        let builder = builder.additional_browser_args(crate::RECORDING_BROWSER_ARGS);
        builder
            .build()
            .map(|_| ())
            .map_err(|e| format!("recording window: {e}"))
    })();
    state
        .0
        .lock()
        .map_err(|_| "recording status unavailable")?
        .creating = false;
    result
}

async fn show_when_ready(app: &AppHandle) -> Result<(), String> {
    let handle = app.clone();
    let (send, receive) = tokio::sync::oneshot::channel();
    app.run_on_main_thread(move || {
        let result = (|| {
            let state = handle.state::<RecordingWidget>();
            {
                let widget = state.0.lock().map_err(|_| "recording status unavailable")?;
                if !widget.pending_start
                    || !widget.ready
                    || !(widget.report.recording || widget.report.paused)
                    || widget.report.busy
                {
                    return Ok(());
                }
            }
            let main = handle
                .get_webview_window("main")
                .ok_or("main window unavailable")?;
            let floating = handle
                .get_webview_window("recording-widget")
                .ok_or("recording window unavailable")?;
            dock(&main, &floating)?;
            main.hide().map_err(|e| e.to_string())?;
            if let Err(error) = floating.show() {
                let _ = main.show();
                return Err(error.to_string());
            }
            state
                .0
                .lock()
                .map_err(|_| "recording status unavailable")?
                .pending_start = false;
            Ok(())
        })();
        let _ = send.send(result);
    })
    .map_err(|e| e.to_string())?;
    receive
        .await
        .map_err(|_| "recording window unavailable".to_string())?
}

pub fn main_hidden(app: &AppHandle) -> bool {
    let Some(state) = app.try_state::<RecordingWidget>() else { return false; };
    let requested = state.0.lock().map(|mut widget| widget.hidden()).unwrap_or(false);
    if requested {
        let app = app.clone();
        tauri::async_runtime::spawn(async move { if let Err(error) = show_when_ready(&app).await { eprintln!("recording window: {error}"); } });
    }
    requested
}

pub fn main_shown(app: &AppHandle) {
    if let Some(state) = app.try_state::<RecordingWidget>() {
        if let Ok(mut widget) = state.0.lock() {
            widget.restored();
        }
    }
    if let Some(floating) = app.get_webview_window("recording-widget") {
        let _ = floating.hide();
    }
}

// Some window managers omit focus/resize events when a hidden window is restored.
pub fn sync_visibility(app: &AppHandle) {
    if !app.state::<RecordingWidget>().0.lock().is_ok_and(|widget| widget.active()) { return; }
    let handle = app.clone();
    let _ = app.run_on_main_thread(move || {
        let Some(main) = handle.get_webview_window("main") else { return; };
        let floating_visible = handle.get_webview_window("recording-widget")
            .is_some_and(|window| window.is_visible().unwrap_or(false));
        if main.is_minimized().unwrap_or(false) {
            if !floating_visible { main_hidden(&handle); }
        } else if main.is_visible().unwrap_or(false) && floating_visible {
            main_shown(&handle);
        }
    });
}

#[cfg(feature = "smoke-test")]
pub async fn release_held_ready(app: &AppHandle) -> Result<(), String> {
    {
        let state = app.state::<RecordingWidget>();
        let mut widget = state.0.lock().map_err(|_| "recording status unavailable")?;
        widget.hold_ready = false;
        widget.ready = true;
    }
    show_when_ready(app).await
}

pub async fn native_action(app: &AppHandle, action: &str) -> Result<bool, String> {
    if matches!(action, "expand" | "restore") {
        resident::show(app);
        return Ok(true);
    }
    let client = app.state::<Client>();
    if client.resident.renderer_ready() { return Ok(false); }
    let Some(status) = client.captures.native_status() else { return Ok(false); };
    match action {
        "toggle" | "pause" if status.recording => {
            let captures = client.captures.clone(); let id = status.record_id;
            tauri::async_runtime::spawn_blocking(move || captures.stop_record(&id,"pause")).await.map_err(|error|error.to_string())??;
        }
        "finish" => {
            let dialog = app.dialog().message("结束本场会议并整理纪要？").title("结束会议").buttons(MessageDialogButtons::OkCancelCustom("结束并整理".into(),"继续会议".into()));
            if tauri::async_runtime::spawn_blocking(move || dialog.blocking_show()).await.map_err(|error|error.to_string())? {
                let captures=client.captures.clone(); let id=status.record_id;
                tauri::async_runtime::spawn_blocking(move || captures.stop_record(&id,"seal")).await.map_err(|error|error.to_string())??;
            }
        }
        "toggle" | "pause" if status.can_resume => { client.resident.queue_action("status-resume"); resident::show(app); }
        "microphone" if status.recording && status.microphone_on => {
            client.captures.set_native_kind(&status.record_id,"microphone",false)?;
            for source in client.captures.direct_sessions().iter().filter(|source|source["recordId"]==status.record_id && source["source"]["kind"]=="microphone" && source["stopped"]==false) {
                let captures=client.captures.clone(); let id=source["id"].as_str().ok_or("音源无效")?.to_string();
                tauri::async_runtime::spawn_blocking(move || captures.stop_direct(&id,"source")).await.map_err(|error|error.to_string())??;
            }
        }
        "microphone" if status.recording || status.can_resume => { client.resident.queue_action("status-microphone"); resident::show(app); }
        _ => return Err("录音状态正在更新，请稍后重试".into()),
    }
    native_heartbeat(app); Ok(true)
}

fn authorize_widget(window: &WebviewWindow, client: &Client) -> Result<(), String> {
    if window.label() != "recording-widget"
        || window
            .url()
            .map(|u| u.origin().ascii_serialization() != client.origin)
            .unwrap_or(true)
    {
        return Err("untrusted recording window".into());
    }
    Ok(())
}
#[tauri::command]
pub fn recording_widget_state(
    window: WebviewWindow,
    client: State<'_, Client>,
    widget: State<'_, RecordingWidget>,
) -> Result<Report, String> {
    authorize_widget(&window, &client)?;
    let widget = widget
        .0
        .lock()
        .map_err(|_| "recording status unavailable")?;
    Ok(widget.report.clone())
}
#[tauri::command]
pub async fn recording_widget_ready(
    app: AppHandle,
    window: WebviewWindow,
    client: State<'_, Client>,
    widget: State<'_, RecordingWidget>,
) -> Result<(), String> {
    authorize_widget(&window, &client)?;
    {
        let mut widget = widget
            .0
            .lock()
            .map_err(|_| "recording status unavailable")?;
        #[cfg(feature = "smoke-test")]
        if widget.hold_ready {
            return Ok(());
        }
        widget.ready = true;
    }
    show_when_ready(&app).await
}
#[tauri::command]
pub async fn recording_widget_action(
    app: AppHandle,
    window: WebviewWindow,
    client: State<'_, Client>,
    widget: State<'_, RecordingWidget>,
    action: String,
) -> Result<(), String> {
    authorize_widget(&window, &client)?;
    if native_action(&app, &action).await? { return Ok(()); }
    let report = widget
        .0
        .lock()
        .map_err(|_| "recording status unavailable")?
        .report
        .clone();
    if report.busy {
        return Err("recording operation in progress".into());
    }
    let event = match action.as_str() {
        "microphone" if report.recording || (report.paused && report.can_resume) => "status-microphone",
        "pause" if report.recording => "status-pause",
        "pause" if report.paused && report.can_resume => "status-resume",
        "finish" if report.recording || report.paused => {
            resident::show(&app);
            "status-finish"
        }
        _ => return Err("invalid recording action".into()),
    };
    app.emit_to("main", "client-menu-action", event)
        .map_err(|e| e.to_string())
}
#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn capsule_is_centered_below_the_work_area_top_at_each_scale() {
        for (x, y, width, scale, expected_x, expected_y) in [
            (0, 24, 1920, 1.0, 790, 40),
            (-1920, 0, 1920, 1.0, -1130, 16),
            (1920, 48, 3840, 2.0, 3500, 80),
        ] {
            let area = tauri::PhysicalRect { position: tauri::PhysicalPosition::new(x, y), size: tauri::PhysicalSize::new(width, 1080) };
            assert_eq!(dock_position(&area, scale), tauri::PhysicalPosition::new(expected_x, expected_y));
        }
    }

    #[test]
    fn cold_window_waits_for_renderer_before_requesting_display() {
        let mut widget = Widget::default();
        assert!(!widget.update(Report {
            recording: true,
            ..Report::default()
        }));
        assert!(widget.pending_start);
        widget.ready = true;
        assert!(widget.update(Report {
            recording: true,
            ..Report::default()
        }));
    }
    #[test]
    fn restoring_main_cancels_a_late_ready_transition() {
        let mut widget = Widget::default();
        assert!(!widget.update(Report {
            recording: true,
            ..Report::default()
        }));
        widget.restored();
        widget.ready = true;
        assert!(!widget.update(Report {
            recording: true,
            ..Report::default()
        }));
        assert!(!widget.update(Report {
            paused: true,
            ..Report::default()
        }));
        assert!(widget.update(Report {
            recording: true,
            ..Report::default()
        }));
    }
    #[test]
    fn repeated_hiding_restores_the_widget_without_a_new_recording() {
        let mut widget = Widget { ready:true, ..Widget::default() };
        assert!(!widget.hidden());
        widget.update(Report {recording:true, ..Report::default()});
        widget.restored(); assert!(!widget.pending_start);
        assert!(widget.hidden()); assert!(widget.pending_start);
        widget.restored(); assert!(widget.hidden());
        widget.update(Report {paused:true, ..Report::default()}); assert!(widget.hidden());
        widget.update(Report::default()); assert!(!widget.hidden());
    }
    #[test]
    fn minimize_once_after_capture_is_ready_and_again_on_resume() {
        let mut widget = Widget {
            ready: true,
            ..Widget::default()
        };
        assert!(!widget.update(Report {
            recording: true,
            busy: true,
            ..Report::default()
        }));
        assert!(widget.update(Report {
            recording: true,
            ..Report::default()
        }));
        widget.pending_start = false;
        assert!(!widget.update(Report {
            recording: true,
            duration_ms: 2000,
            ..Report::default()
        }));
        assert!(!widget.update(Report {
            paused: true,
            ..Report::default()
        }));
        assert!(widget.update(Report {
            recording: true,
            ..Report::default()
        }));
        assert!(!widget.update(Report::default()));
    }
    #[test]
    fn duplicate_idle_and_paused_reports_skip_ipc_without_losing_transitions() {
        let mut widget = Widget::default();
        assert!(!widget.needs_report(&Report::default()));
        let mut report = Report { paused:true, ..Report::default() };
        assert!(widget.needs_report(&report));
        widget.update(report.clone());
        assert!(!widget.needs_report(&report));
        report.can_resume = true;
        assert!(widget.needs_report(&report));
        assert!(widget.needs_report(&Report::default()));
    }
    #[test]
    fn suppress_auto_minimize_keeps_main_visible_for_partial_capture_errors() {
        let mut widget = Widget {
            ready: true,
            ..Widget::default()
        };
        assert!(!widget.update(Report {
            recording: true,
            suppress_auto_minimize: true,
            ..Report::default()
        }));
        assert!(!widget.pending_start);
        assert!(!widget.update(Report {
            recording: true,
            suppress_auto_minimize: false,
            ..Report::default()
        }));
        assert!(!widget.update(Report::default()));
        assert!(widget.update(Report {
            recording: true,
            ..Report::default()
        }));
    }
}
