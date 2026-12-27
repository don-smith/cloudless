//! ADR 0063: owner-only local authority and durable first-key creation.

use iroh_base::{SecretKey, Signature};
use p2panda_core::Hash;
use rusqlite::{Connection, OptionalExtension, TransactionBehavior, params};

use super::record_scope::{PersonRecordScope, PersonScopeId, RecordScope, lower_hex};
use super::{ContentKey, SynchronizationError as Error, fixed, storage_error};
use crate::diag::fault;
use crate::encoding::ByteReader;
use crate::error::StorageError;
use crate::membership::WorkspaceProjection;
use crate::{MembershipOperationId, PublicIdentity, WorkspaceId, WorkspacePersonId};

const GENESIS_VERSION: u8 = 1;
const GENESIS_DOMAIN: &str = "cloudless.person-scope-genesis/v1";

#[derive(Clone, Copy, PartialEq, Eq)]
pub(crate) struct LocalPersonAuthority {
    workspace: WorkspaceId,
    installation: PublicIdentity,
    pub(crate) owner: WorkspacePersonId,
    admission: MembershipOperationId,
}

impl LocalPersonAuthority {
    pub(crate) fn resolve(
        projection: Option<&WorkspaceProjection>,
        workspace: WorkspaceId,
        installation: PublicIdentity,
    ) -> Result<Self, Error> {
        let projection = projection.ok_or(Error::PersonScopeUnavailable)?;
        let group = projection
            .person_group(installation)
            .ok_or(Error::PersonScopeUnavailable)?;
        let admission = projection
            .current_installation_admission(installation)
            .ok_or(Error::PersonScopeUnavailable)?;
        Ok(Self {
            workspace,
            installation,
            owner: crate::principals::derive(workspace, group),
            admission,
        })
    }

    pub(crate) fn admit_peer(
        self,
        projection: &WorkspaceProjection,
        peer: PublicIdentity,
    ) -> Result<PersonSession, Error> {
        let remote = Self::resolve(Some(projection), self.workspace, peer)?;
        if remote.owner != self.owner {
            return Err(Error::PersonScopeUnavailable);
        }
        Ok(PersonSession {
            workspace: self.workspace,
            owner: self.owner,
            peer,
            local_admission: self.admission,
            peer_admission: remote.admission,
        })
    }

    pub(crate) fn admit(self, scope: &RecordScope) -> Result<(), Error> {
        if self.workspace == scope.workspace
            && scope
                .person
                .is_some_and(|person| person.owner == self.owner)
        {
            Ok(())
        } else {
            Err(Error::PersonScopeUnavailable)
        }
    }
}

/// Authority of both authenticated Installations, pinned to their admissions.
#[derive(Clone, Copy, Debug)]
pub(crate) struct PersonSession {
    pub(crate) workspace: WorkspaceId,
    pub(crate) owner: WorkspacePersonId,
    pub(crate) peer: PublicIdentity,
    local_admission: MembershipOperationId,
    peer_admission: MembershipOperationId,
}

impl PersonSession {
    pub(crate) fn authorize(
        projection: Option<&WorkspaceProjection>,
        workspace: WorkspaceId,
        local: PublicIdentity,
        peer: PublicIdentity,
    ) -> Result<Self, Error> {
        let projection = projection.ok_or(Error::PersonScopeUnavailable)?;
        LocalPersonAuthority::resolve(Some(projection), workspace, local)?
            .admit_peer(projection, peer)
    }

    pub(crate) fn recheck(
        self,
        projection: Option<&WorkspaceProjection>,
        local: PublicIdentity,
    ) -> Result<(), Error> {
        let now = Self::authorize(projection, self.workspace, local, self.peer)?;
        if now.owner == self.owner
            && now.local_admission == self.local_admission
            && now.peer_admission == self.peer_admission
        {
            Ok(())
        } else {
            Err(Error::PersonScopeUnavailable)
        }
    }

    pub(crate) const fn local_admission(self) -> MembershipOperationId {
        self.local_admission
    }

    pub(crate) const fn peer_admission(self) -> MembershipOperationId {
        self.peer_admission
    }
}

pub(crate) fn resolve_peer_scope(
    connection: &Connection,
    session: PersonSession,
    package: &str,
    id: PersonScopeId,
) -> Result<RecordScope, Error> {
    load_scope(
        connection,
        session.workspace,
        package,
        id,
        Some(session.owner),
    )?
    .ok_or(Error::PersonScopeUnavailable)
}

pub(crate) fn resolve_local_scope(
    connection: &Connection,
    authority: LocalPersonAuthority,
    package: &str,
    id: PersonScopeId,
) -> Result<RecordScope, Error> {
    let scope = load_scope(
        connection,
        authority.workspace,
        package,
        id,
        Some(authority.owner),
    )?
    .ok_or(Error::PersonScopeUnavailable)?;
    authority.admit(&scope)?;
    Ok(scope)
}

/// Verifies the catalog's signed immutable binding before yielding a scope.
/// On local admission the lookup also requires the current Person in SQL, so
/// inaccessible and nonexistent IDs never enter decoding or key lookup.
pub(super) fn load_scope(
    connection: &Connection,
    workspace: WorkspaceId,
    package: &str,
    id: PersonScopeId,
    owner: Option<WorkspacePersonId>,
) -> Result<Option<RecordScope>, Error> {
    let row: Option<(Vec<u8>, Vec<u8>)> = connection
        .query_row(
            "SELECT owner_person_id,genesis FROM person_scope_geneses
         WHERE person_scope_id=?1 AND workspace_id=?2 AND package_identity=?3
           AND (?4 IS NULL OR owner_person_id=?4)",
            params![
                id.0.as_slice(),
                workspace.as_bytes().as_slice(),
                package,
                owner.as_ref().map(|owner| owner.as_bytes().as_slice())
            ],
            |row| Ok((row.get(0)?, row.get(1)?)),
        )
        .optional()
        .map_err(fault!(storage_error()))?;
    row.map(|(owner_bytes, genesis)| {
        let owner = WorkspacePersonId::from_bytes(fixed(owner_bytes)?);
        let first_key_id = verify_genesis(&genesis, id, workspace, package, owner)
            .ok_or(Error::CorruptRecord)?
            .first_key_id;
        Ok(RecordScope::person(
            package,
            workspace,
            PersonRecordScope {
                id,
                owner,
                first_key_id,
            },
        ))
    })
    .transpose()
}

pub(crate) fn create(
    connection: &mut Connection,
    secret: &SecretKey,
    projection: Option<&WorkspaceProjection>,
    workspace: WorkspaceId,
    package: &str,
    installation: PublicIdentity,
    token: &str,
) -> Result<PersonScopeId, Error> {
    validate_package(package)?;
    let token: [u8; 16] = lower_hex(token).ok_or(Error::InvalidInput)?;
    let tx = connection
        .transaction_with_behavior(TransactionBehavior::Immediate)
        .map_err(fault!(storage_error()))?;
    // The projection is borrowed under the Runtime state lock for the entire
    // transaction. Both the initial creation and a retry require current admission.
    let authority = LocalPersonAuthority::resolve(projection, workspace, installation)?;
    if secret.public().as_bytes() != installation.as_bytes() {
        return Err(Error::PersonScopeUnavailable);
    }
    let existing: Option<Vec<u8>> = tx.query_row(
        "SELECT person_scope_id FROM person_scope_create_operations
         WHERE installation=?1 AND workspace_id=?2 AND package_identity=?3 AND owner_person_id=?4 AND token=?5",
        params![installation.as_bytes().as_slice(), workspace.as_bytes().as_slice(), package, authority.owner.as_bytes().as_slice(), token.as_slice()],
        |row| row.get(0),
    ).optional().map_err(fault!(storage_error()))?;
    if let Some(id) = existing {
        let id = PersonScopeId(fixed(id)?);
        resolve_local_scope(&tx, authority, package, id)?;
        return Ok(id);
    }

    let key = ContentKey::generate()?;
    let mut journal = [0_u8; 16];
    getrandom::fill(&mut journal).map_err(fault!(storage_error()))?;
    let genesis = sign_genesis(secret, package, authority, key.id())?;
    let id = genesis_id(&genesis);
    let person = PersonRecordScope {
        id,
        owner: authority.owner,
        first_key_id: key.id(),
    };
    let scope = RecordScope::person(package, workspace, person);
    tx.execute(
        "INSERT INTO person_scope_geneses(person_scope_id,workspace_id,package_identity,owner_person_id,genesis) VALUES(?1,?2,?3,?4,?5)",
        params![id.0.as_slice(), workspace.as_bytes().as_slice(), package, authority.owner.as_bytes().as_slice(), genesis],
    ).map_err(fault!(storage_error()))?;
    super::insert_keyed_scope(&tx, &scope, journal, &key, installation)?;
    tx.execute(
        "INSERT INTO person_scope_create_operations(installation,workspace_id,package_identity,owner_person_id,token,person_scope_id) VALUES(?1,?2,?3,?4,?5,?6)",
        params![installation.as_bytes().as_slice(), workspace.as_bytes().as_slice(), package, authority.owner.as_bytes().as_slice(), token.as_slice(), id.0.as_slice()],
    ).map_err(fault!(storage_error()))?;
    tx.commit()
        .map_err(fault!(Error::Storage(StorageError::UncertainOutcome)))?;
    Ok(id)
}

pub(crate) fn validate_package(package: &str) -> Result<(), Error> {
    if package.len() > super::limits::MAX_PACKAGE_IDENTITY
        || super::is_reserved_record_scope(package)
    {
        return Err(Error::InvalidInput);
    }
    super::validate_package(package).map_err(|_| Error::InvalidInput)
}

fn sign_genesis(
    secret: &SecretKey,
    package: &str,
    authority: LocalPersonAuthority,
    first_key_id: [u8; 32],
) -> Result<Vec<u8>, Error> {
    let mut random = [0_u8; 32];
    getrandom::fill(&mut random).map_err(fault!(storage_error()))?;
    let mut unsigned = vec![GENESIS_VERSION];
    unsigned.extend_from_slice(&(package.len() as u16).to_be_bytes());
    unsigned.extend_from_slice(package.as_bytes());
    unsigned.extend_from_slice(authority.workspace.as_bytes());
    unsigned.extend_from_slice(authority.owner.as_bytes());
    unsigned.extend_from_slice(&first_key_id);
    unsigned.extend_from_slice(authority.installation.as_bytes());
    unsigned.extend_from_slice(authority.admission.as_bytes());
    unsigned.extend_from_slice(&random);
    let signature = crate::identity::sign(secret, GENESIS_DOMAIN, &unsigned)
        .map_err(fault!(storage_error()))?;
    unsigned.extend_from_slice(&signature.to_bytes());
    Ok(unsigned)
}

pub(super) fn genesis_id(genesis: &[u8]) -> PersonScopeId {
    let mut input = GENESIS_DOMAIN.as_bytes().to_vec();
    input.extend_from_slice(genesis);
    PersonScopeId(*Hash::digest(input).as_bytes())
}

pub(super) struct VerifiedGenesis {
    pub(super) first_key_id: [u8; 32],
    pub(super) author: PublicIdentity,
    admission: MembershipOperationId,
}

impl VerifiedGenesis {
    pub(super) fn origin_is_admitted(
        &self,
        projection: &WorkspaceProjection,
        owner: WorkspacePersonId,
    ) -> Option<bool> {
        let group = projection.person_group_for_id(owner)?;
        if projection.has_membership_history(self.author)
            && projection.historical_installation_group(self.author) != Some(group)
        {
            return Some(false);
        }
        projection.installation_admission_matches(self.author, group, self.admission)
    }
}

pub(super) fn verify_genesis(
    genesis: &[u8],
    id: PersonScopeId,
    workspace: WorkspaceId,
    package: &str,
    owner: WorkspacePersonId,
) -> Option<VerifiedGenesis> {
    let (unsigned, signature) = genesis.split_at_checked(genesis.len().checked_sub(64)?)?;
    let mut reader = ByteReader::new(unsigned);
    if reader.take_u8()? != GENESIS_VERSION {
        return None;
    }
    let len = u16::from_be_bytes(reader.take_array()?) as usize;
    if reader.take(len)? != package.as_bytes()
        || reader.take_array::<16>()? != *workspace.as_bytes()
        || reader.take_array::<32>()? != *owner.as_bytes()
    {
        return None;
    }
    let first_key_id = reader.take_array()?;
    let author = PublicIdentity::from_bytes(reader.take_array()?).ok()?;
    let admission = MembershipOperationId::from_hash(Hash::from_bytes(reader.take_array()?));
    reader.take_array::<32>()?; // fresh randomness
    reader.finish()?;
    if genesis_id(genesis) != id {
        return None;
    }
    crate::identity::verify(
        author.as_public_key(),
        GENESIS_DOMAIN,
        unsigned,
        &Signature::from_bytes(signature.try_into().ok()?),
    )
    .ok()?;
    Some(VerifiedGenesis {
        first_key_id,
        author,
        admission,
    })
}

pub(crate) fn export_grant(
    conn: &mut Connection,
    secret: &SecretKey,
    scope: &RecordScope,
    session: PersonSession,
) -> Result<Option<super::ProtectionBundle>, Error> {
    if super::read_keyed_scope(conn, scope)?.is_none() {
        return Ok(None);
    }
    let id = scope.person.ok_or(Error::PersonScopeUnavailable)?.id;
    let origin = conn
        .query_row(
            "SELECT genesis FROM person_scope_geneses WHERE person_scope_id=?1",
            [id.0.as_slice()],
            |row| row.get(0),
        )
        .map_err(fault!(storage_error()))?;
    let grant = super::export_protection_grant_in_scope(
        conn,
        secret,
        scope,
        session.peer,
        *session.peer_admission().as_bytes(),
    )?;
    Ok(Some(super::ProtectionBundle { origin, grant }))
}

/// Opens the existing recipient-bound Grant against the verified Person genesis.
/// The caller must hold current authority through commit, not just during decode.
pub(crate) fn import_grant(
    conn: &mut Connection,
    secret: &SecretKey,
    projection: &WorkspaceProjection,
    scope: &RecordScope,
    session: PersonSession,
    bundle: &super::ProtectionBundle,
) -> Result<(), Error> {
    use super::protection_control as control;
    let local = PublicIdentity::from_bytes(*secret.public().as_bytes())
        .map_err(|_| Error::CorruptRecord)?;
    let person = scope.person.ok_or(Error::PersonScopeUnavailable)?;
    let genesis = verify_genesis(
        &bundle.origin,
        person.id,
        scope.workspace,
        &scope.package,
        person.owner,
    )
    .ok_or(Error::KeyOriginRejected)?;
    if genesis.origin_is_admitted(projection, person.owner) != Some(true) {
        return Err(Error::KeyOriginRejected);
    }
    let grant = control::decode(&bundle.grant).map_err(super::storage_or_corrupt)?;
    if grant.kind != control::KIND_GRANT
        || grant.scope != scope.digest()
        || grant.workspace != scope.workspace
        || grant.content_key_id != genesis.first_key_id
        || grant.author != session.peer
        || grant.recipient != local
        || grant.admission != *session.local_admission().as_bytes()
    {
        return Err(Error::WrongScope);
    }
    let key = control::open_control(&grant, &bundle.grant[..control::AAD_END], secret)
        .map_err(super::storage_or_corrupt)?;
    let tx = conn
        .transaction_with_behavior(TransactionBehavior::Immediate)
        .map_err(fault!(storage_error()))?;
    if super::read_keyed_scope(&tx, scope)?.is_none() {
        let mut journal = [0; 16];
        getrandom::fill(&mut journal).map_err(fault!(storage_error()))?;
        super::insert_keyed_scope(&tx, scope, journal, &key, genesis.author)?;
    }
    control::insert(
        &tx,
        scope.digest(),
        super::RecordId::digest(&bundle.grant).as_bytes(),
        "grant",
        &grant,
        &bundle.grant,
    )
    .map_err(fault!(storage_error()))?;
    tx.execute(
        "DELETE FROM sync_scope_key_demands WHERE scope_id=?1",
        [scope.digest().as_slice()],
    )
    .map_err(fault!(storage_error()))?;
    tx.commit()
        .map_err(fault!(Error::Storage(StorageError::UncertainOutcome)))?;
    Ok(())
}

/// None is an admission dependency. A known Agent, other Person, or
/// conflicted Installation is rejected, not parked.
pub(crate) fn author_is_admitted(
    projection: &WorkspaceProjection,
    owner: WorkspacePersonId,
    author: PublicIdentity,
) -> Option<bool> {
    projection
        .historical_installation_group(author)
        .map(|group| crate::principals::derive(projection.workspace_id(), group) == owner)
        .or_else(|| projection.has_membership_history(author).then_some(false))
}
