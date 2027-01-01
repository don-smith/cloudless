//! The file rules that differ between Unix and Windows.
//!
//! On Unix the Host sets and checks file modes and owners. Windows has neither: everything the
//! Host stores is below the private data directory, whose access list the Core Runtime limits to
//! the current user and every file below inherits. There the mode checks accept what they find,
//! and the digests the Host verifies on each read are what detect a changed file.

use std::fs::{self, Metadata};
use std::io;
use std::path::Path;

/// The owner to compare with another path's owner.
#[cfg(unix)]
pub(crate) fn owner(metadata: &Metadata) -> u32 {
    std::os::unix::fs::MetadataExt::uid(metadata)
}

#[cfg(windows)]
pub(crate) fn owner(_metadata: &Metadata) -> u32 {
    0
}

/// The permission bits, or `expected` where files have none.
#[cfg(unix)]
pub(crate) fn mode_or(metadata: &Metadata, _expected: u32) -> u32 {
    std::os::unix::fs::MetadataExt::mode(metadata) & 0o777
}

#[cfg(windows)]
pub(crate) fn mode_or(_metadata: &Metadata, expected: u32) -> u32 {
    expected
}

#[cfg(unix)]
pub(crate) fn set_mode(path: &Path, mode: u32) -> io::Result<()> {
    use std::os::unix::fs::PermissionsExt as _;
    fs::set_permissions(path, fs::Permissions::from_mode(mode))
}

#[cfg(windows)]
pub(crate) fn set_mode(path: &Path, _mode: u32) -> io::Result<()> {
    // Report a missing path, as setting its mode would.
    fs::symlink_metadata(path).map(|_| ())
}

#[cfg(unix)]
pub(crate) fn is_socket(metadata: &Metadata) -> bool {
    std::os::unix::fs::FileTypeExt::is_socket(&metadata.file_type())
}

#[cfg(windows)]
pub(crate) fn is_socket(_metadata: &Metadata) -> bool {
    false
}

/// Creates a directory and its missing parents, private to the owner.
pub(crate) fn create_private_directories(path: &Path) -> io::Result<()> {
    let mut builder = fs::DirBuilder::new();
    builder.recursive(true);
    #[cfg(unix)]
    std::os::unix::fs::DirBuilderExt::mode(&mut builder, 0o700);
    builder.create(path)
}

/// Options that create a new file, private to the owner.
pub(crate) fn new_private_file() -> fs::OpenOptions {
    let mut options = fs::OpenOptions::new();
    options.write(true).create_new(true);
    #[cfg(unix)]
    std::os::unix::fs::OpenOptionsExt::mode(&mut options, 0o600);
    options
}

/// Flushes a directory entry. Windows opens no directory for that; NTFS journals the rename.
pub(crate) fn sync_directory(path: &Path) -> io::Result<()> {
    #[cfg(unix)]
    fs::File::open(path)?.sync_all()?;
    #[cfg(not(unix))]
    let _ = path;
    Ok(())
}
