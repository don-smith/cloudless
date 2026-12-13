//! Validate the mounted release runtime's two open handles. A pathname, FUSE
//! source label, or byte-identical second image is not an installation identity.
use std::{fs, io, os::fd::AsRawFd, os::unix::fs::MetadataExt, path::Path};

fn same_file(a: &fs::Metadata, b: &fs::Metadata) -> bool {
    (a.dev(), a.ino()) == (b.dev(), b.ino())
}

fn mount_id(file: &fs::File) -> Option<u64> {
    let info = fs::read_to_string(format!("/proc/self/fdinfo/{}", file.as_raw_fd())).ok()?;
    info.lines()
        .find_map(|line| line.strip_prefix("mnt_id:")?.trim().parse().ok())
}

fn handles(bytes: &[u8]) -> Option<(u32, u32, u32)> {
    let mut fields = std::str::from_utf8(bytes).ok()?.split(':');
    let mut next = || fields.next()?.parse::<u32>().ok();
    let (pid, image, root) = (next()?, next()?, next()?);
    (pid > 0 && image >= 3 && root >= 3 && image != root && fields.next().is_none())
        .then_some((pid, image, root))
}

fn check(image: &Path, mount: &Path, executable: &fs::File) -> io::Result<bool> {
    let root = fs::File::open(mount)?;
    // FUSE_SUPER_MAGIC in linux/magic.h; the word size depends on the target.
    if rustix::fs::fstatfs(&root)?.f_type != 0x6573_5546 {
        return Ok(false);
    }
    let Some(mnt) = mount_id(executable) else {
        return Ok(false);
    };
    if mount_id(&root) != Some(mnt) {
        return Ok(false);
    }
    // fgetxattr asks this superblock's server, not a user-controlled sidecar.
    // The reply is a locator only. Verify both descriptors in the *same* live
    // process, pinning the proc directory against PID reuse during the checks.
    let mut buf = [0u8; 64];
    let len = rustix::fs::fgetxattr(&root, c"user.cloudless.appimage.v1", &mut buf)?;
    let Some((pid, backing, mounted_root)) = handles(&buf[..len]) else {
        return Ok(false);
    };
    let server = fs::File::open(format!("/proc/{pid}"))?;
    let dir = format!("/proc/self/fd/{}", server.as_raw_fd());
    let candidate = image.metadata()?;
    let peer_root = fs::File::open(format!("{dir}/fd/{mounted_root}"))?;
    Ok(same_file(&candidate, &fs::metadata(format!("{dir}/exe"))?)
        && same_file(&candidate, &fs::metadata(format!("{dir}/fd/{backing}"))?)
        && same_file(&root.metadata()?, &peer_root.metadata()?)
        && mount_id(&peer_root) == Some(mnt))
}

pub(super) fn backs_executable(image: &Path, mount: &Path, executable: &fs::File) -> bool {
    check(image, mount, executable).unwrap_or(false)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn ordinary_directory_is_not_a_mounted_install() {
        let executable = fs::File::open("/proc/self/exe").unwrap();
        let dir = tempfile::tempdir().unwrap();
        assert!(!backs_executable(
            Path::new("/proc/self/exe"),
            dir.path(),
            &executable
        ));
    }

    #[test]
    fn witness_fields_are_bounded_numeric_handles_not_paths() {
        assert_eq!(handles(b"42:3:6"), Some((42, 3, 6)));
        for invalid in [
            b"".as_slice(),
            b"42:3:3",
            b"0:3:6",
            b"42:2:6",
            b"42:3:/tmp/x",
            b"42:3:6:7",
            b"4294967296:3:6",
        ] {
            assert!(handles(invalid).is_none());
        }
    }
}
