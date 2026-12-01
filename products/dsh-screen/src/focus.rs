//! Whether the active control can accept text. No field values are read.

#[cfg(target_os = "macos")]
pub fn editable() -> bool {
    use objc2_core_foundation::{CFBoolean, CFRetained, CFString, CFType};
    use std::ptr::{null_mut, NonNull};

    #[link(name = "ApplicationServices", kind = "framework")]
    extern "C" {
        fn AXIsProcessTrusted() -> u8;
        fn AXUIElementCreateSystemWide() -> *mut CFType;
        fn AXUIElementSetMessagingTimeout(element: &CFType, seconds: f32) -> i32;
        fn AXUIElementCopyAttributeValue(element: &CFType, name: &CFString, value: *mut *mut CFType) -> i32;
        fn AXUIElementIsAttributeSettable(element: &CFType, name: &CFString, settable: *mut u8) -> i32;
    }

    fn attribute(element: &CFType, name: &str) -> Option<CFRetained<CFType>> {
        let mut result = null_mut();
        let name = CFString::from_str(name);
        // A successful Copy returns a retained object.
        let status = unsafe { AXUIElementCopyAttributeValue(element, &name, &mut result) };
        if status != 0 {
            return None;
        }
        NonNull::new(result).map(|ptr| unsafe { CFRetained::from_raw(ptr) })
    }

    fn flag(element: &CFType, name: &str) -> Option<bool> {
        let value = attribute(element, name)?.downcast::<CFBoolean>().ok()?;
        Some(value.as_bool())
    }

    if unsafe { AXIsProcessTrusted() } == 0 {
        return false;
    }
    let Some(system) = NonNull::new(unsafe { AXUIElementCreateSystemWide() }) else { return false };
    let system = unsafe { CFRetained::from_raw(system) };
    // Bound IPC to apps that are loading or unresponsive.
    unsafe { AXUIElementSetMessagingTimeout(&system, 0.25) };
    let Some(element) = attribute(&system, "AXFocusedUIElement") else { return false };
    if flag(&element, "AXEnabled") == Some(false) {
        return false;
    }
    if let Some(editable) = flag(&element, "AXEditable") {
        return editable;
    }
    let Some(role) = attribute(&element, "AXRole").and_then(|value| value.downcast::<CFString>().ok()) else { return false };
    if !matches!(role.to_string().as_str(), "AXTextField" | "AXTextArea" | "AXSearchField" | "AXComboBox") {
        return false;
    }
    let mut settable = 0;
    let value = CFString::from_str("AXValue");
    let status = unsafe { AXUIElementIsAttributeSettable(&element, &value, &mut settable) };
    status == 0 && settable != 0
}

#[cfg(windows)]
pub fn editable() -> bool {
    use windows::core::Interface;
    use windows::Win32::System::Com::{CoCreateInstance, CoInitializeEx, CoUninitialize, CLSCTX_INPROC_SERVER, COINIT_MULTITHREADED};
    use windows::Win32::System::Variant::{VariantClear, VariantToBoolean, VT_BOOL};
    use windows::Win32::UI::Accessibility::{
        CUIAutomation8, IUIAutomation, IUIAutomation2, IUIAutomationTextPattern, IUIAutomationValuePattern,
        UIA_DocumentControlTypeId, UIA_EditControlTypeId, UIA_IsReadOnlyAttributeId, UIA_TextPatternId, UIA_ValuePatternId,
    };

    struct Apartment;
    impl Drop for Apartment {
        fn drop(&mut self) { unsafe { CoUninitialize() } }
    }

    // The worker runs on the normal interactive desktop. UI Automation cannot describe controls on Winlogon.
    if !crate::winput::input_desktop_name().eq_ignore_ascii_case("Default") {
        return false;
    }
    let query = || -> windows::core::Result<bool> {
        unsafe {
            CoInitializeEx(None, COINIT_MULTITHREADED).ok()?;
            let _apartment = Apartment;
            let automation: IUIAutomation = CoCreateInstance(&CUIAutomation8, None, CLSCTX_INPROC_SERVER)?;
            let timeouts = automation.cast::<IUIAutomation2>()?;
            timeouts.SetConnectionTimeout(350)?;
            timeouts.SetTransactionTimeout(350)?;
            let element = automation.GetFocusedElement()?;
            if !element.CurrentHasKeyboardFocus()?.as_bool() || !element.CurrentIsEnabled()?.as_bool() {
                return Ok(false);
            }
            let role = element.CurrentControlType()?;
            if role != UIA_EditControlTypeId && role != UIA_DocumentControlTypeId {
                return Ok(false);
            }
            if let Ok(value) = element.GetCurrentPatternAs::<IUIAutomationValuePattern>(UIA_ValuePatternId) {
                return Ok(!value.CurrentIsReadOnly()?.as_bool());
            }
            if role == UIA_EditControlTypeId && element.CurrentIsPassword()?.as_bool() {
                return Ok(true);
            }
            let text = element.GetCurrentPatternAs::<IUIAutomationTextPattern>(UIA_TextPatternId)?;
            let mut read_only = text.DocumentRange()?.GetAttributeValue(UIA_IsReadOnlyAttributeId)?;
            let editable = read_only.Anonymous.Anonymous.vt == VT_BOOL
                && VariantToBoolean(&read_only).is_ok_and(|value| !value.as_bool());
            let _ = VariantClear(&mut read_only);
            Ok(editable)
        }
    };
    query().unwrap_or(false) && crate::winput::input_desktop_name().eq_ignore_ascii_case("Default")
}

#[cfg(not(any(target_os = "macos", windows)))]
pub fn editable() -> bool { false }
