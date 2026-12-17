use std::{ffi::c_void,sync::atomic::{AtomicU32,Ordering}};
static FAULT:AtomicU32=AtomicU32::new(0);
static RELEASES:AtomicU32=AtomicU32::new(0);
#[no_mangle]
unsafe extern "C" fn AudioObjectGetPropertyDataSize(_object:u32,_address:*const c_void,_qs:u32,_q:*const c_void,size:*mut u32)->i32{*size=if FAULT.load(Ordering::SeqCst)==9 || FAULT.load(Ordering::SeqCst)==12{8}else{4};0}
#[no_mangle]
unsafe extern "C" fn AudioObjectGetPropertyData(object:u32,address:*const c_void,_qs:u32,_q:*const c_void,size:*mut u32,data:*mut c_void)->i32{
 let selector=*(address as *const u32);let fault=FAULT.load(Ordering::SeqCst);
 if selector==u32::from_be_bytes(*b"prs#"){if fault==6{return -1;}*(data as *mut u32)=42;*size=4;if fault==9||fault==12{*(data as *mut u32).add(1)=43;*size=8;}return 0;}
 if selector==u32::from_be_bytes(*b"ppid"){if fault==1{return -1;}*(data as *mut i32)=if fault==8{0}else if fault==12{object as i32}else{i32::MAX};*size=4;return 0;}
 if selector==u32::from_be_bytes(*b"pbid"){if fault==2||fault==10||(object==43&&fault!=12){return -1;}*(data as *mut *const c_void)=std::ptr::dangling::<u8>().cast();*size=std::mem::size_of::<*const c_void>() as u32;return 0;}
 if selector==u32::from_be_bytes(*b"piri") || selector==u32::from_be_bytes(*b"piro"){
  if (fault==4 && selector==u32::from_be_bytes(*b"piri")) || (fault==5 && selector==u32::from_be_bytes(*b"piro")){return -1;}
  *(data as *mut u32)=u32::from(fault!=10 && (fault==11 || object==43 || selector==u32::from_be_bytes(*b"piri")));*size=if fault==7{1}else{4};return 0;
 }
 -1
}
#[no_mangle]
unsafe extern "C" fn CFStringGetCString(_value:*const c_void,buffer:*mut i8,_size:isize,_encoding:u32)->u8{
 if FAULT.load(Ordering::SeqCst)==3{return 0;}
 let name:&[u8]=if FAULT.load(Ordering::SeqCst)==11{b"com.bytedance.macos.feishu.iron\0"}else{b"com.google.Chrome\0"};std::ptr::copy_nonoverlapping(name.as_ptr().cast::<i8>(),buffer,name.len());1
}
#[no_mangle]
extern "C" fn CFRelease(_value:*const c_void){RELEASES.fetch_add(1,Ordering::SeqCst);}
fn main(){
 assert_eq!(macos::sample(true,false).unwrap(),vec![TargetActivity{app:"chrome",input:true,output:false,pids:vec![i32::MAX]}]);assert_eq!(RELEASES.load(Ordering::SeqCst),1);
 for fault in 1..=8{FAULT.store(fault,Ordering::SeqCst);let result=macos::sample(true,true);assert!(result.is_err(),"unknown metadata/property must not become inactive: fault={fault}, result={result:?}");}
 FAULT.store(9,Ordering::SeqCst);assert_eq!(macos::sample(true,false).unwrap(),vec![TargetActivity{app:"chrome",input:true,output:false,pids:vec![i32::MAX]}],"unrelated process without a bundle must not mask a positive sample");
 FAULT.store(10,Ordering::SeqCst);assert!(macos::sample(true,true).unwrap().is_empty(),"an idle process with no bundle cannot prevent stopping");
 FAULT.store(11,Ordering::SeqCst);assert_eq!(macos::sample(true,true).unwrap(),vec![TargetActivity{app:"feishu",input:true,output:true,pids:vec![i32::MAX]}]);
 assert!(macos::sample(true,false).unwrap().is_empty());
 FAULT.store(12,Ordering::SeqCst);assert_eq!(macos::sample(true,false).unwrap(),vec![TargetActivity{app:"chrome",input:true,output:true,pids:vec![42,43]}]);
 FAULT.store(3,Ordering::SeqCst);RELEASES.store(0,Ordering::SeqCst);assert!(macos::sample(true,true).is_err());assert_eq!(RELEASES.load(Ordering::SeqCst),1,"the returned bundle must be released on conversion failure");
}
