use sha2::{Digest, Sha256};
use std::{
    fs,
    io::{ErrorKind, Write},
    path::Path,
};
use subtle::ConstantTimeEq;

const SERVICE: &str = "com.rookiehouse.lingji.integration-key.v1";
const UNAVAILABLE: &str = "系统密钥库不可用，请解锁后重新打开，或挂载原主密钥。";
const MISMATCH: &str = "本机主密钥与已有资料不匹配，请恢复原主密钥。";

fn optional(path: &Path) -> Result<Option<Vec<u8>>, String> {
    match fs::read(path) {
        Ok(bytes) => Ok(Some(bytes)),
        Err(e) if e.kind() == ErrorKind::NotFound => Ok(None),
        Err(e) => Err(e.to_string()),
    }
}

fn install_marker(root: &Path, name: &str, value: &[u8]) -> Result<(), String> {
    let mut temp = tempfile::NamedTempFile::new_in(root).map_err(|e| e.to_string())?;
    temp.write_all(value)
        .and_then(|_| temp.as_file().sync_all())
        .map_err(|e| e.to_string())?;
    match temp.persist_noclobber(root.join(name)) {
        Ok(_) => {}
        Err(e)
            if e.error.kind() == ErrorKind::AlreadyExists
                && fs::read(root.join(name)).ok().as_deref() == Some(value) => {}
        Err(e) => return Err(e.to_string()),
    }
    #[cfg(unix)]
    fs::File::open(root)
        .and_then(|f| f.sync_all())
        .map_err(|e| e.to_string())?;
    Ok(())
}

pub fn prepare(root: &Path) -> Result<Option<Vec<u8>>, String> {
    if std::env::var_os("RECORD_INTEGRATIONS_KEY_FILE").is_some_and(|v| !v.is_empty()) {
        return Ok(None);
    }
    prepare_with(
        root,
        |id| {
            let entry = keyring::Entry::new(SERVICE, id).map_err(|_| ())?;
            match entry.get_secret() {
                Ok(key) => Ok(Some(key)),
                Err(keyring::Error::NoEntry) => Ok(None),
                Err(_) => Err(()),
            }
        },
        |id, key| {
            keyring::Entry::new(SERVICE, id)
                .and_then(|entry| entry.set_secret(key))
                .map_err(|_| ())
        },
    )
}

fn prepare_with(
    root: &Path,
    read: impl Fn(&str) -> Result<Option<Vec<u8>>, ()>,
    store: impl Fn(&str, &[u8]) -> Result<(), ()>,
) -> Result<Option<Vec<u8>>, String> {
    let pin = optional(&root.join("integrations.os-key-id"))?;
    // Keep the original keychain account when a profile directory is moved.
    let account = match &pin {
        Some(id) => std::str::from_utf8(id)
            .ok()
            .filter(|v| v.len() == 64 && v.bytes().all(|b| b.is_ascii_hexdigit()))
            .ok_or(MISMATCH)?
            .to_owned(),
        None => format!(
            "{:x}",
            Sha256::digest(
                root.canonicalize()
                    .map_err(|e| e.to_string())?
                    .as_os_str()
                    .as_encoded_bytes()
            )
        ),
    };
    let existing = match read(&account) {
        Ok(key) => key,
        Err(()) if pin.is_none() => return Ok(None),
        Err(()) => return Err(UNAVAILABLE.into()),
    };
    let local = root.join("integrations.key");
    let raw = optional(&local)?;
    if raw.as_ref().is_some_and(|key| key.len() != 32) {
        return Err(MISMATCH.into());
    }
    let fingerprint = optional(&root.join("integrations.key-id"))?;
    let key = match existing {
        Some(key) => key,
        None if pin.is_some() => return Err(UNAVAILABLE.into()),
        None => {
            let mut candidate = match &raw {
                Some(key) => key.clone(),
                None if fingerprint.is_some() => return Err(MISMATCH.into()),
                None => {
                    let mut bytes = vec![0; 32];
                    getrandom::fill(&mut bytes).map_err(|e| e.to_string())?;
                    bytes
                }
            };
            if fingerprint
                .as_ref()
                .is_some_and(|id| *id != format!("{:x}", Sha256::digest(&candidate)).as_bytes())
            {
                return Err(MISMATCH.into());
            }
            if store(&account, &candidate).is_err() {
                // Preserve the same key even when the storage service failed ambiguously.
                if raw.is_none() {
                    install_marker(root, "integrations.key", &candidate)?;
                }
                candidate.fill(0);
                return Ok(None);
            }
            let verified = read(&account)
                .map_err(|_| UNAVAILABLE)?
                .ok_or(UNAVAILABLE)?;
            let matches = bool::from(verified.ct_eq(&candidate));
            candidate.fill(0);
            if !matches {
                return Err(MISMATCH.into());
            }
            verified
        }
    };
    if key.len() != 32 || raw.as_ref().is_some_and(|old| !bool::from(old.ct_eq(&key))) {
        return Err(MISMATCH.into());
    }
    let id = format!("{:x}", Sha256::digest(&key));
    if fingerprint.as_ref().is_some_and(|old| old != id.as_bytes()) {
        return Err(MISMATCH.into());
    }
    if pin.is_none() {
        install_marker(root, "integrations.os-key-id", account.as_bytes())?;
    }
    if fingerprint.is_none() {
        install_marker(root, "integrations.key-id", id.as_bytes())?;
    }
    // Remove the old local copy only after the key is readable from the OS and both markers are durable.
    if raw.is_some() {
        fs::remove_file(local).map_err(|e| e.to_string())?;
    }
    Ok(Some(key))
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::cell::RefCell;

    #[test]
    fn migration_keeps_the_old_key_and_refuses_downgrade_or_replacement() {
        let dir = tempfile::tempdir().unwrap();
        let root = dir.path();
        let key = vec![7_u8; 32];
        fs::write(root.join("integrations.key"), &key).unwrap();
        let saved = RefCell::new(None);
        let read = |_: &str| Ok(saved.borrow().clone());
        let store = |_: &str, value: &[u8]| {
            *saved.borrow_mut() = Some(value.to_vec());
            Ok(())
        };
        assert_eq!(prepare_with(root, read, store).unwrap(), Some(key.clone()));
        assert!(!root.join("integrations.key").exists());
        assert_eq!(prepare_with(root, read, store).unwrap(), Some(key));
        assert!(prepare_with(root, |_| Err(()), store).is_err());
        *saved.borrow_mut() = None;
        assert!(prepare_with(root, read, store).is_err());
        *saved.borrow_mut() = Some(vec![9; 32]);
        assert!(prepare_with(root, read, store).is_err());
        assert!(!root.join("integrations.key").exists());
    }

    #[test]
    fn unavailable_store_preserves_headless_compatibility_and_interrupted_setup() {
        let dir = tempfile::tempdir().unwrap();
        let root = dir.path();
        assert_eq!(
            prepare_with(root, |_| Err(()), |_, _| unreachable!()).unwrap(),
            None
        );
        assert!(!root.join("integrations.os-key-id").exists());
        let ambiguous = RefCell::new(None);
        assert_eq!(
            prepare_with(
                root,
                |_| Ok(None),
                |_, value| {
                    *ambiguous.borrow_mut() = Some(value.to_vec());
                    Err(())
                }
            )
            .unwrap(),
            None
        );
        let key = fs::read(root.join("integrations.key")).unwrap();
        assert_eq!(
            prepare_with(
                root,
                |_| Ok(ambiguous.borrow().clone()),
                |_, _| unreachable!()
            )
            .unwrap(),
            Some(key)
        );
    }

    #[test]
    #[ignore = "requires an unlocked test credential store"]
    fn desktop_system_credential_round_trip() {
        let dir = tempfile::tempdir().unwrap();
        let root = dir.path();
        fs::write(root.join("integrations.key"), [5_u8; 32]).unwrap();
        let id = format!(
            "{:x}",
            Sha256::digest(root.canonicalize().unwrap().as_os_str().as_encoded_bytes())
        );
        let entry = keyring::Entry::new(SERVICE, &id).unwrap();
        struct Remove(keyring::Entry);
        impl Drop for Remove {
            fn drop(&mut self) {
                let _ = self.0.delete_credential();
            }
        }
        let _remove = Remove(entry);
        assert_eq!(prepare(root).unwrap(), Some(vec![5_u8; 32]));
        assert_eq!(prepare(root).unwrap(), Some(vec![5_u8; 32]));
        assert!(!root.join("integrations.key").exists());
    }
}
