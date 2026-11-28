use super::{DomainRecord, Snapshot};
use std::collections::{BTreeMap, BTreeSet};
use teamarness_package_sdk::capabilities::principals::{AuthorResolution, PrincipalKind};

#[derive(Clone, Debug, PartialEq, Eq)]
pub(crate) struct ProjectedSnapshot {
    pub id: String,
    pub order: String,
    pub root: String,
    pub manifest: Snapshot,
    pub archived: bool,
    pub conflict: bool,
    pub historical_newest: bool,
    pub default_visible: bool,
}
#[derive(Clone)]
pub(crate) struct Opened {
    pub id: String,
    pub order: String,
    pub author: String,
    pub purpose: String,
    pub domain: Result<DomainRecord, crate::domain::ExhibitsError>,
    pub attribution: AuthorResolution,
}
#[derive(Clone, Default)]
pub(crate) struct Projection {
    pub inputs: BTreeMap<String, Opened>,
    pub snapshots: BTreeMap<String, ProjectedSnapshot>,
    pub dispositions: BTreeMap<String, &'static str>,
}
impl Projection {
    /// Re-evaluates by convergent Order Key, never arrival time. Pending dependencies and
    /// historical attribution remain inputs, so late anchors/targets can make them applicable.
    pub fn rebuild(&mut self) {
        self.snapshots.clear();
        self.dispositions.clear();
        let mut ordered: Vec<_> = self.inputs.values().collect();
        ordered.sort_by(|a, b| (&a.order, &a.id).cmp(&(&b.order, &b.id)));
        let mut operations: BTreeMap<(&str, [u8; 16]), Vec<&str>> = BTreeMap::new();
        for input in &ordered {
            if let Ok(
                domain @ DomainRecord::Archive {
                    author,
                    operation_id,
                    ..
                },
            ) = &input.domain
                && domain.author() == input.author
                && domain.purpose() == input.purpose
                && matches!(input.attribution, AuthorResolution::Resolved { .. })
            {
                operations
                    .entry((author, *operation_id))
                    .or_default()
                    .push(&input.id);
            }
        }
        let conflicted: BTreeSet<_> = operations
            .values()
            .filter(|ids| ids.len() > 1)
            .flatten()
            .copied()
            .collect();
        for input in &ordered {
            let code = match &input.domain {
                Err(_) => "malformed",
                Ok(d) if d.author() != input.author || d.purpose() != input.purpose => {
                    "signer_or_purpose_mismatch"
                }
                Ok(_) if matches!(input.attribution, AuthorResolution::Unknown) => {
                    "waiting_for_author"
                }
                Ok(_) if matches!(input.attribution, AuthorResolution::Ambiguous) => {
                    "ambiguous_author"
                }
                Ok(DomainRecord::Snapshot(_))
                    if matches!(
                        input.attribution,
                        AuthorResolution::Resolved {
                            kind: PrincipalKind::Agent,
                            ..
                        }
                    ) =>
                {
                    "snapshot_requires_person"
                }
                Ok(_) if conflicted.contains(input.id.as_str()) => "operation_conflict",
                _ => "ready",
            };
            self.dispositions.insert(input.id.clone(), code);
            if code != "ready" {
                continue;
            }
            let Ok(DomainRecord::Snapshot(s)) = &input.domain else {
                continue;
            };
            let root = if let (Some(root), Some(base)) = (&s.root, &s.base) {
                if let Some(b) = self.snapshots.get(base) {
                    if b.root != *root
                        || b.manifest.exhibit_id != s.exhibit_id
                        || b.order >= input.order
                    {
                        self.dispositions
                            .insert(input.id.clone(), "invalid_ancestry");
                        continue;
                    }
                    root.clone()
                } else {
                    // A known later/self base is invalid, not a missing dependency.
                    let invalid = self.inputs.get(base).is_some_and(|b| {
                        b.order >= input.order
                            || !matches!(b.domain, Ok(DomainRecord::Snapshot(_)))
                            || self
                                .dispositions
                                .get(base)
                                .is_some_and(|c| !c.starts_with("waiting") && *c != "ready")
                    });
                    self.dispositions.insert(
                        input.id.clone(),
                        if invalid {
                            "invalid_ancestry"
                        } else {
                            "waiting_for_base"
                        },
                    );
                    continue;
                }
            } else {
                input.id.clone()
            };
            self.snapshots.insert(
                input.id.clone(),
                ProjectedSnapshot {
                    id: input.id.clone(),
                    order: input.order.clone(),
                    root,
                    manifest: s.clone(),
                    archived: false,
                    conflict: false,
                    historical_newest: false,
                    default_visible: false,
                },
            );
        }
        // Archives are a separate pass: even a lower-order archive can wait for its target.
        for input in ordered {
            if self.dispositions.get(&input.id) != Some(&"ready") {
                continue;
            }
            if let Ok(DomainRecord::Archive {
                target, archived, ..
            }) = &input.domain
            {
                if let Some(s) = self.snapshots.get_mut(target) {
                    s.archived = *archived;
                } else {
                    let invalid = self.inputs.get(target).is_some_and(|target| {
                        !matches!(target.domain, Ok(DomainRecord::Snapshot(_)))
                            || self.dispositions.get(&target.id).is_some_and(|code| {
                                *code != "ready" && !code.starts_with("waiting")
                            })
                    });
                    self.dispositions.insert(
                        input.id.clone(),
                        if invalid {
                            "invalid_target"
                        } else {
                            "waiting_for_target"
                        },
                    );
                }
            }
        }
        let mut roots: BTreeMap<&str, BTreeSet<&str>> = BTreeMap::new();
        let mut newest: BTreeMap<&str, &str> = BTreeMap::new();
        let mut visible: BTreeMap<&str, &str> = BTreeMap::new();
        let mut ordered: Vec<_> = self.snapshots.values().collect();
        ordered.sort_by(|a, b| (&a.order, &a.id).cmp(&(&b.order, &b.id)));
        for s in ordered {
            roots
                .entry(&s.manifest.exhibit_id)
                .or_default()
                .insert(&s.root);
            newest.insert(&s.root, &s.id);
            if !s.archived {
                visible.insert(&s.root, &s.id);
            }
        }
        let conflicts: BTreeSet<String> = roots
            .into_iter()
            .filter(|(_, r)| r.len() > 1)
            .map(|(id, _)| id.to_owned())
            .collect();
        let newest: BTreeSet<String> = newest.values().map(|id| (*id).to_owned()).collect();
        let visible: BTreeSet<String> = visible.values().map(|id| (*id).to_owned()).collect();
        for s in self.snapshots.values_mut() {
            s.conflict = conflicts.contains(&s.manifest.exhibit_id);
            s.historical_newest = newest.contains(&s.id);
            s.default_visible = visible.contains(&s.id);
        }
    }
}
