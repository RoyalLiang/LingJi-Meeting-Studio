use std::ffi::{CStr, CString};

extern "C" {
    fn lingji_meeting_window(
        action: *const libc::c_char,
        scope: *const libc::c_char,
        key: *const libc::c_char,
    ) -> *mut libc::c_char;
}

pub fn request(action: &str, scope: &str, key: &str) -> Result<serde_json::Value, String> {
    if !matches!(scope, "all" | "browser" | "feishu" | "chrome" | "edge")
        || !matches!(action, "list" | "permission" | "auto" | "manual" | "presence")
        || (matches!(action, "manual" | "presence") && key.is_empty())
        || key.len() > 64
    {
        return Err("会议窗口请求无效".into());
    }
    let action = CString::new(action).unwrap();
    let scope = CString::new(scope).unwrap();
    let key = CString::new(key).map_err(|_| "会议窗口标识无效")?;
    // The Objective-C bridge returns either NULL or an owned strdup string.
    unsafe {
        let response = lingji_meeting_window(action.as_ptr(), scope.as_ptr(), key.as_ptr());
        if response.is_null() {
            return Err("会议窗口暂不可用".into());
        }
        let result = serde_json::from_slice(CStr::from_ptr(response).to_bytes());
        libc::free(response.cast());
        result.map_err(|_| "无法读取会议窗口".into())
    }
}

#[cfg(test)]
mod tests {
    #[test]
    fn rejects_unscoped_requests_before_accessing_the_screen() {
        for (action, scope, key) in [
            ("manual", "all", ""),
            ("presence", "feishu", ""),
            ("auto", "monitor", ""),
            ("desktop", "all", ""),
            ("manual", "chrome", "a\0b"),
        ] {
            assert!(super::request(action, scope, key).is_err());
        }
    }
}
