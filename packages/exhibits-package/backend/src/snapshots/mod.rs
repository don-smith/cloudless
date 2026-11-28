//! Immutable shared manifests. Plaintext lives only in this activation's projection;
//! SQLite retains sealed inputs and opaque lifecycle bookkeeping, never a second journal.
mod codec;
mod commands;
pub(crate) use commands::*;
pub(crate) mod projection;
mod service;
pub(crate) use codec::{DomainRecord, Snapshot, SnapshotFile};
pub(crate) use projection::{ProjectedSnapshot, Projection};
pub(crate) use service::{ListQuery, ReadQuery, Shared};

#[cfg(test)]
mod command_tests;
#[cfg(test)]
mod projection_tests;
#[cfg(test)]
mod service_tests;
#[cfg(test)]
pub(crate) mod tests;
