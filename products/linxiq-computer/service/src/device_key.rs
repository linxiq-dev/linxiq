use std::ptr::{null, null_mut};
use windows_sys::Win32::Foundation::{NTE_BAD_KEYSET, NTE_EXISTS, NTE_NOT_FOUND, NTE_NOT_SUPPORTED};
use windows_sys::Win32::Security::Cryptography::{
    NCryptCreatePersistedKey, NCryptExportKey, NCryptFinalizeKey, NCryptFreeObject,
    NCryptOpenKey, NCryptOpenStorageProvider, NCryptSignHash, BCRYPT_ECCPUBLIC_BLOB,
    BCRYPT_ECDSA_PUBLIC_P256_MAGIC, MS_PLATFORM_CRYPTO_PROVIDER, NCRYPT_ECDSA_P256_ALGORITHM,
    NCRYPT_MACHINE_KEY_FLAG, NCRYPT_SILENT_FLAG,
};

struct Handle(usize);
impl Drop for Handle {
    fn drop(&mut self) {
        if self.0 != 0 {
            unsafe { NCryptFreeObject(self.0); }
        }
    }
}

fn check(status: i32) -> Result<(), i32> {
    if status == 0 { Ok(()) } else { Err(status) }
}

fn key_for(scope: &str, create: bool, machine: bool) -> Result<Handle, i32> {
    let mut provider = Handle(0);
    let mut key = Handle(0);
    let name: Vec<u16> = format!("Linxiq.Device.v1.{scope}").encode_utf16().chain([0]).collect();
    let flags = if machine { NCRYPT_MACHINE_KEY_FLAG } else { 0 };
    unsafe {
        check(NCryptOpenStorageProvider(&mut provider.0, MS_PLATFORM_CRYPTO_PROVIDER, 0))?;
        let status = NCryptOpenKey(provider.0, &mut key.0, name.as_ptr(), 0, flags | NCRYPT_SILENT_FLAG);
        if create && [NTE_BAD_KEYSET, NTE_NOT_FOUND].contains(&status) {
            let status = NCryptCreatePersistedKey(provider.0, &mut key.0, NCRYPT_ECDSA_P256_ALGORITHM, name.as_ptr(), 0, flags);
            if status == NTE_EXISTS {
                check(NCryptOpenKey(provider.0, &mut key.0, name.as_ptr(), 0, flags | NCRYPT_SILENT_FLAG))?;
            } else {
                check(status)?;
                check(NCryptFinalizeKey(key.0, NCRYPT_SILENT_FLAG))?;
            }
        } else {
            check(status)?;
        }
    }
    Ok(key)
}

fn public_key(key: &Handle) -> Result<Vec<u8>, i32> {
    let mut raw = [0; 72];
    let mut length = 0;
    unsafe {
        check(NCryptExportKey(key.0, 0, BCRYPT_ECCPUBLIC_BLOB, null(), raw.as_mut_ptr(), raw.len() as u32, &mut length, 0))?;
    }
    if length != 72 || raw[..4] != BCRYPT_ECDSA_PUBLIC_P256_MAGIC.to_le_bytes() || raw[4..8] != 32u32.to_le_bytes() {
        return Err(NTE_NOT_SUPPORTED);
    }
    Ok([&[4u8], &raw[8..]].concat())
}

fn sign(key: &Handle, hash: &[u8; 32]) -> Result<Vec<u8>, i32> {
    let mut signature = [0; 64];
    let mut length = 0;
    unsafe {
        check(NCryptSignHash(key.0, null_mut(), hash.as_ptr(), hash.len() as u32, signature.as_mut_ptr(), signature.len() as u32, &mut length, NCRYPT_SILENT_FLAG))?;
    }
    if length != 64 { return Err(NTE_NOT_SUPPORTED); }
    Ok(signature.to_vec())
}

pub fn run(args: &[String]) -> i32 {
    let [scope, method, remaining @ ..] = args else { return 2 };
    if scope.len() != 64 || !scope.bytes().all(|byte| byte.is_ascii_hexdigit()) { return 2; }
    let machine = std::env::var("LINXIQ_MODE").as_deref() == Ok("service");
    let result = match (method.as_str(), remaining) {
        ("public", []) => key_for(scope, true, machine).and_then(|key| public_key(&key)),
        ("sign", [digest]) if digest.len() == 64 && digest.bytes().all(|byte| byte.is_ascii_hexdigit()) => {
            let mut hash = [0; 32];
            for (index, byte) in hash.iter_mut().enumerate() {
                *byte = u8::from_str_radix(&digest[index * 2..index * 2 + 2], 16).expect("validated hex digest");
            }
            key_for(scope, false, machine).and_then(|key| sign(&key, &hash))
        }
        _ => return 2,
    };
    match result {
        Ok(bytes) => {
            println!("{}", bytes.iter().map(|byte| format!("{byte:02x}")).collect::<String>());
            0
        }
        Err(status) => {
            eprintln!("Windows device key error (0x{:08x})", status as u32);
            if status == NTE_NOT_SUPPORTED { 3 } else { 1 }
        }
    }
}
