use super::{Application,Applications,Target};
use std::{collections::{BTreeMap,BTreeSet},ffi::{c_void,CStr},mem::size_of,ptr::NonNull,time::{Duration,Instant}};
use objc2::{rc::Retained,AnyThread};
use objc2_core_audio::*;
use objc2_core_foundation::{kCFAllocatorDefault,kCFTypeArrayCallBacks,kCFTypeDictionaryKeyCallBacks,kCFTypeDictionaryValueCallBacks,CFArray,CFDictionary,CFMutableDictionary,CFRetained,CFString};
use objc2_foundation::{NSArray,NSNumber,NSString};
use objc2_app_kit::{NSWorkspace,NSApplicationActivationPolicy};
use cpal::traits::{HostTrait,DeviceTrait};

fn info(pid:u32)->Option<libc::proc_bsdinfo>{
 let mut value=std::mem::MaybeUninit::<libc::proc_bsdinfo>::zeroed();
 let count=unsafe{libc::proc_pidinfo(pid as i32,libc::PROC_PIDTBSDINFO,0,value.as_mut_ptr().cast(),size_of::<libc::proc_bsdinfo>() as i32)};
 if count!=size_of::<libc::proc_bsdinfo>() as i32{return None;}Some(unsafe{value.assume_init()})
}
fn target(pid:u32)->Option<Target>{let value=info(pid)?;if value.pbi_uid!=unsafe{libc::geteuid()}{return None;}Some(Target{pid,started:format!("{}{:06}",value.pbi_start_tvsec,value.pbi_start_tvusec)})}
fn alive(selected:&Target)->Result<(),String>{if target(selected.pid).as_ref()!=Some(selected){return Err("所选应用已退出或重新启动，请重新选择应用。".into());}Ok(())}
pub fn list()->Result<Applications,String>{
 if !objc2::available!(macos = 14.2) {
  return Ok(Applications { supported:false, applications:Vec::new(), reason:Some("按应用录音需要 macOS 14.2 或更高版本。".into()) });
 }
 objc2::rc::autoreleasepool(|_| list_supported())
}
fn list_supported()->Result<Applications,String>{
 let mut apps=BTreeMap::new();
 for app in NSWorkspace::sharedWorkspace().runningApplications().iter(){
  let pid=app.processIdentifier();if pid<=0||pid as u32==std::process::id()||app.activationPolicy()!=NSApplicationActivationPolicy::Regular {continue;}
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
fn unique_bundle(pid: u32) -> Option<String> {
 let apps = NSWorkspace::sharedWorkspace().runningApplications();
 let mut regular = apps.iter().filter(|app| app.activationPolicy() == NSApplicationActivationPolicy::Regular);
 let bundle = regular.find(|app| app.processIdentifier() == pid as i32)?.bundleIdentifier()?.to_string();
 if bundle.is_empty() || apps.iter().any(|app| app.processIdentifier() != pid as i32
    && app.activationPolicy() == NSApplicationActivationPolicy::Regular
    && app.bundleIdentifier().is_some_and(|other| other.to_string() == bundle)) { return None; }
 Some(bundle)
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
#[derive(Clone, Copy)]
struct Process { parent: u32, born: Birth }
fn process(pid: u32) -> Option<Process> {
 let p = info(pid)?;
 if p.pbi_uid != unsafe { libc::geteuid() } || p.pbi_pid != pid { return None; }
 Some(Process { parent: p.pbi_ppid, born: (p.pbi_start_tvsec, p.pbi_start_tvusec) })
}
fn belongs(mut pid: u32, selected: u32, helpers: &BTreeSet<u32>, mut lookup: impl FnMut(u32) -> Option<Process>) -> bool {
 let Some(host) = lookup(selected) else { return false; };
 let mut child_birth = (u64::MAX,u64::MAX);
 for _ in 0..32 {
  if pid <= 1 { return false; }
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
fn descendants(selected:&Target)->Result<Vec<AudioObjectID>,String>{
 alive(selected)?;
 let mut parents = BTreeMap::new();
 let mut lookup = |pid| *parents.entry(pid).or_insert_with(|| process(pid));
 let mut candidates = Vec::new();
 let mut helpers = BTreeSet::new();
 let mut selected_bundle = None;
 for object in objects()? {
  let mut pid=0u32;let mut bytes=size_of::<u32>() as u32;let address=property(kAudioProcessPropertyPID);
  if unsafe{AudioObjectGetPropertyData(object,NonNull::from(&address),0,std::ptr::null(),NonNull::from(&mut bytes),NonNull::from(&mut pid).cast())}!=0 || bytes as usize != size_of::<u32>() {continue;}
  if pid <= 1 || pid == std::process::id() { continue; }
  if pid != selected.pid && lookup(pid).is_some_and(|p| p.parent == 1) {
   let bundle = selected_bundle.get_or_insert_with(|| unique_bundle(selected.pid));
   if bundle.is_some() && attributed_helper(bundle.as_deref(), audio_bundle(object).as_deref()) {
    helpers.insert(pid);
   }
  }
  candidates.push((object,pid));
 }
 // Enumerate first: a child audio client can precede the attributed XPC
 // service in the CoreAudio snapshot. Never infer a host from generic WebKit.
 let mut result = Vec::new();
 for (object,pid) in candidates {
  if belongs(pid, selected.pid, &helpers, &mut lookup) { result.push(object); }
 }
 result.sort_unstable();result.dedup();alive(selected)?;
 if result.is_empty() {return Err("无法确认所选应用的音频进程，请先播放声音或重新选择应用。".into());}
 Ok(result)
}
fn check(status:i32)->Result<(),String>{if status==0{Ok(())}else{Err(format!("无法接入所选应用声音，请检查音频权限后重试（{status}）。"))}}
fn numbers(ids:&[AudioObjectID])->Retained<NSArray<NSNumber>>{NSArray::from_retained_slice(&ids.iter().map(|id|NSNumber::new_u32(*id)).collect::<Vec<_>>())}

struct Processes {
 request: std::sync::mpsc::SyncSender<()>,
 result: std::sync::mpsc::Receiver<Result<Vec<AudioObjectID>, String>>,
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
 fn poll(&self, selected: &Target, since: Instant) -> Result<Option<Vec<AudioObjectID>>, String> {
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
 ids:Vec<AudioObjectID>,checked:Instant,processes:Processes,refreshing:bool,
}
impl Tap {
 pub fn open(host:&cpal::Host,selected:Target)->Result<(cpal::Device,Self,String),String>{
  if !objc2::available!(macos = 14.2) { return Err("按应用录音需要 macOS 14.2 或更高版本。".into()); }
  objc2::rc::autoreleasepool(|_| Self::open_supported(host, selected))
 }
 fn open_supported(host:&cpal::Host,selected:Target)->Result<(cpal::Device,Self,String),String>{
  alive(&selected)?;let ids=descendants(&selected)?;
  let description=unsafe{CATapDescription::initStereoMixdownOfProcesses(CATapDescription::alloc(),&numbers(&ids))};
  unsafe{description.setPrivate(true);description.setExclusive(false);description.setMuteBehavior(CATapMuteBehavior::Unmuted);description.setName(&NSString::from_str("Lingji selected application"));}
  // A new instance with the same bundle must be selected explicitly.
  if objc2::available!(macos = 26.0) { unsafe { description.setProcessRestoreEnabled(false); } }
  let processes = Processes::start(selected.clone())?;
  let mut guard=Self{selected,description,tap:0,aggregate:0,ids,checked:Instant::now(),processes,refreshing:false};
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
 pub fn refresh(&mut self)->Result<(),String>{
  if !self.refreshing {
   if self.checked.elapsed() < Duration::from_secs(1) { return Ok(()); }
   self.checked = Instant::now();
   self.processes.request.try_send(()).map_err(|_| "应用进程监测已停止")?;
   self.refreshing = true;
  }
  let Some(ids) = self.processes.poll(&self.selected, self.checked)? else { return Ok(()); };
  self.refreshing = false;
  if ids == self.ids { return Ok(()); }
  objc2::rc::autoreleasepool(|_| self.refresh_processes(ids))
 }
 fn refresh_processes(&mut self, ids: Vec<AudioObjectID>)->Result<(),String>{
  unsafe{self.description.setProcesses(&numbers(&ids));self.description.setExclusive(false);}
  let description=&*self.description as *const CATapDescription;
  check(unsafe{AudioObjectSetPropertyData(self.tap,NonNull::from(&property(kAudioTapPropertyDescription)),0,std::ptr::null(),size_of::<*const CATapDescription>() as u32,NonNull::from(&description).cast())})?;self.ids=ids;Ok(())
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
  for pid in [10,11,30,32] { assert!(belongs(pid, 10, &roots, lookup)); }
  for pid in [31,33,34,35,36,37] { assert!(!belongs(pid, 10, &roots, lookup)); }
  assert!(!belongs(32, 10, &BTreeSet::new(), lookup));
 }
 #[test]
 fn ready_process_snapshot_still_requires_a_fresh_request_and_live_owner() {
  let current = target(std::process::id()).unwrap();
  let (request, _work) = std::sync::mpsc::sync_channel(1);
  let (done, result) = std::sync::mpsc::sync_channel(1);
  let processes = Processes { request, result };
  assert_eq!(processes.poll(&current, Instant::now()).unwrap(), None);
  done.send(Ok(vec![7])).unwrap();
  assert_eq!(processes.poll(&current, Instant::now()).unwrap(), Some(vec![7]));
  let stale = Target { pid: current.pid, started: format!("{}0", current.started) };
  done.send(Ok(vec![7])).unwrap();
  assert!(processes.poll(&stale, Instant::now()).is_err());
  done.send(Ok(vec![7])).unwrap();
  assert!(processes.poll(&current, Instant::now() - Duration::from_secs(4)).is_err());
 }
 #[test]
 fn process_identity_is_stable_and_reused_pid_cannot_broaden_the_tap(){
  let current=target(std::process::id()).unwrap();assert_eq!(target(current.pid),Some(current.clone()));assert!(alive(&current).is_ok());
  let stale=Target{pid:current.pid,started:format!("{}0",current.started)};assert!(alive(&stale).is_err());assert!(descendants(&stale).is_err());
  let host=cpal::default_host();assert!(Tap::open(&host,stale).is_err());
 }
}
