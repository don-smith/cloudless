//! Current Workspace Principals and historical authors, independently of membership authority.

use std::collections::{BTreeMap, BTreeSet};

use cloudless_package_protocol::JsonValue;

use super::{
    decimal_field, field, grant_for, invalid_request, invalid_response, is_lower_hex, string_field,
};
use crate::capability::CapabilitySubscription;
use crate::{BackendError, CapabilityClient, Initialization, object};

pub const IDENTITY: &str = "cloudless.principals";
const MAX_CURRENT_KEYS: usize = 1024;

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum PrincipalKind {
    Person,
    Agent,
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Principal {
    pub principal_id: String,
    pub kind: PrincipalKind,
    pub steward_principal_id: Option<String>,
    pub keys: Vec<String>,
    pub name: Option<String>,
    pub fingerprint: String,
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct PrincipalSnapshot {
    pub workspace_id: String,
    /// Durable profile invalidation cursor; not a membership epoch or record cursor.
    pub cursor: u64,
    pub principals: Vec<Principal>,
}

fn decode_principal(value: &JsonValue, major: u16) -> Result<Principal, BackendError> {
    let principal_id = string_field(value, "principalId")?;
    let fingerprint = string_field(value, "fingerprint")?;
    if !is_lower_hex(&principal_id, 64) || fingerprint.is_empty() || fingerprint.len() > 64 {
        return Err(invalid_response());
    }
    let kind = match string_field(value, "kind")?.as_str() {
        "person" => PrincipalKind::Person,
        "agent" => PrincipalKind::Agent,
        _ => return Err(invalid_response()),
    };
    let steward_principal_id = match field(value, "stewardPrincipalId")? {
        JsonValue::Null if kind == PrincipalKind::Person => None,
        JsonValue::String(id) if kind == PrincipalKind::Agent && is_lower_hex(id, 64) => {
            Some(id.clone())
        }
        _ => return Err(invalid_response()),
    };
    let keys = field(value, "keys")?
        .as_array()
        .ok_or_else(invalid_response)?;
    if keys.is_empty()
        || keys.len() > MAX_CURRENT_KEYS
        || ((major == 1 || kind == PrincipalKind::Agent) && keys.len() != 1)
    {
        return Err(invalid_response());
    }
    let keys = keys
        .iter()
        .map(|key| {
            let key = key.as_str().ok_or_else(invalid_response)?;
            if !is_lower_hex(key, 64) {
                return Err(invalid_response());
            }
            Ok(key.to_owned())
        })
        .collect::<Result<Vec<_>, _>>()?;
    if major == 2 && keys.iter().collect::<BTreeSet<_>>().len() != keys.len() {
        return Err(invalid_response());
    }
    let name = match field(value, "name")? {
        JsonValue::Null => None,
        JsonValue::String(name) if !name.trim().is_empty() && name.len() <= 256 => {
            Some(name.clone())
        }
        _ => return Err(invalid_response()),
    };
    Ok(Principal {
        principal_id,
        kind,
        steward_principal_id,
        keys,
        name,
        fingerprint,
    })
}

fn decode_snapshot(value: &JsonValue, major: u16) -> Result<PrincipalSnapshot, BackendError> {
    let workspace_id = string_field(value, "workspaceId")?;
    if !is_lower_hex(&workspace_id, 32) {
        return Err(invalid_response());
    }
    let rows = field(value, "principals")?
        .as_array()
        .ok_or_else(invalid_response)?;
    if rows.len() > MAX_CURRENT_KEYS {
        return Err(invalid_response());
    }
    let principals = rows
        .iter()
        .map(|row| decode_principal(row, major))
        .collect::<Result<Vec<_>, _>>()?;
    if major == 2 {
        let mut keys = BTreeSet::new();
        let mut ids = BTreeSet::new();
        for row in &principals {
            if !ids.insert(&row.principal_id)
                || row.keys.iter().any(|key| !keys.insert(key))
                || keys.len() > MAX_CURRENT_KEYS
            {
                return Err(invalid_response());
            }
        }
    }
    Ok(PrincipalSnapshot {
        workspace_id,
        cursor: decimal_field(value, "cursor")?,
        principals,
    })
}

/// A historical result, never a current permission or roster row.
#[derive(Clone, Debug, PartialEq, Eq)]
pub enum AuthorResolution {
    Resolved {
        principal_id: String,
        kind: PrincipalKind,
    },
    Unknown,
    Ambiguous,
}

fn decode_author(value: &JsonValue, identity: &str) -> Result<AuthorResolution, BackendError> {
    if value.as_object().is_none_or(|v| v.len() != 4)
        || string_field(value, "identity")? != identity
    {
        return Err(invalid_response());
    }
    match string_field(value, "status")?.as_str() {
        "resolved" => {
            let principal_id = string_field(value, "principalId")?;
            if !is_lower_hex(&principal_id, 64) {
                return Err(invalid_response());
            }
            let kind = match string_field(value, "kind")?.as_str() {
                "person" => PrincipalKind::Person,
                "agent" => PrincipalKind::Agent,
                _ => return Err(invalid_response()),
            };
            Ok(AuthorResolution::Resolved { principal_id, kind })
        }
        status @ ("unknown" | "ambiguous")
            if field(value, "principalId")?.is_null() && field(value, "kind")?.is_null() =>
        {
            Ok(if status == "unknown" {
                AuthorResolution::Unknown
            } else {
                AuthorResolution::Ambiguous
            })
        }
        _ => Err(invalid_response()),
    }
}

#[derive(Clone)]
pub struct Principals {
    client: CapabilityClient,
    grant: String,
    major: u16,
    minor: u16,
}

impl Principals {
    /// # Errors
    /// Returns `package.capability_not_granted` if the manifest does not require names.
    pub fn from_initialization(
        initialization: &Initialization,
        client: CapabilityClient,
    ) -> Result<Self, BackendError> {
        let grant = grant_for(initialization, IDENTITY)?;
        let version = initialization.capability(IDENTITY).expect("grant");
        if !matches!(version.major, 1 | 2) {
            return Err(unsupported_version());
        }
        Ok(Self {
            grant,
            major: version.major,
            minor: version.minor,
            client,
        })
    }

    /// # Errors
    /// Returns a Host error or an invalid-response error for a malformed snapshot.
    pub async fn current(&self) -> Result<PrincipalSnapshot, BackendError> {
        decode_snapshot(
            &self
                .client
                .call(&self.grant, "current", super::empty())
                .await?,
            self.major,
        )
    }

    /// Resolves a current Principal by signing key.
    pub async fn lookup(&self, identity: &str) -> Result<Option<Principal>, BackendError> {
        self.lookup_field("identity", identity).await
    }

    /// Resolves a current Principal by its Workspace-local ID.
    pub async fn lookup_id(&self, principal_id: &str) -> Result<Option<Principal>, BackendError> {
        self.lookup_field("principalId", principal_id).await
    }

    async fn lookup_field(
        &self,
        field_name: &'static str,
        value: &str,
    ) -> Result<Option<Principal>, BackendError> {
        if !is_lower_hex(value, 64) {
            return Err(invalid_request());
        }
        let result = self
            .client
            .call(
                &self.grant,
                "lookup",
                object([(field_name, JsonValue::String(value.into()))]),
            )
            .await?;
        match field(&result, "principal")? {
            JsonValue::Null => Ok(None),
            value => decode_principal(value, self.major).map(Some),
        }
    }

    /// Resolves up to 256 signing keys in input order, including former Members.
    /// This query never grants current signing or membership authority.
    pub async fn resolve_author(
        &self,
        identities: &[String],
    ) -> Result<Vec<AuthorResolution>, BackendError> {
        if self.major == 1 && self.minor == 0 {
            return Err(unsupported_version());
        }
        if identities.len() > 256 || identities.iter().any(|key| !is_lower_hex(key, 64)) {
            return Err(invalid_request());
        }
        let value = self
            .client
            .call(
                &self.grant,
                "resolve_author",
                object([(
                    "identities",
                    JsonValue::Array(identities.iter().cloned().map(JsonValue::String).collect()),
                )]),
            )
            .await?;
        if value.as_object().is_none_or(|v| v.len() != 1) {
            return Err(invalid_response());
        }
        let authors = field(&value, "authors")?
            .as_array()
            .ok_or_else(invalid_response)?;
        if authors.len() != identities.len() {
            return Err(invalid_response());
        }
        authors
            .iter()
            .zip(identities)
            .map(|(value, key)| decode_author(value, key))
            .collect()
    }

    /// Presentation-only aliases for current rows, including known historical record authors.
    /// Historical aliases are never current keys. Unavailable or unknown history leaves the
    /// current rows usable; refetch after a profile invalidation or new records.
    pub async fn display_author_keys(
        &self,
        snapshot: &PrincipalSnapshot,
        record_authors: &[String],
    ) -> BTreeMap<String, Vec<String>> {
        let mut aliases = snapshot
            .principals
            .iter()
            .map(|row| (row.principal_id.clone(), row.keys.clone()))
            .collect::<BTreeMap<_, _>>();
        if self.major == 1 && self.minor == 0 {
            return aliases;
        }
        let current = snapshot
            .principals
            .iter()
            .flat_map(|row| row.keys.iter())
            .collect::<BTreeSet<_>>();
        let historical = record_authors
            .iter()
            .filter(|key| !current.contains(key) && is_lower_hex(key, 64))
            .take(MAX_CURRENT_KEYS)
            .cloned()
            .collect::<Vec<_>>();
        for batch in historical.chunks(256) {
            if let Ok(resolutions) = self.resolve_author(batch).await {
                for (author, resolution) in batch.iter().zip(resolutions) {
                    if let AuthorResolution::Resolved { principal_id, .. } = resolution
                        && let Some(keys) = aliases.get_mut(&principal_id)
                        && !keys.contains(author)
                        && keys.len() < MAX_CURRENT_KEYS
                    {
                        keys.push(author.clone());
                    }
                }
            }
        }
        aliases
    }

    /// Resumes after a durable profile cursor; each notification carries a fresh snapshot.
    /// # Errors
    /// Returns a Host stream error when subscription cannot be opened.
    pub async fn subscribe(
        &self,
        after_cursor: u64,
    ) -> Result<PrincipalSubscription, BackendError> {
        let inner = self
            .client
            .subscribe(
                &self.grant,
                object([
                    ("method", JsonValue::String("subscribe".into())),
                    ("afterCursor", JsonValue::String(after_cursor.to_string())),
                ]),
            )
            .await?;
        Ok(PrincipalSubscription {
            inner,
            major: self.major,
        })
    }
}

fn unsupported_version() -> BackendError {
    BackendError::new(
        "package.capability_version_unsupported",
        false,
        super::empty(),
    )
}

pub struct PrincipalSubscription {
    inner: CapabilitySubscription,
    major: u16,
}

impl PrincipalSubscription {
    /// The next coalesced snapshot, or `None` after closure.
    pub async fn next(&mut self) -> Option<Result<PrincipalSnapshot, BackendError>> {
        self.inner
            .recv()
            .await
            .map(|value| value.and_then(|value| decode_snapshot(&value, self.major)))
    }

    pub async fn close(&mut self) {
        self.inner.close().await;
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn historical_author_decoder_refuses_unknown_status_kind_and_extra_fields() {
        let key = "a".repeat(64);
        let mut value = json!({"identity":key,"status":"resolved","principalId":"b".repeat(64),"kind":"person"});
        assert!(matches!(
            decode_author(&value, &key).unwrap(),
            AuthorResolution::Resolved { .. }
        ));
        value["kind"] = json!("unknown");
        assert!(decode_author(&value, &key).is_err());
        value["status"] = json!("unknown");
        assert!(decode_author(&value, &key).is_err());
        value["principalId"] = JsonValue::Null;
        value["kind"] = JsonValue::Null;
        assert_eq!(
            decode_author(&value, &key).unwrap(),
            AuthorResolution::Unknown
        );
        value["extra"] = json!(true);
        assert!(decode_author(&value, &key).is_err());
    }

    #[test]
    fn decodes_person_and_agent_rows_with_steward_constraints() {
        let row = json!({"principalId":"a".repeat(64), "kind":"person", "stewardPrincipalId":null,
            "keys":["b".repeat(64)], "name":null, "fingerprint":"abcd1234"});
        let snapshot = json!({"workspaceId":"c".repeat(32), "cursor":"3", "principals":[row]});
        assert_eq!(
            decode_snapshot(&snapshot, 1).unwrap().principals[0].kind,
            PrincipalKind::Person
        );
        let mut agent = snapshot;
        agent["principals"][0]["kind"] = json!("agent");
        assert!(decode_snapshot(&agent, 1).is_err());
        agent["principals"][0]["stewardPrincipalId"] = json!("d".repeat(64));
        assert_eq!(
            decode_snapshot(&agent, 1).unwrap().principals[0].kind,
            PrincipalKind::Agent
        );
        agent["principals"][0]["keys"] = json!([]);
        assert!(decode_snapshot(&agent, 1).is_err());
    }
}
