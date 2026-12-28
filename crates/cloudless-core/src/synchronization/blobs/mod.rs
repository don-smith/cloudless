//! Scoped sealed files. The runtime supplies existing authority; this module
//! hides envelope authentication, filesystem publication and retained ownership.
use super::ContentKey;
mod format;
pub(crate) mod protocol;
mod store;
pub(crate) use store::BlobStore;
#[cfg(any(test, feature = "test-hooks"))]
pub(crate) use store::Boundary;
#[cfg(test)]
mod format_tests;

use crate::{PersonScopeId, WorkspaceId};

/// Untrusted selection; local/peer authority resolves it to one exact scope.
#[derive(Clone)]
pub(crate) struct BlobScope {
    pub(crate) workspace: WorkspaceId,
    pub(crate) package: String,
    pub(crate) person: Option<PersonScopeId>,
}

impl BlobScope {
    pub(crate) fn new(
        workspace: WorkspaceId,
        package: &str,
        person: Option<PersonScopeId>,
    ) -> Self {
        Self {
            workspace,
            package: package.to_owned(),
            person,
        }
    }
}

/// Runs only the final metadata mutation while current authority is held.
pub(crate) type BlobAdmission<'a> =
    dyn FnMut(&mut dyn FnMut() -> Result<(), BlobError>) -> Result<(), BlobError> + 'a;

#[cfg(test)]
pub(crate) fn admit_workspace(
    change: &mut dyn FnMut() -> Result<(), BlobError>,
) -> Result<(), BlobError> {
    change()
}

/// The BLAKE3 identity of a complete sealed envelope, including its header.
#[derive(Clone, Copy, Debug, PartialEq, Eq, PartialOrd, Ord, Hash)]
pub struct BlobId(pub(crate) [u8; 32]);
impl std::fmt::Display for BlobId {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        for byte in self.0 {
            write!(f, "{byte:02x}")?;
        }
        Ok(())
    }
}
impl std::str::FromStr for BlobId {
    type Err = BlobError;
    fn from_str(value: &str) -> Result<Self, Self::Err> {
        if value.len() != 64
            || !value
                .bytes()
                .all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(&b))
        {
            return Err(BlobError::InvalidInput);
        }
        let mut bytes = [0; 32];
        for (i, byte) in bytes.iter_mut().enumerate() {
            *byte = u8::from_str_radix(&value[i * 2..i * 2 + 2], 16)
                .map_err(|_| BlobError::InvalidInput)?;
        }
        Ok(Self(bytes))
    }
}
/// Caller-known plaintext expectations paired with an opaque sealed identity.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct BlobDescriptor {
    pub id: BlobId,
    pub sha256: [u8; 32],
    pub size: u64,
}
/// Closed capability 1.0 availability vocabulary.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum BlobState {
    Absent,
    WaitingForKey,
    Queued,
    Fetching,
    Present,
    Unavailable,
    Failed,
}
/// Bounded status detail; peer unavailability is not a storage failure.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum BlobReason {
    None,
    KeyMissing,
    NoPeer,
    Storage,
    Integrity,
    Capacity,
    Cancelled,
}
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct BlobStatus {
    pub blob: BlobDescriptor,
    pub state: BlobState,
    pub reason: BlobReason,
}
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum BlobError {
    InvalidInput,
    NotAuthorized,
    WaitingForKey,
    NotPresent,
    Integrity,
    Storage,
    Capacity,
    Closed,
}
impl std::fmt::Display for BlobError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str(match self {
            Self::InvalidInput => "invalid blob input",
            Self::NotAuthorized => "blob scope not authorized",
            Self::WaitingForKey => "blob content key unavailable",
            Self::NotPresent => "blob not present",
            Self::Integrity => "blob integrity failure",
            Self::Storage => "blob storage failure",
            Self::Capacity => "blob temporary capacity exhausted",
            Self::Closed => "blob admission closed",
        })
    }
}
impl std::error::Error for BlobError {}
impl From<std::io::Error> for BlobError {
    fn from(error: std::io::Error) -> Self {
        crate::diag::record("blobs::io", &error);
        Self::Storage
    }
}
impl From<rusqlite::Error> for BlobError {
    fn from(error: rusqlite::Error) -> Self {
        crate::diag::record("blobs::database", &error);
        Self::Storage
    }
}

pub(crate) const MAX_PLAIN: u64 = 16 * 1024 * 1024;
pub(crate) const MAX_READ: usize = 512 * 1024;
fn validate_owner(owner: &str) -> Result<(), BlobError> {
    if owner.is_empty() || owner.len() > 128 || owner.contains('\0') {
        Err(BlobError::InvalidInput)
    } else {
        Ok(())
    }
}
fn validate_descriptors(blobs: &[BlobDescriptor], max: usize) -> Result<(), BlobError> {
    if blobs.len() > max || blobs.iter().any(|b| b.size > MAX_PLAIN) {
        return Err(BlobError::InvalidInput);
    }
    let mut ids = std::collections::BTreeMap::new();
    for blob in blobs {
        if let Some(previous) = ids.insert(blob.id, *blob)
            && previous != *blob
        {
            return Err(BlobError::InvalidInput);
        }
    }
    Ok(())
}
