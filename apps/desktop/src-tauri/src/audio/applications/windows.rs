use super::{Application,Applications,Target};
use super::super::{InputBlock, InputSender};
use std::{collections::BTreeMap,mem::{size_of,ManuallyDrop},sync::{mpsc::{self,Receiver,SyncSender},Arc,Mutex,atomic::{AtomicBool,Ordering}},thread::JoinHandle,time::{Duration,Instant}};
use windows::{core::{implement,Interface,Ref,HRESULT,BOOL},Win32::{Foundation::{CloseHandle,FILETIME,HANDLE,HWND,LPARAM,WAIT_TIMEOUT},Media::Audio::*,System::{Com::{CoInitializeEx,CoUninitialize,COINIT_MULTITHREADED,BLOB,StructuredStorage::{PROPVARIANT,PROPVARIANT_0,PROPVARIANT_0_0,PROPVARIANT_0_0_0}},Threading::{SetEvent,CreateEventW,OpenProcess,GetProcessTimes,WaitForSingleObject,PROCESS_ACCESS_RIGHTS,QueryFullProcessImageNameW,PROCESS_QUERY_LIMITED_INFORMATION,PROCESS_NAME_WIN32},Variant::VT_BLOB,SystemInformation::OSVERSIONINFOW},UI::WindowsAndMessaging::{EnumWindows,IsWindowVisible,GetWindowThreadProcessId}}};
#[link(name="ntdll")]
unsafe extern "system" {fn RtlGetVersion(info:*mut OSVERSIONINFOW)->i32;}
fn supported()->Result<bool,String>{let mut version=OSVERSIONINFOW{dwOSVersionInfoSize:size_of::<OSVERSIONINFOW>() as u32,..Default::default()};if unsafe{RtlGetVersion(&mut version)}<0{return Err("无法确认 Windows 版本，请重试。".into());}Ok(version.dwBuildNumber>=20348)}
struct Process(HANDLE);
impl Drop for Process{fn drop(&mut self){let _=unsafe{CloseHandle(self.0)};}}
impl Process {
 fn open(pid:u32)->Result<Self,String>{unsafe{OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION | PROCESS_ACCESS_RIGHTS(0x0010_0000),false,pid)}.map(Self).map_err(|_|"所选应用已退出或无法访问，请重新选择应用。".into())}
 fn target(&self,pid:u32)->Result<Target,String>{let (mut created,mut exited,mut kernel,mut user)=(FILETIME::default(),FILETIME::default(),FILETIME::default(),FILETIME::default());unsafe{GetProcessTimes(self.0,&mut created,&mut exited,&mut kernel,&mut user)}.map_err(|_|"无法确认所选应用，请重新选择。")?;Ok(Target{pid,started:(((created.dwHighDateTime as u64)<<32)|created.dwLowDateTime as u64).to_string()})}
 fn active(&self)->bool { unsafe { WaitForSingleObject(self.0, 0) == WAIT_TIMEOUT } }
 fn label(&self)->Option<String>{
  let mut short = [0u16; 512];
  let mut count = short.len() as u32;
  let path = if unsafe { QueryFullProcessImageNameW(self.0, PROCESS_NAME_WIN32, windows::core::PWSTR(short.as_mut_ptr()), &mut count) }.is_ok() {
   String::from_utf16_lossy(&short[..count as usize])
  } else {
   let mut long = vec![0u16; 32768];
   count = long.len() as u32;
   unsafe { QueryFullProcessImageNameW(self.0, PROCESS_NAME_WIN32, windows::core::PWSTR(long.as_mut_ptr()), &mut count) }.ok()?;
   String::from_utf16_lossy(&long[..count as usize])
  };
  std::path::Path::new(&path).file_stem().map(|value|value.to_string_lossy().into_owned())
 }
}
unsafe extern "system" fn visible_window(window:HWND,data:LPARAM)->BOOL{
 if unsafe{IsWindowVisible(window)}.as_bool(){let mut pid=0;unsafe{GetWindowThreadProcessId(window,Some(&mut pid))};if pid!=0&&pid!=std::process::id(){let values=unsafe{&mut *(data.0 as *mut BTreeMap<u32,Application>)};if values.len()<256&&!values.contains_key(&pid){if let Ok(process)=Process::open(pid){if let (Ok(target),Some(label))=(process.target(pid),process.label()){if selectable(&label){values.insert(pid,Application{id:target.id(),label});}}}}}}BOOL(1)
}
fn selectable(label:&str)->bool{!matches!(label.to_ascii_lowercase().as_str(),"explorer"|"applicationframehost"|"runtimebroker"|"shellexperiencehost"|"startmenuexperiencehost"|"searchhost"|"dwm")}
pub fn list()->Result<Applications,String>{
 if !supported()?{return Ok(Applications{supported:false,applications:Vec::new(),reason:Some("按应用录音需要 Windows build 20348 或更高版本。".into())});}
 let mut values=BTreeMap::<u32,Application>::new();unsafe{EnumWindows(Some(visible_window),LPARAM((&mut values as *mut BTreeMap<u32,Application>) as isize))}.map_err(|_|"无法读取可选应用，请刷新后重试。")?;
 let mut applications:Vec<_>=values.into_values().collect();super::distinguish_instances(&mut applications);applications.sort_by(|a,b|a.label.cmp(&b.label));Ok(Applications{supported:true,applications,reason:None})
}
// windows-implement 0.60 defaults to agile COM objects (IAgileObject and IMarshal).
#[implement(IActivateAudioInterfaceCompletionHandler)]
struct Completion {
 ready: SyncSender<()>,
 _parameters: Arc<ManuallyDrop<PROPVARIANT>>,
 _activation: Arc<AUDIOCLIENT_ACTIVATION_PARAMS>,
}
impl IActivateAudioInterfaceCompletionHandler_Impl for Completion_Impl {
 fn ActivateCompleted(&self,_operation:Ref<IActivateAudioInterfaceAsyncOperation>)->windows::core::Result<()>{let _=self.ready.try_send(());Ok(())}
}
struct Com;
impl Com {fn open()->Result<Self,String>{unsafe{CoInitializeEx(None,COINIT_MULTITHREADED)}.ok().map_err(|_|"无法初始化应用音频，请重试。")?;Ok(Self)}}
impl Drop for Com{fn drop(&mut self){unsafe{CoUninitialize()};}}
struct AudioEvent(HANDLE);
// A kernel event supports concurrent waits and signals. Arc keeps the
// handle alive until the audio client and cancellation path both release it.
unsafe impl Send for AudioEvent {}
unsafe impl Sync for AudioEvent {}
impl Drop for AudioEvent {fn drop(&mut self){let _=unsafe{CloseHandle(self.0)};}}
struct Client { audio: IAudioClient, started: bool }
impl Client {
 fn new(audio: IAudioClient) -> Self { Self { audio, started:false } }
 fn stop(&mut self) -> windows::core::Result<()> {
  // Only stop a successfully started client, exactly once. Never retry
  // a failed driver call from Drop after draining or device invalidation.
  if std::mem::take(&mut self.started) { unsafe { self.audio.Stop() } } else { Ok(()) }
 }
}
impl Drop for Client { fn drop(&mut self) { let _ = self.stop(); } }
fn activation(selected:&Target)->Result<IAudioClient,String>{
 let (sender,ready)=mpsc::sync_channel(1);
 let activation=Arc::new(AUDIOCLIENT_ACTIVATION_PARAMS{ActivationType:AUDIOCLIENT_ACTIVATION_TYPE_PROCESS_LOOPBACK,Anonymous:AUDIOCLIENT_ACTIVATION_PARAMS_0{ProcessLoopbackParams:AUDIOCLIENT_PROCESS_LOOPBACK_PARAMS{TargetProcessId:selected.pid,ProcessLoopbackMode:PROCESS_LOOPBACK_MODE_INCLUDE_TARGET_PROCESS_TREE}}});
 // The callback owns the borrowed blob until asynchronous activation finishes, including after a timeout.
 let pointer=Arc::as_ptr(&activation).cast_mut().cast();
 let parameters=PROPVARIANT{Anonymous:PROPVARIANT_0{Anonymous:ManuallyDrop::new(PROPVARIANT_0_0{vt:VT_BLOB,Anonymous:PROPVARIANT_0_0_0{blob:BLOB{cbSize:size_of::<AUDIOCLIENT_ACTIVATION_PARAMS>() as u32,pBlobData:pointer}},..Default::default()})}};
 // The blob points into an immutable Rust allocation, not a COM allocation. Never PropVariantClear it.
 let parameters = Arc::new(ManuallyDrop::new(parameters));
 let completion:IActivateAudioInterfaceCompletionHandler=Completion{ready:sender,_activation:activation,_parameters:parameters.clone()}.into();
 let operation=unsafe{ActivateAudioInterfaceAsync(VIRTUAL_AUDIO_DEVICE_PROCESS_LOOPBACK,&IAudioClient::IID,Some(&**parameters),&completion)}.map_err(|_|"无法接入所选应用声音，请确认 Windows 支持按应用录音。")?;
 ready.recv_timeout(Duration::from_secs(5)).map_err(|_|"接入应用声音超时，请重新选择应用。")?;
 let mut result=HRESULT(0);let mut interface=None;unsafe{operation.GetActivateResult(&mut result,&mut interface)}.map_err(|_|"应用音频初始化失败，请重试。")?;result.ok().map_err(|_|"无法接入所选应用声音，请检查应用是否仍在运行。")?;
 interface.ok_or("所选应用音频不可用，请重新选择应用。")?.cast().map_err(|_|"所选应用音频不可用，请重新选择应用。".into())
}
fn recoverable_invalidation(code:HRESULT, active:bool, stopping:bool)->bool{
 active && !stopping && matches!(code, AUDCLNT_E_DEVICE_INVALIDATED | AUDCLNT_E_RESOURCES_INVALIDATED)
}
fn run(selected:Target,sender:&InputSender,error:Arc<Mutex<Option<String>>>,stop:Arc<AtomicBool>,armed:Arc<AtomicBool>,rebuild:&AtomicBool,cancel:&AtomicBool,mut wake:Option<Arc<AudioEvent>>,ready:SyncSender<Result<String,String>>)->Result<(),String>{
 let _com=Com::open()?;let process=Process::open(selected.pid)?;
 if process.target(selected.pid)?!=selected||!process.active(){return Err("所选应用已退出或重新启动，请重新选择应用。".into());}
 let label=process.label().ok_or("无法确认所选应用，请重新选择。")?;if !selectable(&label){return Err("此进程承载多个应用，请选择具体会议应用或明确选择系统所有应用。".into());}
 // The event must outlive the audio client, including on early returns.
 let mut client=Client::new(activation(&selected)?);
 if cancel.load(Ordering::Acquire) || stop.load(Ordering::Acquire) { return Err("应用音频接入已取消。".into()); }
 let format=WAVEFORMATEX{wFormatTag:WAVE_FORMAT_PCM as u16,nChannels:2,nSamplesPerSec:48_000,nAvgBytesPerSec:192_000,nBlockAlign:4,wBitsPerSample:16,cbSize:0};
 let flags=AUDCLNT_STREAMFLAGS_LOOPBACK|AUDCLNT_STREAMFLAGS_AUTOCONVERTPCM|AUDCLNT_STREAMFLAGS_SRC_DEFAULT_QUALITY;
 if let Some(event)=wake.as_ref(){
  let setup=unsafe{client.audio.Initialize(AUDCLNT_SHAREMODE_SHARED,flags|AUDCLNT_STREAMFLAGS_EVENTCALLBACK,0,0,&format,None)
    .and_then(|_| client.audio.SetEventHandle(event.0))};
  if setup.is_err() {
   // Some virtual drivers only support polling. Re-activate once instead
   // of attempting a second Initialize on an already configured client.
   if cancel.load(Ordering::Acquire)||stop.load(Ordering::Acquire)||!process.active(){return Err("应用音频接入已取消。".into());}
   client=Client::new(activation(&selected)?);
   wake=None;
  }
 }
 if wake.is_none(){
  unsafe{client.audio.Initialize(AUDCLNT_SHAREMODE_SHARED,flags,1_000_000,0,&format,None)}.map_err(|_|"无法打开所选应用音源，请播放应用声音后重试。")?;
 }
 if cancel.load(Ordering::Acquire)||stop.load(Ordering::Acquire){return Err("应用音频接入已取消。".into());}
 let capture:IAudioCaptureClient=unsafe{client.audio.GetService()}.map_err(|_|"无法读取应用声音，请重试。")?;
 if !process.active(){return Err("所选应用已退出，请重新选择应用。".into());}
 unsafe{client.audio.Start()}.map_err(|_|"无法启动所选应用声音，请重试。")?;
 client.started = true;
 ready.send(Ok(format!("应用声音 · {label}"))).map_err(|_|"应用音频接入已取消。")?;
 let interrupted = |failure: windows::core::Error| {
  // Suspension and endpoint replacement can invalidate the session's
  // resources without invalidating the physical device. Never reopen a
  // cancelled client or hide a failed tail drain behind a rebuild.
  if recoverable_invalidation(failure.code(), process.active(),
    stop.load(Ordering::Acquire) || cancel.load(Ordering::Acquire)) {
   rebuild.store(true, Ordering::Release);
  }
  "应用声音读取中断，请重新接入此音源。"
 };
 let mut checked=Instant::now();
 let mut draining = false;
 loop {
  if !draining && (stop.load(Ordering::Acquire) || cancel.load(Ordering::Acquire)) {
   // Freeze the endpoint before draining its remaining packets. A stalled
   // driver must not prevent the processing thread from exiting.
   if error.lock().unwrap().is_some() { break; }
   client.stop().map_err(&interrupted)?;
   draining = true;
  }
  if checked.elapsed()>=Duration::from_millis(500){if !process.active(){return Err("所选应用已退出，请重新接入声音来源。".into());}checked=Instant::now();}
  let frames=unsafe{capture.GetNextPacketSize()}.map_err(&interrupted)?;
  if frames==0 {
   if draining { break; }
   if let Some(event)=wake.as_ref(){
    // Bounded wait permits cancellation even if the endpoint vanishes.
    let state=unsafe{WaitForSingleObject(event.0,80)};
    if state!=WAIT_TIMEOUT && state!=windows::Win32::Foundation::WAIT_OBJECT_0 {return Err("应用音频通知中断，请重新接入。".into());}
   } else {std::thread::sleep(Duration::from_millis(10));}
   continue;
  }
  let mut data=std::ptr::null_mut();let mut count=0;let mut flags=0;
  unsafe{capture.GetBuffer(&mut data,&mut count,&mut flags,None,None)}.map_err(&interrupted)?;
  if !process.active(){let _=unsafe{capture.ReleaseBuffer(count)};return Err("所选应用已退出，请重新接入声音来源。".into());}
  if count==0 {let _=unsafe{capture.ReleaseBuffer(0)};if draining { break; }std::thread::sleep(Duration::from_millis(10));continue;}
  if count>96_000 {let _=unsafe{capture.ReleaseBuffer(count)};return Err("应用声音缓冲异常，请重新接入此音源。".into());}
  let silent=flags&AUDCLNT_BUFFERFLAGS_SILENT.0 as u32!=0;
  if data.is_null()&&!silent&&count>0 {let _=unsafe{capture.ReleaseBuffer(count)};return Err("应用声音数据不可用，请重新接入此音源。".into());}
  if armed.load(Ordering::Acquire)&&count>0{
   if silent {
    let mut left = count as usize * 2;
    while left != 0 {
     let size = left.min(65_536);
     super::super::enqueue_samples(sender, std::iter::repeat_n(0.0, size), &error, &stop);
     left -= size;
    }
   } else {
    // WASAPI exposes a BYTE pointer. Decode by bytes without assuming i16 alignment.
    let input = unsafe { std::slice::from_raw_parts(data, count as usize * 4) };
    for block in input.chunks(65_536 * 2) {
     let samples = block.chunks_exact(2).map(|s| i16::from_le_bytes([s[0], s[1]]) as f32 / 32768.0);
     super::super::enqueue_samples(sender, samples, &error, &stop);
    }
   }
  }
  unsafe{capture.ReleaseBuffer(count)}.map_err(&interrupted)?;
 }
 Ok(())
}
// A timed-out driver can retain its endpoint beyond the caller's bounded
// wait. Only the worker releases this guard, after COM has been torn down.
static APPLICATION_BUSY: AtomicBool = AtomicBool::new(false);
struct Endpoint;
impl Endpoint {
 fn claim() -> Result<Self,String> {
  APPLICATION_BUSY.compare_exchange(false, true, Ordering::AcqRel, Ordering::Acquire)
   .map(|_| Self).map_err(|_| "上一次应用音频尚未释放，请稍后重新接入。".into())
 }
}
impl Drop for Endpoint { fn drop(&mut self) { APPLICATION_BUSY.store(false, Ordering::Release); } }
pub struct Capture {cancel:Arc<AtomicBool>,wake:Option<Arc<AudioEvent>>,worker:Option<JoinHandle<()>>}
impl Capture {
 pub fn check(&self)->Result<(),String>{Ok(())}
 pub fn finish(&mut self) -> Result<(), String> {
  use std::os::windows::io::AsRawHandle;
  let Some(worker) = self.worker.take() else { return Ok(()); };
  self.cancel.store(true, Ordering::Release);
  if let Some(event) = &self.wake { let _ = unsafe { SetEvent(event.0) }; }
  let status = unsafe { WaitForSingleObject(HANDLE(worker.as_raw_handle()), 250) };
  if status != windows::Win32::Foundation::WAIT_OBJECT_0 {
   return Err("应用音频停止超时，尾段可能不完整，请检查已保存内容。".into());
  }
  worker.join().map_err(|_| "应用音频线程异常退出，请检查已保存内容。".into())
 }
}
impl Drop for Capture { fn drop(&mut self) { let _ = self.finish(); } }
pub(in crate::audio) fn open(selected:Target,error:Arc<Mutex<Option<String>>>,stop:Arc<AtomicBool>,armed:Arc<AtomicBool>,rebuild:Arc<AtomicBool>)->Result<(Capture,Receiver<InputBlock>,String),String>{
 if !supported()?{return Err("按应用录音需要 Windows build 20348 或更高版本；此选择不会改采系统声音。".into());}
 let endpoint = Endpoint::claim()?;
 let (sender,frames)=super::super::device_input_queue(48_000,2);let (ready,waiting)=mpsc::sync_channel(1);let worker_stop=stop.clone();
 let cancel = Arc::new(AtomicBool::new(false));
 let cancelled = cancel.clone();
 let wake = unsafe { CreateEventW(None,false,false,windows::core::PCWSTR::null()) }.ok().map(|handle| Arc::new(AudioEvent(handle)));
 let wake_worker = wake.clone();
 let worker=std::thread::Builder::new().name("lingji-application-audio".into()).spawn(move||{
  let _endpoint = endpoint;
  // Keep the sender alive until the specific failure or rebuild is
  // published. Otherwise the consumer may race us and report only EOF.
  let result = run(selected,&sender,error.clone(),worker_stop.clone(),armed,&rebuild,&cancelled,wake_worker,ready.clone());
  if let Err(message) = result {
   if rebuild.load(Ordering::Acquire) && !worker_stop.load(Ordering::Acquire) { return; }
   let _ = ready.try_send(Err(message.clone()));
   error.lock().unwrap().get_or_insert(message);
   worker_stop.store(true, Ordering::Release);
  }
 }).map_err(|_| "无法启动应用音频线程，请稍后重试。")?;
 let guard=Capture{cancel,wake,worker:Some(worker)};
 let label=waiting.recv_timeout(Duration::from_secs(7)).map_err(|_|"接入应用声音超时，请重试。")??;
 Ok((guard,frames,label))
}

#[cfg(test)]
mod tests {
 use super::*;
 #[test]
 fn device_and_session_invalidation_require_a_live_non_stopping_owner(){
  for code in [AUDCLNT_E_DEVICE_INVALIDATED,AUDCLNT_E_RESOURCES_INVALIDATED] {
   assert!(recoverable_invalidation(code,true,false));
   assert!(!recoverable_invalidation(code,false,false));
   assert!(!recoverable_invalidation(code,true,true));
  }
  assert!(!recoverable_invalidation(AUDCLNT_E_OUT_OF_ORDER,true,false));
 }
 #[test]
 fn shared_desktop_hosts_are_not_presented_as_a_single_application(){
  for name in ["explorer","ApplicationFrameHost","RuntimeBroker","dwm"]{assert!(!selectable(name));}
  assert!(selectable("ms-teams"));assert!(selectable("chrome"));
 }
 #[test]
 fn drop_wakes_and_waits_for_the_last_packet() {
  let wake = Arc::new(AudioEvent(unsafe {CreateEventW(None,false,false,windows::core::PCWSTR::null())}.unwrap()));
  let event = wake.clone();
  let done = Arc::new(AtomicBool::new(false));
  let signal = done.clone();
  let worker = std::thread::spawn(move || {
   if unsafe { WaitForSingleObject(event.0, 2000) } == windows::Win32::Foundation::WAIT_OBJECT_0 {
    signal.store(true, Ordering::Release);
   }
  });
  drop(Capture{cancel: Arc::new(AtomicBool::new(false)), wake:Some(wake), worker: Some(worker)});
  assert!(done.load(Ordering::Acquire));
 }
 #[test]
 fn a_stalled_endpoint_cannot_be_reopened_after_bounded_shutdown() {
  let endpoint = Endpoint::claim().unwrap();
  let (release, wait) = mpsc::channel();
  let (finished, done) = mpsc::channel();
  let worker = std::thread::spawn(move || {
   let _ = wait.recv_timeout(Duration::from_secs(5));
   drop(endpoint);
   let _ = finished.send(());
  });
  let mut capture = Capture {cancel:Arc::new(AtomicBool::new(false)), wake:None, worker:Some(worker)};
  assert!(capture.finish().unwrap_err().contains("停止超时"));
  assert!(Endpoint::claim().is_err());
  release.send(()).unwrap();
  done.recv_timeout(Duration::from_secs(1)).unwrap();
  assert!(Endpoint::claim().is_ok());
 }
 #[test]
 fn a_stale_creation_time_is_rejected_before_audio_activation(){
  let pid=std::process::id();let process=Process::open(pid).unwrap();let current=process.target(pid).unwrap();assert!(process.active());assert_eq!(process.target(pid).unwrap(),current);
  let stale=Target{pid,started:format!("{}0",current.started)};let (sender,_)=super::super::super::raw_input_channel();let (ready,_)=mpsc::sync_channel(1);
  let result=run(stale,&sender,Arc::new(Mutex::new(None)),Arc::new(AtomicBool::new(false)),Arc::new(AtomicBool::new(false)),&AtomicBool::new(false),&AtomicBool::new(false),None,ready);
  assert!(result.unwrap_err().contains("重新选择"));
 }
}
