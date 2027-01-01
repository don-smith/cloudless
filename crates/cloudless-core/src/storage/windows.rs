//! The private data directory on Windows.
//!
//! Windows has no file modes. The directory gets a protected access list instead: it inherits
//! nothing and grants only the current user and the system account, and everything created
//! below it inherits that. The marker is written only after the list is in place, so a marked
//! directory is a restricted one.

use std::fs::{self, OpenOptions};
use std::io::Write as _;
use std::os::windows::process::CommandExt as _;
use std::path::{Path, PathBuf};
use std::process::{Command, Output, Stdio};

use super::{
    DATABASE_FILE_NAME, PRIVATE_DIRECTORY_MARKER, PRIVATE_DIRECTORY_MARKER_CONTENT,
    directory_acceptable,
};
use crate::diag::fault;
use crate::error::StorageError;

/// Opens a link itself instead of what it points at, as `O_NOFOLLOW` refuses to follow one.
pub(crate) const FILE_FLAG_OPEN_REPARSE_POINT: u32 = 0x0020_0000;
/// Keeps a console tool from flashing a window over the desktop application.
const CREATE_NO_WINDOW: u32 = 0x0800_0000;
/// The well-known identifier of the local system account.
const SYSTEM_SID: &str = "S-1-5-18";

/// Accepts a private data directory, or refuses the path.
pub(crate) fn prepare_private_directory(path: &Path) -> Result<(), StorageError> {
    let unmarked = match fs::symlink_metadata(path) {
        Ok(metadata) => {
            let is_symlink = metadata.file_type().is_symlink();
            let is_dir = metadata.is_dir();
            let (has_marker, is_empty, has_core_database) = if is_dir && !is_symlink {
                let is_empty = fs::read_dir(path)
                    .map_err(fault!(StorageError::Io))?
                    .next()
                    .is_none();
                (
                    path.join(PRIVATE_DIRECTORY_MARKER).exists(),
                    is_empty,
                    path.join(DATABASE_FILE_NAME).exists(),
                )
            } else {
                (false, false, false)
            };
            // There is no owner to compare: replacing the access list below fails for a
            // directory this user does not control.
            directory_acceptable(
                is_symlink,
                is_dir,
                0,
                0,
                has_marker,
                is_empty,
                has_core_database,
            )?
        }
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => {
            fs::create_dir_all(path).map_err(fault!(StorageError::Io))?;
            true
        }
        Err(_) => return Err(StorageError::Io),
    };
    if unmarked {
        restrict_to_current_user(path)?;
        write_marker(path)?;
    }
    Ok(())
}

fn restrict_to_current_user(path: &Path) -> Result<(), StorageError> {
    let user = current_user_sid()?;
    // A directory can carry entries of its own, which ending inheritance keeps. Resetting first
    // leaves only inherited ones, which the next command drops.
    let mut reset = system_tool("icacls.exe")?;
    reset.arg(path).args(["/reset", "/q"]);
    run(reset)?;
    let mut command = system_tool("icacls.exe")?;
    command
        .arg(path)
        .args(["/inheritance:r", "/grant:r"])
        .arg(format!("*{user}:(OI)(CI)F"))
        .arg(format!("*{SYSTEM_SID}:(OI)(CI)F"))
        .arg("/q");
    run(command).map(|_| ())
}

fn current_user_sid() -> Result<String, StorageError> {
    let mut command = system_tool("whoami.exe")?;
    command.args(["/user", "/fo", "csv", "/nh"]);
    let output = run(command)?;
    parse_sid(&String::from_utf8_lossy(&output.stdout)).ok_or(StorageError::Permission)
}

/// The identifier in `"<account>","<SID>"`, the one line `whoami /user` prints.
fn parse_sid(line: &str) -> Option<String> {
    let sid = line.trim().strip_suffix('"')?.rsplit('"').next()?;
    let digits = sid.strip_prefix("S-1-")?;
    (!digits.is_empty()
        && digits
            .split('-')
            .all(|part| !part.is_empty() && part.bytes().all(|byte| byte.is_ascii_digit())))
    .then(|| sid.to_owned())
}

/// A tool from the system directory by its full path, never one found through `PATH`.
fn system_tool(name: &str) -> Result<Command, StorageError> {
    let root = std::env::var_os("SystemRoot")
        .map(PathBuf::from)
        .filter(|root| root.is_absolute())
        .ok_or(StorageError::Permission)?;
    Ok(Command::new(root.join("System32").join(name)))
}

fn run(mut command: Command) -> Result<Output, StorageError> {
    let output = command
        .stdin(Stdio::null())
        .creation_flags(CREATE_NO_WINDOW)
        .output()
        .map_err(fault!(StorageError::Permission))?;
    if output.status.success() {
        Ok(output)
    } else {
        Err(StorageError::Permission)
    }
}

fn write_marker(path: &Path) -> Result<(), StorageError> {
    match OpenOptions::new()
        .write(true)
        .create_new(true)
        .open(path.join(PRIVATE_DIRECTORY_MARKER))
    {
        Ok(mut marker) => marker
            .write_all(PRIVATE_DIRECTORY_MARKER_CONTENT)
            .map_err(fault!(StorageError::Io)),
        // Another runtime opening the same directory wrote it first.
        Err(error) if error.kind() == std::io::ErrorKind::AlreadyExists => Ok(()),
        Err(_) => Err(StorageError::Io),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::test_directory::TestDirectory;

    #[test]
    fn reads_the_identifier_and_refuses_anything_else() {
        assert_eq!(
            parse_sid("\"desk, top\\don\",\"S-1-5-21-1-2-3-1001\"\r\n").as_deref(),
            Some("S-1-5-21-1-2-3-1001")
        );
        for line in [
            "",
            "\"a\",\"b\"",
            "\"a\",\"S-1-\"",
            "\"a\",\"S-1-5-x\"",
            "S-1-5-18",
        ] {
            assert_eq!(parse_sid(line), None, "{line}");
        }
    }

    // Verifies: TEAM.SYS.ID-R07
    #[test]
    fn a_new_directory_grants_only_the_current_user_and_the_system() {
        let directory = TestDirectory::new("windows-private");
        prepare_private_directory(&directory).unwrap();
        // Opening it again accepts the marked directory.
        prepare_private_directory(&directory).unwrap();
        fs::write(directory.join("child"), b"private").unwrap();

        for path in [directory.to_path_buf(), directory.join("child")] {
            let mut command = system_tool("icacls.exe").unwrap();
            command.arg(&path);
            let listing = String::from_utf8_lossy(&run(command).unwrap().stdout).into_owned();
            assert_eq!(listing.matches(":(").count(), 2, "{listing}");
        }
        fs::remove_dir_all(&directory).unwrap();
    }

    // Verifies: TEAM.SYS.ID-R07
    #[test]
    fn a_directory_with_unrelated_contents_is_refused() {
        let directory = TestDirectory::new("windows-unrelated");
        fs::create_dir(&directory).unwrap();
        fs::write(directory.join("notes.txt"), b"mine").unwrap();
        assert_eq!(
            prepare_private_directory(&directory),
            Err(StorageError::InvalidDataDirectory)
        );
        fs::remove_dir_all(&directory).unwrap();
    }
}
