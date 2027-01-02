use std::fs;
use std::path::{Component, Path, PathBuf};

use base64::{Engine as _, engine::general_purpose::URL_SAFE_NO_PAD};

use crate::diag::fault;
use crate::host_store::HostStore;
use crate::manifest::sha256;
use crate::{InstallationPublicIdentity, PackageErrorCode, PackageIdentity, WorkspaceId, platform};

#[derive(Debug)]
pub(crate) struct DataDirectoryFailure {
    pub(crate) code: PackageErrorCode,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) struct DataDirectoryGrant {
    pub(crate) path: PathBuf,
    pub(crate) continuity_id: String,
}

/// Windows refuses an ordinary path of 260 characters or more, and SQLite, which Packages keep in
/// these directories, does not get around that. Both identifiers are random or digests, so a
/// prefix still tells them apart and leaves a Package room for its own file names.
const SHORTEN: bool = cfg!(windows);
const SHORT_INSTALLATION: usize = 16;
const SHORT_PACKAGE: usize = 32;

fn segment(value: &str, short: usize) -> &str {
    if SHORTEN {
        value.get(..short).unwrap_or(value)
    } else {
        value
    }
}

/// The directory that holds the data of every Package in one Workspace.
fn workspace_path(installation: &InstallationPublicIdentity, workspace: &WorkspaceId) -> String {
    format!(
        "packages/data/v1/{}/{}",
        segment(installation.as_str(), SHORT_INSTALLATION),
        workspace.as_str()
    )
}

pub(crate) fn allocate(
    store: &HostStore,
    private_data_directory: &Path,
    installation: &InstallationPublicIdentity,
    workspace: &WorkspaceId,
    package: &PackageIdentity,
) -> Result<DataDirectoryGrant, DataDirectoryFailure> {
    let mapping = store
        .data_directory_mapping(installation.as_str(), workspace.as_str(), package.as_str())
        .map_err(|_| unavailable())?;
    let (relative_path, continuity_id) = mapping.unwrap_or_else(|| {
        let digest = sha256(package.as_str().as_bytes());
        let relative_path = format!(
            "{}/{}",
            workspace_path(installation, workspace),
            segment(&digest, SHORT_PACKAGE)
        );
        let continuity_digest = sha256(
            format!(
                "{}\0{}\0{}",
                installation.as_str(),
                workspace.as_str(),
                package.as_str()
            )
            .as_bytes(),
        );
        let continuity_id = URL_SAFE_NO_PAD.encode(continuity_digest.as_bytes());
        (relative_path, continuity_id)
    });
    let relative = validate_relative_mapping(&relative_path)?;
    let path = private_data_directory.join(relative);
    create_private_tree(private_data_directory, &path)?;
    protocol_path(&path)?;
    store
        .record_data_directory(
            installation.as_str(),
            workspace.as_str(),
            package.as_str(),
            &relative_path,
            &continuity_id,
        )
        .map_err(|_| unavailable())?;
    Ok(DataDirectoryGrant {
        path,
        continuity_id,
    })
}

pub(crate) fn protocol_path(path: &Path) -> Result<&str, DataDirectoryFailure> {
    path.to_str().ok_or_else(unrepresentable)
}

fn validate_relative_mapping(value: &str) -> Result<PathBuf, DataDirectoryFailure> {
    let path = PathBuf::from(value);
    if path.is_absolute()
        || path
            .components()
            .any(|component| !matches!(component, Component::Normal(_)))
    {
        return Err(permission());
    }
    Ok(path)
}

fn create_private_tree(root: &Path, leaf: &Path) -> Result<(), DataDirectoryFailure> {
    let expected_owner = platform::owner(&fs::metadata(root).map_err(fault!(unavailable()))?);
    let mut current = root.to_owned();
    let relative = leaf.strip_prefix(root).map_err(fault!(permission()))?;
    for component in relative.components() {
        let Component::Normal(component) = component else {
            return Err(permission());
        };
        current.push(component);
        if current.exists() {
            let metadata = fs::symlink_metadata(&current).map_err(fault!(unavailable()))?;
            if metadata.file_type().is_symlink()
                || !metadata.is_dir()
                || platform::owner(&metadata) != expected_owner
            {
                return Err(permission());
            }
            if platform::mode_or(&metadata, 0o700) & 0o077 != 0 {
                return Err(permission());
            }
        } else {
            fs::create_dir(&current).map_err(fault!(unavailable()))?;
            platform::set_mode(&current, 0o700).map_err(fault!(unavailable()))?;
        }
    }
    Ok(())
}

const fn unavailable() -> DataDirectoryFailure {
    DataDirectoryFailure {
        code: PackageErrorCode::DataDirectoryUnavailable,
    }
}

const fn permission() -> DataDirectoryFailure {
    DataDirectoryFailure {
        code: PackageErrorCode::DataDirectoryPermission,
    }
}

const fn unrepresentable() -> DataDirectoryFailure {
    DataDirectoryFailure {
        code: PackageErrorCode::DataDirectoryUnrepresentable,
    }
}

/// Removes a deleted Workspace's Package Data Directories and then its Host rows (ADR 0050).
///
/// Paths come from the stored mappings, not recomputed, and are validated like an allocation.
/// Removal never follows a symbolic link, so a folder a Package linked to (such as a mapped
/// Documents folder) is left as it is. A recorded process lease refuses: a process may be live.
pub(crate) fn remove_workspace_data(
    store: &HostStore,
    private_data_directory: &Path,
    installation: &InstallationPublicIdentity,
    workspace: &WorkspaceId,
) -> Result<(), DataDirectoryFailure> {
    if store
        .workspace_has_process_leases(workspace.as_str())
        .map_err(|failure| DataDirectoryFailure { code: failure.code })?
    {
        return Err(unavailable());
    }
    let mappings = store
        .workspace_data_directories(installation.as_str(), workspace.as_str())
        .map_err(|failure| DataDirectoryFailure { code: failure.code })?;
    for relative_path in mappings {
        let relative = validate_relative_mapping(&relative_path)?;
        remove_tree(private_data_directory, &relative)?;
    }
    let default_root = validate_relative_mapping(&workspace_path(installation, workspace))?;
    remove_tree(private_data_directory, &default_root)?;
    store
        .forget_workspace(installation.as_str(), workspace.as_str())
        .map_err(|failure| DataDirectoryFailure { code: failure.code })
}

/// Removes `root/relative` without following a link at it, inside it, or at any directory
/// between `root` and it. Only Package data paths qualify. A missing path is already removed.
fn remove_tree(root: &Path, relative: &Path) -> Result<(), DataDirectoryFailure> {
    if !relative.starts_with("packages/data") {
        return Err(permission());
    }
    let mut ancestor = root.to_owned();
    let parents: Vec<_> = relative.components().collect();
    for component in &parents[..parents.len().saturating_sub(1)] {
        ancestor.push(component);
        match fs::symlink_metadata(&ancestor) {
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => return Ok(()),
            Err(_) => return Err(unavailable()),
            Ok(metadata) if !metadata.is_dir() => return Err(permission()),
            Ok(_) => {}
        }
    }
    let path = root.join(relative);
    match fs::symlink_metadata(&path) {
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => Ok(()),
        Err(_) => Err(unavailable()),
        Ok(metadata) if metadata.is_dir() => {
            fs::remove_dir_all(&path).map_err(fault!(unavailable()))
        }
        Ok(_) => fs::remove_file(&path).map_err(fault!(unavailable())),
    }
}

#[cfg(all(test, windows))]
mod tests {
    use super::*;

    // Verifies: TEAM.SYS.PKG-R05
    #[test]
    fn a_package_database_fits_the_windows_path_limit() {
        const MAX_PATH: usize = 260;
        let profile = format!(
            r"C:\Users\{}\AppData\Local\team.cloudless.desktop\data\",
            "u".repeat(20)
        );
        let workspace = workspace_path(
            &InstallationPublicIdentity::new("a".repeat(64)).unwrap(),
            &WorkspaceId::new("b".repeat(32)).unwrap(),
        );
        let digest = sha256(b"team.cloudless.conversations");
        let journal = format!(
            "{profile}{workspace}/{}/{}.sqlite3-journal",
            segment(&digest, SHORT_PACKAGE),
            "n".repeat(40)
        );
        assert!(journal.len() < MAX_PATH, "{}", journal.len());
    }
}
