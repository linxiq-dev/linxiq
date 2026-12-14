//! Windows: the network adapter list libnice asks for, read once per request.
//!
//! libnice reads the adapters (GetAdaptersAddresses) for each host candidate's priority and for each UDP socket it
//! opens. On a computer with many adapters (TOWER-PC: 28, VPNs and Hyper-V switches among them) each answer takes 3–5 ms:
//! about 8 ms of the gathering a viewer waits for. libnice's import of the function (nice-10.dll) is pointed here; the
//! list is read when the request comes, while the capture starts, and libnice's calls in the next seconds are answered
//! from it. Turned off with DSH_SCREEN_ADAPTER_CACHE=0.
use std::ffi::{c_void, CStr};
use std::sync::{Mutex, OnceLock};
use std::time::{Duration, Instant};

type GetAdaptersAddresses = unsafe extern "system" fn(u32, u32, *mut c_void, *mut c_void, *mut u32) -> u32;

const NO_ERROR: u32 = 0;
const ERROR_BUFFER_OVERFLOW: u32 = 111;
/// What libnice asks for: any family, without anycast, multicast and DNS server addresses.
const AF_UNSPEC: u32 = 0;
const LIBNICE_FLAGS: u32 = 0x2 | 0x4 | 0x8;
/// How long a list read answers libnice: its calls for one viewer come within some 20 ms.
const FRESH: Duration = Duration::from_secs(5);

/// A list read: the function's own output, kept for good. Its entries link to each other by address, so the first one,
/// copied into a caller's buffer, still links into this copy (which never changes and is never freed).
struct Read { family: u32, flags: u32, at: Instant, bytes: u32, data: &'static [u64] }

static REAL: OnceLock<GetAdaptersAddresses> = OnceLock::new();
static LAST: Mutex<Option<Read>> = Mutex::new(None);

/// Points libnice's import of GetAdaptersAddresses here. False when it is not loaded or its imports are not as expected.
pub fn install() -> bool {
    use windows_sys::Win32::System::Memory::{VirtualProtect, PAGE_READWRITE};
    if REAL.get().is_some() { return true }
    if std::env::var("DSH_SCREEN_ADAPTER_CACHE").is_ok_and(|value| value == "0") { return false }
    unsafe {
        let Some(slot) = import_slot(windows_sys::w!("nice-10.dll"), b"IPHLPAPI.DLL", b"GetAdaptersAddresses") else { return false };
        // The function it replaces is known before anything can call the replacement.
        let real = slot.read_volatile();
        if real == 0 || REAL.set(std::mem::transmute::<usize, GetAdaptersAddresses>(real)).is_err() { return false }
        let mut protection = 0;
        if VirtualProtect(slot.cast(), 8, PAGE_READWRITE, &mut protection) == 0 { return false }
        slot.write_volatile(cached as GetAdaptersAddresses as usize);
        VirtualProtect(slot.cast(), 8, protection, &mut protection);
    }
    true
}

/// Reads the list for libnice's next calls (on its own thread: the read takes some milliseconds).
pub fn refresh() {
    let Some(real) = REAL.get().copied() else { return };
    std::thread::spawn(move || {
        let mut last = LAST.lock().unwrap_or_else(|poisoned| poisoned.into_inner());
        if let Some(read) = unsafe { read_list(real, AF_UNSPEC, LIBNICE_FLAGS) } { *last = Some(read) }
    });
}

unsafe fn read_list(real: GetAdaptersAddresses, family: u32, flags: u32) -> Option<Read> {
    let mut bytes = 0u32;
    if real(family, flags, std::ptr::null_mut(), std::ptr::null_mut(), &mut bytes) != ERROR_BUFFER_OVERFLOW { return None }
    for _ in 0..3 {
        let mut data = vec![0u64; bytes.div_ceil(8) as usize];
        let mut size = (data.len() * 8) as u32;
        match real(family, flags, std::ptr::null_mut(), data.as_mut_ptr().cast(), &mut size) {
            NO_ERROR => return Some(Read { family, flags, at: Instant::now(), bytes: (data.len() * 8) as u32, data: Box::leak(data.into_boxed_slice()) }),
            ERROR_BUFFER_OVERFLOW => bytes = size.max(bytes) + 1024,
            _ => return None,
        }
    }
    None
}

unsafe extern "system" fn cached(family: u32, flags: u32, reserved: *mut c_void, addresses: *mut c_void, size: *mut u32) -> u32 {
    let real = *REAL.get().expect("installed with the function it replaces");
    if !reserved.is_null() || size.is_null() { return real(family, flags, reserved, addresses, size) }
    let (data, bytes) = {
        // A read under way (refresh) is waited for.
        let mut last = LAST.lock().unwrap_or_else(|poisoned| poisoned.into_inner());
        let fresh = last.as_ref().filter(|read| read.family == family && read.flags == flags && read.at.elapsed() < FRESH);
        match fresh {
            Some(read) => (read.data, read.bytes),
            None => match read_list(real, family, flags) {
                Some(read) => { let answer = (read.data, read.bytes); *last = Some(read); answer }
                None => { drop(last); return real(family, flags, reserved, addresses, size) }
            },
        }
    };
    if addresses.is_null() || *size < bytes { *size = bytes; return ERROR_BUFFER_OVERFLOW }
    std::ptr::copy_nonoverlapping(data.as_ptr().cast::<u8>(), addresses.cast::<u8>(), bytes as usize);
    NO_ERROR
}

/// The import address table entry of `function` (imported by name from `library`) in `module`.
unsafe fn import_slot(module: *const u16, library: &[u8], function: &[u8]) -> Option<*mut usize> {
    let base = windows_sys::Win32::System::LibraryLoader::GetModuleHandleW(module) as *const u8;
    if base.is_null() || base.cast::<u16>().read_unaligned() != 0x5a4d { return None }
    let nt = base.add(base.add(0x3c).cast::<u32>().read_unaligned() as usize);
    let optional = nt.add(24);
    // "PE\0\0", a 64-bit optional header.
    if nt.cast::<u32>().read_unaligned() != 0x4550 || optional.cast::<u16>().read_unaligned() != 0x20b { return None }
    // Data directory 1 (imports): its descriptors are OriginalFirstThunk, TimeDateStamp, ForwarderChain, Name, FirstThunk.
    let imports = optional.add(112 + 8).cast::<u32>().read_unaligned();
    if imports == 0 { return None }
    let mut descriptor = base.add(imports as usize).cast::<u32>();
    loop {
        let name = descriptor.add(3).read_unaligned();
        if name == 0 { return None }
        let (names, slots) = (descriptor.read_unaligned(), descriptor.add(4).read_unaligned());
        if names != 0 && CStr::from_ptr(base.add(name as usize).cast()).to_bytes().eq_ignore_ascii_case(library) {
            for index in 0.. {
                let entry = base.add(names as usize).cast::<u64>().add(index).read_unaligned();
                if entry == 0 { break }
                // By name (not by ordinal): a hint, then the name.
                if entry >> 63 == 0 && CStr::from_ptr(base.add(entry as usize + 2).cast()).to_bytes() == function {
                    return Some(base.add(slots as usize).cast::<usize>().add(index).cast_mut())
                }
            }
        }
        descriptor = descriptor.add(5);
    }
}
