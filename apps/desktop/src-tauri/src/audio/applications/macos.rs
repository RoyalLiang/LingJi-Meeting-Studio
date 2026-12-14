use super::{Application,Applications,Target};
use std::{collections::{BTreeMap,BTreeSet},ffi::{c_void,CStr},mem::size_of,ptr::NonNull,time::{Duration,Instant}};
use std::sync::{Arc,atomic::{AtomicBool,Ordering}};
use objc2::{rc::Retained,AnyThread};
use objc2_core_audio::*;
use objc2_core_foundation::{kCFAllocatorDefault,kCFTypeArrayCallBacks,kCFTypeDictionaryKeyCallBacks,kCFTypeDictionaryValueCallBacks,CFArray,CFDictionary,CFMutableDictionary,CFRetained,CFString};
use objc2_foundation::{NSArray,NSNumber,NSString};
use objc2_app_kit::{NSWorkspace,NSApplicationActivationPolicy};
use cpal::traits::{HostTrait,DeviceTrait};

// Public Darwin sys/proc_info.h flag, absent from this version of libc.
const PROC_FLAG_INEXIT: u32 = 4;
fn info(pid:u32)->Option<libc::proc_bsdinfo>{
 if pid <= 1 || pid > i32::MAX as u32 { return None; }
 let mut value=std::mem::MaybeUninit::<libc::proc_bsdinfo>::zeroed();
 let count=unsafe{libc::proc_pidinfo(pid as i32,libc::PROC_PIDTBSDINFO,0,value.as_mut_ptr().cast(),size_of::<libc::proc_bsdinfo>() as i32)};
 if count!=size_of::<libc::proc_bsdinfo>() as i32{return None;}
 let info = unsafe { value.assume_init() };
 if info.pbi_pid != pid || info.pbi_status == libc::SZOMB || info.pbi_flags & PROC_FLAG_INEXIT != 0 { return None; }
 Some(info)
}
fn target(pid:u32)->Option<Target>{let value=info(pid)?;if value.pbi_uid!=unsafe{libc::geteuid()}{return None;}Some(Target{pid,started:format!("{}{:06}",value.pbi_start_tvsec,value.pbi_start_tvusec)})}
fn alive(selected:&Target)->Result<(),String>{if target(selected.pid).as_ref()!=Some(selected){return Err("所选应用已退出或重新启动，请重新选择应用。".into());}Ok(())}
pub fn list()->Result<Applications,String>{
 if !objc2::available!(macos = 14.2) {
  return Ok(Applications { supported:false, applications:Vec::new(), reason:Some("按应用录音需要 macOS 14.2 或更高版本。".into()) });
 }
 objc2::rc::autoreleasepool(|_| list_supported())
}
fn selectable_host(pid: i32, policy: NSApplicationActivationPolicy, bundle: Option<&str>) -> bool {
 pid > 1 && pid as u32 != std::process::id() && policy == NSApplicationActivationPolicy::Regular
  && !bundle.is_some_and(|id| id == "com.apple.WebKit" || id.starts_with("com.apple.WebKit."))
}
fn list_supported()->Result<Applications,String>{
 let mut apps=BTreeMap::new();
 for app in NSWorkspace::sharedWorkspace().runningApplications().iter(){
  let pid=app.processIdentifier();
  if !selectable_host(pid, app.activationPolicy(), app.bundleIdentifier().map(|id| id.to_string()).as_deref()) {continue;}
  if let (Some(selected),Some(name))=(target(pid as u32),app.localizedName()){apps.insert(selected.pid,Application{id:selected.id(),label:name.to_string()});}
 }
 let mut applications:Vec<_>=apps.into_values().collect();super::distinguish_instances(&mut applications);applications.sort_by(|a,b|a.label.cmp(&b.label));applications.truncate(256);
 Ok(Applications{supported:true,applications,reason:None})
}
fn property(selector:AudioObjectPropertySelector)->AudioObjectPropertyAddress{AudioObjectPropertyAddress{mSelector:selector,mScope:kAudioObjectPropertyScopeGlobal,mElement:kAudioObjectPropertyElementMain}}
fn objects()->Result<Vec<AudioObjectID>,String>{
 let address=property(kAudioHardwarePropertyProcessObjectList);let mut bytes=0;
 let status=unsafe{AudioObjectGetPropertyDataSize(kAudioObjectSystemObject as u32,NonNull::from(&address),0,std::ptr::null(),NonNull::from(&mut bytes))};check(status)?;
 if bytes>65536||bytes as usize%size_of::<AudioObjectID>()!=0{return Err("应用声音列表无效，请重试。".into());}
 let mut result=vec![0;bytes as usize/size_of::<AudioObjectID>()];
 if bytes>0 {check(unsafe{AudioObjectGetPropertyData(kAudioObjectSystemObject as u32,NonNull::from(&address),0,std::ptr::null(),NonNull::from(&mut bytes),NonNull::new(result.as_mut_ptr().cast()).unwrap())})?;result.truncate(bytes as usize/size_of::<AudioObjectID>());}
 Ok(result)
}
// Do not trust a cached application ID just because its PID is still alive.
// A helper or an accessory app is not itself a user-selectable host.
struct Host {
 bundle: Option<String>,
 unique: bool,
 independent: BTreeSet<u32>,
}
fn checked_host(pid: u32) -> Result<Host,String> {
 let apps = NSWorkspace::sharedWorkspace().runningApplications();
 let app = apps.iter().find(|app| app.processIdentifier() == pid as i32).ok_or(OWNER_CHANGED)?;
 let bundle = app.bundleIdentifier().map(|id| id.to_string());
 if !selectable_host(app.processIdentifier(), app.activationPolicy(), bundle.as_deref()) || app.localizedName().is_none() {
  return Err("无法确认该进程是独立的会议应用，请重新选择应用。".into());
 }
 let unique = bundle.as_ref().is_some_and(|id| !id.is_empty() && !apps.iter().any(|other|
    other.processIdentifier() != pid as i32
    && other.activationPolicy() != NSApplicationActivationPolicy::Prohibited
    && other.bundleIdentifier().is_some_and(|other_id| other_id.to_string() == *id)));
 // A regular app can launch another regular app (for example via
 // NSTask). That app and its entire helper tree are a separate choice,
 // even when both apps have the same bundle ID.
 let independent = apps.iter().filter_map(|other| {
  let id = u32::try_from(other.processIdentifier()).ok()?;
  (id != pid && other.activationPolicy() == NSApplicationActivationPolicy::Regular).then_some(id)
 }).collect();
 Ok(Host { bundle, unique, independent })
}
fn audio_bundle(object: AudioObjectID) -> Option<String> {
 let mut raw = std::ptr::null_mut::<CFString>();
 let mut bytes = size_of::<*mut CFString>() as u32;
 let status = unsafe { AudioObjectGetPropertyData(object, NonNull::from(&property(kAudioProcessPropertyBundleID)),
    0, std::ptr::null(), NonNull::from(&mut bytes), NonNull::from(&mut raw).cast()) };
 if status != 0 || bytes as usize != size_of::<*mut CFString>() { return None; }
 // CoreAudio transfers ownership of this CFString to the caller.
 let bundle = unsafe { CFRetained::from_raw(NonNull::new(raw)?) };
 Some(bundle.to_string())
}
fn attributed_helper(bundle: Option<&str>, reported: Option<&str>) -> bool {
 // A shared WebKit service or an ambiguous second instance is not proof
 // that the user selected this process. Never match a name prefix.
 matches!((bundle, reported), (Some(id), Some(other)) if !id.is_empty() && id == other && !id.starts_with("com.apple.WebKit."))
}
type Birth = (u64, u64);
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
struct Process { parent: u32, born: Birth }
fn process(pid: u32) -> Option<Process> {
 let p = info(pid)?;
 if p.pbi_uid != unsafe { libc::geteuid() } || p.pbi_pid != pid { return None; }
 Some(Process { parent: p.pbi_ppid, born: (p.pbi_start_tvsec, p.pbi_start_tvusec) })
}
fn belongs(mut pid: u32, selected: u32, helpers: &BTreeSet<u32>, independent: &BTreeSet<u32>, mut lookup: impl FnMut(u32) -> Option<Process>) -> bool {
 let Some(host) = lookup(selected) else { return false; };
 let mut child_birth = (u64::MAX,u64::MAX);
 for _ in 0..32 {
  if pid <= 1 || independent.contains(&pid) { return false; }
  let Some(current) = lookup(pid) else { return false; };
  // A recycled parent PID or a helper from an earlier run cannot establish ownership.
  if current.born < host.born || current.born > child_birth { return false; }
  if pid == selected { return true; }
  if current.parent == 1 { return helpers.contains(&pid); }
  child_birth = current.born;
  pid = current.parent;
 }
 false
}
#[derive(Debug, PartialEq)]
struct Selection { host: Option<String>, members: BTreeMap<AudioObjectID, (u32, Process)>, waiting: bool }
const OWNER_CHANGED: &str = "应用声音来源已变化，已停止该音源。请重新选择应用。";
fn audio_pid(object: AudioObjectID) -> Option<u32> {
 let mut pid = 0u32;
 let mut bytes = size_of::<u32>() as u32;
 let status = unsafe { AudioObjectGetPropertyData(object, NonNull::from(&property(kAudioProcessPropertyPID)),
  0, std::ptr::null(), NonNull::from(&mut bytes), NonNull::from(&mut pid).cast()) };
 (status == 0 && bytes as usize == size_of::<u32>() && pid > 1 && pid <= i32::MAX as u32).then_some(pid)
}
fn audio_process(pid: u32) -> Option<AudioObjectID> {
 let pid = i32::try_from(pid).ok()?;
 let mut object: AudioObjectID = 0;
 let mut bytes = size_of::<AudioObjectID>() as u32;
 let status = unsafe { AudioObjectGetPropertyData(kAudioObjectSystemObject as u32,
  NonNull::from(&property(kAudioHardwarePropertyTranslatePIDToProcessObject)),
  size_of::<i32>() as u32, (&pid as *const i32).cast(), NonNull::from(&mut bytes),
  NonNull::from(&mut object).cast()) };
 (status == 0 && bytes as usize == size_of::<AudioObjectID>() && object != 0).then_some(object)
}
impl Selection {
 fn ids(&self) -> Vec<AudioObjectID> { self.members.keys().copied().collect() }
 fn validate(&self, mut lookup: impl FnMut(u32) -> Option<Process>,
             mut translate: impl FnMut(u32) -> Option<AudioObjectID>) -> Result<(),String> {
  for (&object, &(pid, identity)) in &self.members {
   if translate(pid) != Some(object) || lookup(pid) != Some(identity) { return Err(OWNER_CHANGED.into()); }
  }
  Ok(())
 }
 fn changed(&self, next: &Self) -> Result<bool,String> {
  if self.host != next.host { return Err(OWNER_CHANGED.into()); }
  for (id, owner) in &next.members {
   // A numeric CoreAudio ID reused for another process is not continuity.
   if self.members.get(id).is_some_and(|old| old != owner) { return Err(OWNER_CHANGED.into()); }
  }
  Ok(self.members != next.members)
 }
}
fn output_running(object: AudioObjectID) -> bool {
 let mut running = 0u32;
 let mut bytes = size_of::<u32>() as u32;
 let status = unsafe { AudioObjectGetPropertyData(object,
  NonNull::from(&property(kAudioProcessPropertyIsRunningOutput)), 0, std::ptr::null(),
  NonNull::from(&mut bytes), NonNull::from(&mut running).cast()) };
 status == 0 && bytes as usize == size_of::<u32>() && running == 1
}
fn selection(members: BTreeMap<AudioObjectID, (u32, Process)>, running: impl FnMut(AudioObjectID) -> bool) -> Result<Selection,String> {
 if members.is_empty() {
  return Err("无法确认所选应用的声音归属，未接入其他应用。请先播放会议声音再重新选择。".into());
 }
 // A registered process may be input-only. Probe *only* attributed clients;
 // never add a shared WebKit object just because it is currently playing.
 let waiting = !members.keys().copied().any(running);
 Ok(Selection { host: None, members, waiting })
}
fn descendants(selected:&Target)->Result<Selection,String>{
 alive(selected)?;
 let mut parents = BTreeMap::new();
 let mut lookup = |pid| *parents.entry(pid).or_insert_with(|| process(pid));
 let mut candidates = Vec::new();
 let mut helpers = BTreeSet::new();
 // Snapshot clients first: an independent app created while checking
 // NSWorkspace should not be admitted against an older host list.
 let snapshot = objects()?;
 let host = checked_host(selected.pid)?;
 for object in snapshot {
  let Some(pid) = audio_pid(object) else { continue; };
  if pid == std::process::id() { continue; }
  if pid != selected.pid && lookup(pid).is_some_and(|p| p.parent == 1) {
   if host.unique && attributed_helper(host.bundle.as_deref(), audio_bundle(object).as_deref()) {
    helpers.insert(pid);
   }
  }
  candidates.push((object,pid));
 }
 // Enumerate first: a child audio client can precede the attributed XPC
 // service in the CoreAudio snapshot. Never infer a host from generic WebKit.
 let mut result = BTreeMap::new();
 for (object,pid) in candidates {
  if belongs(pid, selected.pid, &helpers, &host.independent, &mut lookup) {
   result.insert(object, (pid, lookup(pid).ok_or(OWNER_CHANGED)?));
  }
 }
 let mut selected_audio = selection(result, output_running)?;
 selected_audio.host = host.bundle;
 // Confirm the reverse PID mapping after the snapshot, before touching a tap.
 selected_audio.validate(process, audio_process)?;
 alive(selected)?;
 Ok(selected_audio)
}
fn check(status:i32)->Result<(),String>{if status==0{Ok(())}else{Err(format!("无法接入所选应用声音，请检查音频权限后重试（{status}）。"))}}
fn numbers(ids:&[AudioObjectID])->Retained<NSArray<NSNumber>>{NSArray::from_retained_slice(&ids.iter().map(|id|NSNumber::new_u32(*id)).collect::<Vec<_>>())}

struct Processes {
 request: std::sync::mpsc::SyncSender<()>,
 result: std::sync::mpsc::Receiver<Result<Selection, String>>,
}
impl Processes {
 fn start(selected: Target) -> Result<Self,String> {
  let (request, work) = std::sync::mpsc::sync_channel(1);
  let (done, result) = std::sync::mpsc::sync_channel(1);
  std::thread::Builder::new().name("lingji-tap-processes".into()).spawn(move || {
   // Only enumerate process metadata here. The capture thread retains
   // exclusive ownership of the tap, aggregate and Objective-C objects.
   while work.recv().is_ok() {
    let ids = objc2::rc::autoreleasepool(|_| descendants(&selected));
    if done.send(ids).is_err() { break; }
   }
  }).map_err(|e| e.to_string())?;
  Ok(Self { request, result })
 }
 fn poll(&self, selected: &Target, since: Instant) -> Result<Option<Selection>, String> {
  // A completed enumeration can already be stale when capture resumes.
  if since.elapsed() >= Duration::from_secs(3) {
   return Err("无法及时核实应用声音来源，请重新接入".into());
  }
  let ids = match self.result.try_recv() {
   Ok(result) => result?,
   Err(std::sync::mpsc::TryRecvError::Empty) => return Ok(None),
   Err(_) => return Err("应用进程监测已停止".into()),
  };
  alive(selected)?;
  Ok(Some(ids))
 }
}

pub struct Tap {
 selected:Target,description:Retained<CATapDescription>,tap:AudioObjectID,aggregate:AudioObjectID,
 selection:Selection,checked:Instant,owner_checked:Instant,processes:Processes,refreshing:bool,waiting:Arc<AtomicBool>,
}
impl Tap {
 pub fn open(host:&cpal::Host,selected:Target,waiting:Arc<AtomicBool>)->Result<(cpal::Device,Self,String),String>{
  if !objc2::available!(macos = 14.2) { return Err("按应用录音需要 macOS 14.2 或更高版本。".into()); }
  objc2::rc::autoreleasepool(|_| Self::open_supported(host, selected, waiting))
 }
 fn open_supported(host:&cpal::Host,selected:Target,waiting:Arc<AtomicBool>)->Result<(cpal::Device,Self,String),String>{
  let initial = descendants(&selected)?;
  waiting.store(initial.waiting, Ordering::Release);
  let ids = initial.ids();
  let description=unsafe{CATapDescription::initStereoMixdownOfProcesses(CATapDescription::alloc(),&numbers(&ids))};
  unsafe{description.setPrivate(true);description.setExclusive(false);description.setMuteBehavior(CATapMuteBehavior::Unmuted);description.setName(&NSString::from_str("Lingji selected application"));}
  // A new instance with the same bundle must be selected explicitly.
  if objc2::available!(macos = 26.0) { unsafe { description.setProcessRestoreEnabled(false); } }
  let processes = Processes::start(selected.clone())?;
  let mut guard=Self{selected,description,tap:0,aggregate:0,selection:initial,checked:Instant::now(),owner_checked:Instant::now(),processes,refreshing:false,waiting};
  guard.validate()?;
  check(unsafe{AudioHardwareCreateProcessTap(Some(&guard.description),&mut guard.tap)})?;
  let uid=format!("com.lingji.application.{}.{}",std::process::id(),guard.tap);
  let properties=create_audio_aggregate_device_properties(unsafe{guard.description.UUID().UUIDString()},&uid,"Lingji selected application");
  check(unsafe{AudioHardwareCreateAggregateDevice(&properties,NonNull::from(&mut guard.aggregate))})?;
  let device_id = cpal::DeviceId::new(cpal::HostId::CoreAudio,uid);
  let deadline = Instant::now() + Duration::from_millis(700);
  let device = loop {
   if let Some(device) = host.device_by_id(&device_id).filter(|device| device.default_input_config().is_ok()) { break device; }
   if Instant::now() >= deadline { return Err("无法打开所选应用音源，请播放应用声音后重试。".into()); }
   std::thread::sleep(Duration::from_millis(50));
   alive(&guard.selected)?;
  };
  let label=list()?.applications.into_iter().find(|app|app.id==guard.selected.id()).map(|app|app.label).unwrap_or_else(||"所选应用".into());
  Ok((device,guard,format!("应用声音 · {label}")))
 }
 pub fn validate(&self) -> Result<(),String> {
  self.selection.validate(process, audio_process)?;
  alive(&self.selected)
 }
 pub fn refresh(&mut self)->Result<(),String>{
  // The metadata worker may be blocked in CoreAudio. Do not depend on
  // that round-trip to notice that the selected owner has already exited.
  if self.owner_checked.elapsed() >= Duration::from_millis(200) {
   alive(&self.selected)?;
   self.owner_checked = Instant::now();
  }
  if !self.refreshing {
   if self.checked.elapsed() < Duration::from_secs(1) { return Ok(()); }
   self.checked = Instant::now();
   self.processes.request.try_send(()).map_err(|_| "应用进程监测已停止")?;
   self.refreshing = true;
  }
  let Some(next) = self.processes.poll(&self.selected, self.checked)? else { return Ok(()); };
  self.refreshing = false;
  if self.selection.changed(&next)? {
   next.validate(process, audio_process)?;
   alive(&self.selected)?;
   objc2::rc::autoreleasepool(|_| self.refresh_processes(next.ids()))?;
  }
  // Output activity can change while the same IDs stay registered.
  self.waiting.store(next.waiting, Ordering::Release);
  self.selection = next;
  Ok(())
 }
 fn refresh_processes(&mut self, ids: Vec<AudioObjectID>)->Result<(),String>{
  unsafe{self.description.setProcesses(&numbers(&ids));self.description.setExclusive(false);}
  let description=&*self.description as *const CATapDescription;
  check(unsafe{AudioObjectSetPropertyData(self.tap,NonNull::from(&property(kAudioTapPropertyDescription)),0,std::ptr::null(),size_of::<*const CATapDescription>() as u32,NonNull::from(&description).cast())})?;Ok(())
 }
}
impl Drop for Tap {fn drop(&mut self){unsafe{if self.aggregate!=0{let _=AudioHardwareDestroyAggregateDevice(self.aggregate);}if self.tap!=0{let _=AudioHardwareDestroyProcessTap(self.tap);}}}}

// Aggregate-property builder adapted from CPAL 0.18.2 (Apache-2.0); see bundled CPAL-COPYING.
fn to_cfstring(cstr: &'static CStr) -> CFRetained<CFString> {
    unsafe {
        CFString::with_c_string(
            kCFAllocatorDefault,
            cstr.as_ptr(),
            0x08000100, /* UTF8 */
        )
    }
    .unwrap()
}

/// Rust reimplementation of the following:
/// ```c
/// tap_uid = [[tap_description UUID] UUIDString];
/// taps = @[
///     @{
///         @kAudioSubTapUIDKey : (NSString*)tap_uid,
///         @kAudioSubTapDriftCompensationKey : @YES,
///     },
/// ];
///
/// aggregate_device_properties = @{
///     @kAudioAggregateDeviceNameKey : @"MiniMetersAggregateDevice",
///     @kAudioAggregateDeviceUIDKey :
///         @"com.josephlyncheski.MiniMetersAggregateDevice",
///     @kAudioAggregateDeviceTapListKey : taps,
///     @kAudioAggregateDeviceTapAutoStartKey : @YES,
///     @kAudioAggregateDeviceIsPrivateKey : @YES,
/// };
/// ```
pub fn create_audio_aggregate_device_properties(
    tap_uid: Retained<NSString>,
    agg_uid: &str,
    agg_name: &str,
) -> CFRetained<CFDictionary> {
    let tap_inner = unsafe {
        let dict = CFMutableDictionary::new(
            kCFAllocatorDefault,
            2,
            &kCFTypeDictionaryKeyCallBacks,
            &kCFTypeDictionaryValueCallBacks,
        )
        .unwrap();

        CFMutableDictionary::set_value(
            Some(dict.as_ref()),
            &*to_cfstring(kAudioSubTapUIDKey) as *const _ as *const c_void,
            &*tap_uid as *const _ as *const c_void,
        );
        CFMutableDictionary::set_value(
            Some(dict.as_ref()),
            &*to_cfstring(kAudioSubTapDriftCompensationKey) as *const _ as *const c_void,
            &*NSNumber::initWithBool(NSNumber::alloc(), true) as *const _ as *const c_void,
        );

        dict
    };
    let _taps_list = [tap_inner];
    let taps = unsafe {
        CFArray::new(
            kCFAllocatorDefault,
            _taps_list.as_ptr() as *mut *const c_void,
            _taps_list.len() as _,
            &kCFTypeArrayCallBacks,
        )
        .unwrap()
    };
    let aggregate_dev_properties = unsafe {
        let dict = CFMutableDictionary::new(
            kCFAllocatorDefault,
            5,
            &kCFTypeDictionaryKeyCallBacks,
            &kCFTypeDictionaryValueCallBacks,
        )
        .unwrap();

        CFMutableDictionary::set_value(
            Some(dict.as_ref()),
            &*to_cfstring(kAudioAggregateDeviceNameKey) as *const _ as *const c_void,
            &*CFString::from_str(agg_name) as *const _ as *const c_void,
        );
        CFMutableDictionary::set_value(
            Some(dict.as_ref()),
            &*to_cfstring(kAudioAggregateDeviceUIDKey) as *const _ as *const c_void,
            &*CFString::from_str(agg_uid) as *const _ as *const c_void,
        );
        CFMutableDictionary::set_value(
            Some(dict.as_ref()),
            &*to_cfstring(kAudioAggregateDeviceTapListKey) as *const _ as *const c_void,
            &*taps as *const _ as *const c_void,
        );
        CFMutableDictionary::set_value(
            Some(dict.as_ref()),
            &*to_cfstring(kAudioAggregateDeviceTapAutoStartKey) as *const _ as *const c_void,
            &*NSNumber::initWithBool(NSNumber::alloc(), true) as *const _ as *const c_void,
        );
        CFMutableDictionary::set_value(
            Some(dict.as_ref()),
            &*to_cfstring(kAudioEndPointDeviceIsPrivateKey) as *const _ as *const c_void,
            &*NSNumber::initWithBool(NSNumber::alloc(), true) as *const _ as *const c_void,
        );

        CFRetained::cast_unchecked::<CFDictionary>(dict)
    };

    aggregate_dev_properties
}

#[cfg(test)]
mod tests {
 use super::*;
 #[test]
 fn a_saved_target_cannot_select_an_accessory_or_shared_runtime() {
  let pid = if std::process::id()==42 { 43 } else { 42 };
  let regular = NSApplicationActivationPolicy::Regular;
  assert!(selectable_host(pid, regular, Some("com.apple.Safari")));
  assert!(selectable_host(pid, regular, Some("local.test.Host")));
  assert!(!selectable_host(pid, NSApplicationActivationPolicy::Accessory, Some("local.test.Host")));
  assert!(!selectable_host(pid, regular, Some("com.apple.WebKit.GPU")));
  assert!(!selectable_host(std::process::id() as i32, regular, Some("local.test.Host")));
 }
 #[test]
 fn helper_attribution_needs_an_exact_unambiguous_bundle() {
  let safari = Some("com.apple.Safari");
  assert!(attributed_helper(safari, safari));
  assert!(!attributed_helper(None, safari));
  assert!(!attributed_helper(safari, Some("com.apple.Safari.helper")));
  assert!(!attributed_helper(safari, Some("com.apple.WebKit.WebContent")));
  assert!(!attributed_helper(safari, None));
 }
 #[test]
 fn helper_subtrees_need_a_proven_launchd_root_and_monotone_birth_times() {
  let roots = BTreeSet::from([30, 31]);
  let lookup = |pid| {
   let (parent, start) = match pid {
    10 => (1, 100), 11 => (10, 105), 30 => (1, 110), 31 => (1, 95),
    32 => (30, 120), 33 => (30, 107), 34 => (1, 122), 35 => (34, 125),
    36 => (42, 122), 37 => (37, 123), _ => return None,
   };
   Some(Process { parent, born: (start, 0) })
  };
  for pid in [10,11,30,32] { assert!(belongs(pid, 10, &roots, &BTreeSet::new(), lookup)); }
  for pid in [31,33,34,35,36,37] { assert!(!belongs(pid, 10, &roots, &BTreeSet::new(), lookup)); }
  assert!(!belongs(32, 10, &BTreeSet::new(), &BTreeSet::new(), lookup));
 }
 #[test]
 fn launching_another_regular_app_does_not_select_it_or_its_helpers() {
  let lookup = |pid| {
   let parent = match pid { 10 => 1, 11 | 20 => 10, 21 => 20, 30 => 1, 31 => 30, _ => return None };
   Some(Process { parent, born: (u64::from(pid), 0) })
  };
  let independent = BTreeSet::from([20, 30]);
  let helpers = BTreeSet::from([30]);
  for pid in [10,11] { assert!(belongs(pid, 10, &helpers, &independent, lookup)); }
  for pid in [20,21,30,31] { assert!(!belongs(pid, 10, &helpers, &independent, lookup)); }
  for pid in [20,21] { assert!(belongs(pid, 20, &helpers, &BTreeSet::from([10,30]), lookup)); }
 }
 fn fixture(ids: &[u32]) -> BTreeMap<AudioObjectID, (u32, Process)> {
  ids.iter().map(|&id| (id, (id + 100, Process {parent:1, born:(200,0)}))).collect()
 }
 #[test]
 fn reused_objects_pids_and_reparented_helpers_fail_closed() {
  let original = selection(fixture(&[8]), |_| true).unwrap();
  let idle = selection(fixture(&[8]), |_| false).unwrap();
  assert!(!original.changed(&idle).unwrap());
  let owner = original.members[&8].1;
  assert!(original.validate(|_| Some(owner), |_| Some(8)).is_ok());
  assert!(original.validate(|_| None, |_| Some(8)).is_err());
  assert!(original.validate(|_| Some(owner), |_| Some(9)).is_err());
  assert!(original.validate(|_| Some(Process{parent:42,..owner}), |_| Some(8)).is_err());
  let mut reused = selection(fixture(&[8]), |_| true).unwrap();
  reused.host = Some("local.test.Other".into());
  assert!(original.changed(&reused).is_err());
  reused.host = None;
  reused.members.get_mut(&8).unwrap().1.born = (201,0);
  assert!(original.changed(&reused).is_err());
  reused.members.insert(8,(1234,owner));
  assert!(original.changed(&reused).is_err());
  assert!(original.changed(&selection(fixture(&[8,9]), |_| true).unwrap()).unwrap());
 }
 #[test]
 fn exited_owner_is_rejected_even_before_its_parent_reaps_it() {
  use std::process::{Command, Stdio};
  let mut child = Command::new("/bin/cat").stdin(Stdio::piped()).spawn().unwrap();
  let identity = target(child.id()).unwrap();
  drop(child.stdin.take());
  let deadline = Instant::now() + Duration::from_secs(2);
  while alive(&identity).is_ok() && Instant::now() < deadline { std::thread::sleep(Duration::from_millis(10)); }
  let result = alive(&identity);
  child.wait().unwrap();
  assert!(result.is_err());
 }
 #[test]
 fn registered_host_is_not_proof_of_output_and_unowned_webkit_cannot_clear_waiting() {
  let idle = selection(fixture(&[8,8]), |object| object == 42).unwrap();
  assert_eq!(idle.ids(), vec![8]);
  assert!(idle.waiting);
  assert!(!selection(idle.members.clone(), |object| object == 8).unwrap().waiting);
  assert!(!selection(fixture(&[8,9]), |object| object == 9).unwrap().waiting);
  assert!(selection(fixture(&[]), |_| panic!("unattributed process must not be queried")).is_err());
 }
 #[test]
 fn ready_process_snapshot_still_requires_a_fresh_request_and_live_owner() {
  let current = target(std::process::id()).unwrap();
  let (request, _work) = std::sync::mpsc::sync_channel(1);
  let (done, result) = std::sync::mpsc::sync_channel(1);
  let processes = Processes { request, result };
  assert_eq!(processes.poll(&current, Instant::now()).unwrap(), None);
  done.send(Ok(Selection { host:None, members:fixture(&[7]), waiting:true })).unwrap();
  assert_eq!(processes.poll(&current, Instant::now()).unwrap(), Some(Selection { host:None, members:fixture(&[7]), waiting:true }));
  let stale = Target { pid: current.pid, started: format!("{}0", current.started) };
  done.send(Ok(Selection { host:None, members:fixture(&[7]), waiting:true })).unwrap();
  assert!(processes.poll(&stale, Instant::now()).is_err());
  done.send(Ok(Selection { host:None, members:fixture(&[7]), waiting:true })).unwrap();
  assert!(processes.poll(&current, Instant::now() - Duration::from_secs(4)).is_err());
 }
 #[test]
 fn process_identity_is_stable_and_reused_pid_cannot_broaden_the_tap(){
  let current=target(std::process::id()).unwrap();assert_eq!(target(current.pid),Some(current.clone()));assert!(alive(&current).is_ok());
  let stale=Target{pid:current.pid,started:format!("{}0",current.started)};assert!(alive(&stale).is_err());assert!(descendants(&stale).is_err());
  let host=cpal::default_host();assert!(Tap::open(&host,stale,Arc::default()).is_err());
 }
}
