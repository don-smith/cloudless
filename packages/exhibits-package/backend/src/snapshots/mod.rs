//! Immutable shared manifests. Plaintext lives only in this activation's projection;
//! SQLite retains sealed inputs and opaque lifecycle bookkeeping, never a second journal.
mod codec;
pub(crate) mod projection;
mod service;
#[cfg(test)]
use codec::SnapshotFile;
pub(crate) use codec::{DomainRecord, Snapshot};
pub(crate) use projection::{ProjectedSnapshot, Projection};
pub(crate) use service::{ListQuery, ReadQuery, Shared};

#[cfg(test)]
mod projection_tests;
#[cfg(test)]
mod service_tests;
#[cfg(test)]
pub(crate) mod tests;
