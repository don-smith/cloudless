use crate::domain::{
    ExhibitsError, MAX_FILE_BYTES, MAX_FILES, MAX_TOTAL_BYTES, is_sha256, validate_id,
    validate_path, validate_title,
};
use serde::Serialize;

pub(crate) const SNAPSHOT_PURPOSE: &str = "exhibit.snapshot";
pub(crate) const ARCHIVE_PURPOSE: &str = "exhibit.snapshot.archive";
pub(crate) const MAX_CANONICAL: usize = 203_024;

#[derive(Clone, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct SnapshotFile {
    pub path: String,
    pub blob_id: String,
    pub sha256: String,
    pub size: u64,
}
#[derive(Clone, Debug, PartialEq, Eq)]
pub(crate) struct Snapshot {
    pub author: String,
    pub nonce: [u8; 16],
    /// When the author last edited the shared revision, in Unix milliseconds by the author's
    /// clock. Display ordering only: it is author-asserted, not a trusted time. Absent in
    /// Snapshots shared before it was recorded.
    pub edited_at: Option<u64>,
    pub root: Option<String>,
    pub base: Option<String>,
    pub exhibit_id: String,
    pub title: String,
    pub entry: String,
    pub files: Vec<SnapshotFile>,
}
#[derive(Clone, Debug, PartialEq, Eq)]
pub(crate) enum DomainRecord {
    Snapshot(Snapshot),
    Archive {
        author: String,
        target: String,
        archived: bool,
        operation_id: [u8; 16],
    },
}
fn invalid() -> ExhibitsError {
    ExhibitsError::InvalidRequest
}
fn raw_hex(text: &str) -> Result<Vec<u8>, ExhibitsError> {
    if !is_sha256(text) {
        return Err(invalid());
    }
    text.as_bytes()
        .as_chunks::<2>()
        .0
        .iter()
        .map(|p| {
            u8::from_str_radix(std::str::from_utf8(p).map_err(|_| invalid())?, 16)
                .map_err(|_| invalid())
        })
        .collect()
}
fn text(out: &mut Vec<u8>, value: &str) {
    out.extend_from_slice(&(value.len() as u16).to_be_bytes());
    out.extend_from_slice(value.as_bytes());
}
impl Snapshot {
    fn validate(&self) -> Result<(), ExhibitsError> {
        validate_id(&self.exhibit_id)?;
        validate_title(&self.title)?;
        validate_path(&self.entry)?;
        raw_hex(&self.author)?;
        if self.edited_at.is_some_and(|t| t > i64::MAX as u64) {
            return Err(invalid());
        }
        match (&self.root, &self.base) {
            (None, None) => {}
            (Some(r), Some(b)) => {
                raw_hex(r)?;
                raw_hex(b)?;
            }
            _ => return Err(invalid()),
        }
        if self.files.is_empty() || self.files.len() > MAX_FILES {
            return Err(invalid());
        }
        let mut previous = "";
        let mut total = 0u64;
        for f in &self.files {
            validate_path(&f.path)?;
            raw_hex(&f.blob_id)?;
            raw_hex(&f.sha256)?;
            if f.path.as_str() <= previous || f.size > MAX_FILE_BYTES {
                return Err(invalid());
            }
            previous = &f.path;
            total = total.checked_add(f.size).ok_or_else(invalid)?;
            if total > MAX_TOTAL_BYTES {
                return Err(invalid());
            }
        }
        if !self.files.iter().any(|f| f.path == self.entry) {
            return Err(invalid());
        }
        // One blob identity cannot declare two different plaintexts.
        let mut descriptors = std::collections::BTreeMap::new();
        for f in &self.files {
            if descriptors
                .insert(&f.blob_id, (&f.sha256, f.size))
                .is_some_and(|v| v != (&f.sha256, f.size))
            {
                return Err(invalid());
            }
        }
        Ok(())
    }
}
impl DomainRecord {
    pub fn author(&self) -> &str {
        match self {
            Self::Snapshot(s) => &s.author,
            Self::Archive { author, .. } => author,
        }
    }
    pub fn purpose(&self) -> &'static str {
        match self {
            Self::Snapshot(_) => SNAPSHOT_PURPOSE,
            Self::Archive { .. } => ARCHIVE_PURPOSE,
        }
    }
    pub fn encode(&self) -> Result<Vec<u8>, ExhibitsError> {
        let mut out = b"TEXHB\x01".to_vec();
        match self {
            Self::Snapshot(s) => {
                s.validate()?;
                out.push(if s.edited_at.is_some() { 3 } else { 1 });
                out.extend(raw_hex(&s.author)?);
                out.extend(s.nonce);
                if let Some(edited_at) = s.edited_at {
                    out.extend(edited_at.to_be_bytes());
                }
                if let (Some(root), Some(base)) = (&s.root, &s.base) {
                    out.push(1);
                    out.extend(raw_hex(root)?);
                    out.extend(raw_hex(base)?);
                } else {
                    out.push(0);
                }
                text(&mut out, &s.exhibit_id);
                text(&mut out, &s.title);
                text(&mut out, &s.entry);
                out.extend((s.files.len() as u16).to_be_bytes());
                for f in &s.files {
                    text(&mut out, &f.path);
                    out.extend(raw_hex(&f.blob_id)?);
                    out.extend(raw_hex(&f.sha256)?);
                    out.extend(f.size.to_be_bytes());
                }
            }
            Self::Archive {
                author,
                target,
                archived,
                operation_id,
            } => {
                out.push(2);
                out.extend(raw_hex(author)?);
                out.extend(raw_hex(target)?);
                out.push(u8::from(*archived));
                out.extend(operation_id);
            }
        }
        if out.len() > MAX_CANONICAL {
            return Err(invalid());
        }
        Ok(out)
    }
    pub fn decode(bytes: &[u8]) -> Result<Self, ExhibitsError> {
        if bytes.len() > MAX_CANONICAL {
            return Err(invalid());
        }
        let mut r = Reader(bytes);
        if r.take(6)? != b"TEXHB\x01" {
            return Err(invalid());
        }
        let kind = r.byte()?;
        let author = r.hash()?;
        let result = match kind {
            1 | 3 => {
                let nonce = r.take(16)?.try_into().map_err(|_| invalid())?;
                let edited_at = if kind == 3 {
                    Some(u64::from_be_bytes(
                        r.take(8)?.try_into().map_err(|_| invalid())?,
                    ))
                } else {
                    None
                };
                let (root, base) = match r.byte()? {
                    0 => (None, None),
                    1 => (Some(r.hash()?), Some(r.hash()?)),
                    _ => return Err(invalid()),
                };
                let exhibit_id = r.text(48)?;
                let title = r.text(480)?;
                let entry = r.text(128)?;
                let count = r.u16()?;
                if count == 0 || count > MAX_FILES {
                    return Err(invalid());
                }
                let mut files = Vec::with_capacity(count);
                for _ in 0..count {
                    files.push(SnapshotFile {
                        path: r.text(128)?,
                        blob_id: r.hash()?,
                        sha256: r.hash()?,
                        size: u64::from_be_bytes(r.take(8)?.try_into().map_err(|_| invalid())?),
                    });
                }
                let s = Snapshot {
                    author,
                    nonce,
                    edited_at,
                    root,
                    base,
                    exhibit_id,
                    title,
                    entry,
                    files,
                };
                s.validate()?;
                Self::Snapshot(s)
            }
            2 => {
                let target = r.hash()?;
                let archived = match r.byte()? {
                    0 => false,
                    1 => true,
                    _ => return Err(invalid()),
                };
                let operation_id = r.take(16)?.try_into().map_err(|_| invalid())?;
                Self::Archive {
                    author,
                    target,
                    archived,
                    operation_id,
                }
            }
            _ => return Err(invalid()),
        };
        if !r.0.is_empty() || result.encode()?.as_slice() != bytes {
            return Err(invalid());
        }
        Ok(result)
    }
}
struct Reader<'a>(&'a [u8]);
impl<'a> Reader<'a> {
    fn take(&mut self, n: usize) -> Result<&'a [u8], ExhibitsError> {
        if n > self.0.len() {
            return Err(invalid());
        }
        let (v, rest) = self.0.split_at(n);
        self.0 = rest;
        Ok(v)
    }
    fn byte(&mut self) -> Result<u8, ExhibitsError> {
        Ok(self.take(1)?[0])
    }
    fn u16(&mut self) -> Result<usize, ExhibitsError> {
        Ok(u16::from_be_bytes(self.take(2)?.try_into().map_err(|_| invalid())?) as usize)
    }
    fn hash(&mut self) -> Result<String, ExhibitsError> {
        Ok(crate::store::hex(self.take(32)?))
    }
    fn text(&mut self, max: usize) -> Result<String, ExhibitsError> {
        let n = self.u16()?;
        if n > max {
            return Err(invalid());
        }
        String::from_utf8(self.take(n)?.to_vec()).map_err(|_| invalid())
    }
}
