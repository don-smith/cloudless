//! Exact scope resolved from a trusted Package and Workspace context.

use std::{fmt, str::FromStr};

use p2panda_core::Hash;

use crate::{WorkspaceId, WorkspacePersonId, error::ValueParseError};

/// The opaque identity of an immutable Person scope genesis. It grants no access.
#[derive(
    Clone, Copy, Debug, PartialEq, Eq, PartialOrd, Ord, Hash, serde::Serialize, serde::Deserialize,
)]
pub struct PersonScopeId(pub(crate) [u8; 32]);

impl fmt::Display for PersonScopeId {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        crate::encoding::write_hex(&self.0, f)
    }
}

impl FromStr for PersonScopeId {
    type Err = ValueParseError;

    fn from_str(value: &str) -> Result<Self, Self::Err> {
        lower_hex(value)
            .map(Self)
            .ok_or_else(|| ValueParseError::new("Person scope ID"))
    }
}

pub(super) fn lower_hex<const N: usize>(value: &str) -> Option<[u8; N]> {
    if value.bytes().any(|byte| byte.is_ascii_uppercase()) {
        return None;
    }
    crate::encoding::hex_decode_fixed(value)
}

#[derive(Clone, Copy, Debug)]
pub(crate) struct PersonRecordScope {
    pub(crate) id: PersonScopeId,
    pub(crate) owner: WorkspacePersonId,
    pub(crate) first_key_id: [u8; 32],
}

#[derive(Clone, Debug)]
pub(crate) struct RecordScope {
    pub(crate) package: String,
    pub(crate) workspace: WorkspaceId,
    digest: [u8; 32],
    pub(crate) person: Option<PersonRecordScope>,
}

impl RecordScope {
    pub(crate) fn workspace(package: &str, workspace: WorkspaceId) -> Self {
        Self {
            package: package.to_owned(),
            workspace,
            digest: super::scope_digest(package, workspace),
            person: None,
        }
    }

    pub(super) fn person(package: &str, workspace: WorkspaceId, person: PersonRecordScope) -> Self {
        let mut bytes = b"cloudless.person-record-scope/v1".to_vec();
        bytes.extend_from_slice(&person.id.0);
        Self {
            package: package.to_owned(),
            workspace,
            digest: *Hash::digest(bytes).as_bytes(),
            person: Some(person),
        }
    }

    pub(crate) const fn digest(&self) -> [u8; 32] {
        self.digest
    }

    pub(crate) fn person_id_bytes(&self) -> Option<&[u8]> {
        self.person.as_ref().map(|person| person.id.0.as_slice())
    }

    pub(super) fn signed_digest(&self) -> Option<[u8; 32]> {
        self.person.map(|_| self.digest)
    }
}
