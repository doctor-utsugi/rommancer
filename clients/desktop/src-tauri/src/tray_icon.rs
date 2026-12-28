//! The tray icon, in one colour as each system wants it: the panel (Linux) or the menu bar (macOS) colours it, and on
//! Windows, which does not, it is black or white after the taskbar.

use tauri::image::Image;
use tauri::{include_image, AppHandle};

const BLACK: Image<'static> = include_image!("icons/tray/black.png");
const WHITE: Image<'static> = include_image!("icons/tray/white.png");

fn image(on_dark: bool) -> Image<'static> {
    if on_dark { WHITE } else { BLACK }
}

/// The icon to start with
pub fn first() -> Image<'static> {
    #[cfg(windows)]
    return image(!taskbar::light());
    #[cfg(not(windows))]
    image(false)
}

/// Linux: the symbolic SVG, which the panel paints in its own text colour. One that does not shows it as drawn, so
/// that colour follows the desktop's theme
#[cfg(target_os = "linux")]
pub fn set_symbolic(app: &AppHandle, on_dark: bool) {
    use tauri::Manager;
    const SVG: &str = include_str!("../icons/tray/rommancer-symbolic.svg");
    let Some(tray) = app.tray_by_id("tray") else { return };
    let dir = app.path().runtime_dir().unwrap_or_else(|_| std::env::temp_dir()).join("rommancer-tray");
    let file = dir.join(if on_dark { "rommancer-dark-symbolic.svg" } else { "rommancer-light-symbolic.svg" });
    let svg = if on_dark { SVG.replace("#232629", "#ffffff") } else { SVG.into() };
    if std::fs::create_dir_all(&dir).and_then(|_| std::fs::write(&file, svg)).is_err() {
        let _ = tray.set_icon(Some(image(on_dark)));
        return;
    }
    let (dir, file) = (dir.to_string_lossy().into_owned(), file.to_string_lossy().into_owned());
    let _ = tray.with_inner_tray_icon(move |t| {
        // SAFETY: a plain pointer with no Drop, copied because the tray only lends it for reading
        let mut indicator = unsafe { std::ptr::read(t.app_indicator()) };
        indicator.set_icon_theme_path(&dir);
        indicator.set_icon_full(&file, "Rommancer");
    });
}

/// Windows: changes the icon when the taskbar goes from dark to light or back
#[cfg(windows)]
pub fn watch(app: AppHandle) {
    std::thread::spawn(move || {
        let mut light = taskbar::light();
        taskbar::on_change(|| {
            if light != taskbar::light() {
                light = !light;
                if let Some(tray) = app.tray_by_id("tray") {
                    let _ = tray.set_icon(Some(image(!light)));
                }
            }
        });
    });
}

#[cfg(windows)]
mod taskbar {
    use std::ptr::null_mut;
    use windows_sys::core::{w, PCWSTR};
    use windows_sys::Win32::System::Registry::*;

    const KEY: PCWSTR = w!("Software\\Microsoft\\Windows\\CurrentVersion\\Themes\\Personalize");

    /// The taskbar's theme, which is not the apps' one (AppsUseLightTheme). Dark where Windows is too old to say
    pub fn light() -> bool {
        let (mut value, mut size) = (0u32, 4u32);
        let name = w!("SystemUsesLightTheme");
        let read = unsafe { RegGetValueW(HKEY_CURRENT_USER, KEY, name, RRF_RT_REG_DWORD, null_mut(), (&raw mut value).cast(), &mut size) };
        read == 0 && value != 0
    }

    /// Calls F each time the theme's settings change; blocks its thread
    pub fn on_change(mut f: impl FnMut()) {
        let mut key: HKEY = null_mut();
        if unsafe { RegOpenKeyExW(HKEY_CURRENT_USER, KEY, 0, KEY_NOTIFY, &mut key) } != 0 {
            return;
        }
        while unsafe { RegNotifyChangeKeyValue(key, 0, REG_NOTIFY_CHANGE_LAST_SET, null_mut(), 0) } == 0 {
            f();
        }
        unsafe { RegCloseKey(key) };
    }
}
