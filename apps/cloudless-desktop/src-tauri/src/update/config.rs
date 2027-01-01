use std::path::Path;

pub(super) const ENDPOINT: &str =
    "https://github.com/don-smith/cloudless/releases/latest/download/latest.json";
pub(super) const FEED_LIMIT: usize = 64 * 1024;
pub(super) const ARCHIVE_LIMIT: usize = 512 * 1024 * 1024;

pub(super) const MAC_TARGETS: [&str; 2] = ["darwin-aarch64", "darwin-aarch64-app"];
pub(super) const LINUX_TARGETS: [&str; 2] = ["linux-x86_64", "linux-x86_64-appimage"];
pub(super) const WINDOWS_TARGETS: [&str; 2] = ["windows-x86_64", "windows-x86_64-nsis"];
pub(super) const TARGETS: [&str; 2] = if cfg!(all(target_os = "linux", target_arch = "x86_64")) {
    LINUX_TARGETS
} else if cfg!(windows) {
    WINDOWS_TARGETS
} else {
    MAC_TARGETS
};

pub(super) fn build_enabled(debug: bool, opted_in: bool, production: bool, target: &str) -> bool {
    !debug
        && opted_in
        && production
        && matches!(target, "aarch64-apple-darwin" | "x86_64-unknown-linux-gnu")
}

pub(super) fn enabled() -> bool {
    build_enabled(
        cfg!(debug_assertions),
        cfg!(feature = "production-release"),
        env!("CLOUDLESS_PRODUCTION_RELEASE") == "true",
        if cfg!(all(target_os = "macos", target_arch = "aarch64")) {
            "aarch64-apple-darwin"
        } else if cfg!(all(
            target_os = "linux",
            target_arch = "x86_64",
            target_env = "gnu"
        )) {
            "x86_64-unknown-linux-gnu"
        } else {
            "unsupported"
        },
    ) && std::env::current_exe().is_ok_and(|path| {
        #[cfg(target_os = "linux")]
        {
            linux_image().is_some_and(|image| linux_installed(&path, image))
        }
        #[cfg(not(target_os = "linux"))]
        {
            installed_writable(&path)
        }
    })
}

#[cfg(target_os = "linux")]
pub(super) fn linux_image() -> Option<&'static Path> {
    use std::{path::PathBuf, sync::OnceLock};
    static PATH: OnceLock<Option<PathBuf>> = OnceLock::new();
    PATH.get_or_init(|| std::env::var_os("APPIMAGE").map(PathBuf::from))
        .as_deref()
}

#[cfg(target_os = "linux")]
fn linux_installed(executable: &Path, image: &Path) -> bool {
    use std::{io::Read, os::unix::fs::PermissionsExt, path::PathBuf};
    let Some(mount) = std::env::var_os("APPDIR").map(PathBuf::from) else {
        return false;
    };
    // Never treat an extracted binary, development build or symlink as an installed image.
    if !mount
        .file_name()
        .is_some_and(|n| n.as_encoded_bytes().starts_with(b".mount_"))
        || executable != mount.join("usr/bin/cloudless-desktop")
        || image.canonicalize().ok().as_deref() != Some(image)
        || !image.metadata().is_ok_and(|m| {
            m.is_file() && m.permissions().mode() & 0o111 != 0 && !m.permissions().readonly()
        })
    {
        return false;
    }
    let mut header = [0; 11];
    std::fs::File::open(image)
        .and_then(|mut f| f.read_exact(&mut header))
        .is_ok()
        && &header[..4] == b"\x7fELF"
        && &header[8..] == b"AI\x02"
        && std::fs::File::open("/proc/self/exe")
            .is_ok_and(|exe| super::linux_mount::backs_executable(image, &mount, &exe))
        && image.parent().is_some_and(parent_writable)
}

fn parent_writable(parent: &Path) -> bool {
    let probe = parent.join(format!(".cloudless-update-write-{}", std::process::id()));
    let Ok(file) = std::fs::OpenOptions::new()
        .write(true)
        .create_new(true)
        .open(&probe)
    else {
        return false;
    };
    drop(file);
    std::fs::remove_file(probe).is_ok()
}

#[cfg(any(not(target_os = "linux"), test))]
fn installed_writable(executable: &Path) -> bool {
    let Ok(executable) = executable.canonicalize() else {
        return false;
    };
    let Some(macos) = executable.parent() else {
        return false;
    };
    let Some(contents) = macos.parent() else {
        return false;
    };
    let Some(bundle) = contents.parent() else {
        return false;
    };
    if macos.file_name().is_none_or(|name| name != "MacOS")
        || contents.file_name().is_none_or(|name| name != "Contents")
        || bundle
            .extension()
            .is_none_or(|extension| extension != "app")
        || executable.components().any(|part| {
            matches!(
                part.as_os_str().to_str(),
                Some("Volumes" | "AppTranslocation" | "target")
            )
        })
    {
        return false;
    }
    // Replacement requires a writable parent, not merely a writable executable.
    // A create-new probe honors ACLs/read-only mounts without changing bundle bytes.
    let Some(parent) = bundle.parent() else {
        return false;
    };
    parent_writable(parent)
        && [bundle, contents, macos].iter().all(|path| {
            path.metadata()
                .is_ok_and(|metadata| !metadata.permissions().readonly())
        })
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn update_configuration_defaults_disabled_independent_of_runtime_environment() {
        for (debug, opt, production, target) in [
            (true, true, true, "aarch64-apple-darwin"),
            (true, false, false, "aarch64-apple-darwin"),
            (false, false, false, "aarch64-apple-darwin"),
            (false, true, false, "aarch64-apple-darwin"),
            (false, true, true, "x86_64-apple-darwin"),
        ] {
            assert!(!build_enabled(debug, opt, production, target));
        }
        assert!(build_enabled(false, true, true, "aarch64-apple-darwin"));
        assert!(
            !enabled(),
            "debug tests cannot opt into the production service"
        );
        let directory = tempfile::tempdir().unwrap();
        let exe = directory
            .path()
            .join("Cloudless.app/Contents/MacOS/Cloudless");
        std::fs::create_dir_all(exe.parent().unwrap()).unwrap();
        std::fs::write(&exe, b"test").unwrap();
        assert!(installed_writable(&exe));
        assert!(!installed_writable(directory.path()));
        let target = directory
            .path()
            .join("target/Cloudless.app/Contents/MacOS/Cloudless");
        std::fs::create_dir_all(target.parent().unwrap()).unwrap();
        std::fs::write(&target, b"test").unwrap();
        assert!(!installed_writable(&target));
    }
}
