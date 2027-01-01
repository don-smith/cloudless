//! `cloudless.content-views` 1.0: the Host-wide table of open content views, and the
//! `ReadContent` command that serves their files.
//!
//! A Package states *what* to serve: an entry path and a list of files, each with a content
//! path, a SHA-256, a size and a source inside its own Package Data Directory. The Host owns
//! everything else — path and extension rules, source resolution, verification, media types,
//! token lifetime and bounds — so a Package cannot make the Host serve a byte it did not list,
//! from a place outside its directory, or under a media type the allowlist does not give.
//!
//! A view belongs to one Package Instance generation. At most
//! [`MAX_VIEWS_PER_GENERATION`] are open per generation: opening one more closes the least
//! recently opened. Every view of an Instance closes when its generation ends, and a read also
//! refuses a view whose generation is no longer the Instance's live one.

use std::collections::BTreeMap;
use std::fs;
use std::io::Read as _;
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex};

use cloudless_package_contract::media_types::{
    MAX_CONTENT_FILE_BYTES, MAX_CONTENT_FILES, MAX_CONTENT_TOTAL_BYTES,
    is_normalized_relative_path, is_valid_content_path, media_type_for_path,
};
use serde_json::{Map, Value, json};

use crate::errors::{PackageErrorEnvelope, PackageErrorStage, host_error};
use crate::manifest::sha256;
use crate::{
    ContentViewToken, PackageErrorCode, PackageHost, PackageHostOutcome, PackageInstanceKey,
    ReadContent,
};

/// The capability family whose declaration also opts a Package's UI mounts into nested content.
pub(crate) const FAMILY: &str = "cloudless.content-views";
/// The most views one Package Instance generation holds open at once.
pub(crate) const MAX_VIEWS_PER_GENERATION: usize = 32;
/// The longest `source.path`, in bytes. A Package names its own storage layout, so this only
/// keeps one `open` request well inside a process frame: 1,000 files at every bound is about
/// 540 KB of JSON.
pub(crate) const MAX_SOURCE_PATH_BYTES: usize = 256;
/// The scheme and host every view URL starts with. WebView2 serves a custom scheme only as a
/// `.localhost` host, and the Shell receives the request as `cloudless-content://localhost/`.
#[cfg(not(windows))]
const URL_PREFIX: &str = "cloudless-content://localhost/";
#[cfg(windows)]
const URL_PREFIX: &str = "http://cloudless-content.localhost/";

/// The Package Instance generation a view belongs to.
#[derive(Clone, Debug, PartialEq, Eq)]
pub(crate) struct ViewOwner {
    pub(crate) instance: PackageInstanceKey,
    pub(crate) generation: u64,
}

/// One file of an `open` request, after its shape, path, extension and size were checked.
#[derive(Clone, Debug)]
pub(crate) struct RequestedFile {
    path: String,
    sha256: String,
    size: u64,
    source: Source,
    media_type: &'static str,
}

#[derive(Clone, Debug)]
enum Source {
    File(String),
    Blob(cloudless_core::BlobDescriptor),
}

/// A validated `open` request.
#[derive(Debug)]
pub(crate) struct OpenRequest {
    entry: String,
    files: Vec<RequestedFile>,
}

#[derive(Clone)]
struct ListedFile {
    source: Source,
    sha256: String,
    size: u64,
    media_type: &'static str,
    /// The cached verification verdict, set by the first read and made sticky by a failure.
    verdict: Verdict,
}

/// What a view knows about one listed file.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum Verdict {
    /// Not read yet: the next read checks the SHA-256.
    Unverified,
    /// The SHA-256 matched for the file with this fingerprint. A later read whose open file
    /// has another fingerprint is refused, so a rewrite of the same size is never served.
    Verified(ReadStamp),
    /// A read failed verification. The file stays refused in this view.
    Failed,
}

/// The identity and change stamps of an open file, taken from its handle.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
struct Fingerprint {
    dev: u64,
    ino: u64,
    len: u64,
    mtime: (i64, i64),
    ctime: (i64, i64),
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum ReadStamp {
    File(Fingerprint),
    Blob,
}

impl Fingerprint {
    #[cfg(unix)]
    fn of(metadata: &fs::Metadata) -> Self {
        use std::os::unix::fs::MetadataExt as _;
        Self {
            dev: metadata.dev(),
            ino: metadata.ino(),
            len: metadata.len(),
            mtime: (metadata.mtime(), metadata.mtime_nsec()),
            ctime: (metadata.ctime(), metadata.ctime_nsec()),
        }
    }

    /// Windows gives no stable file index, so the creation time stands in for the identity. A
    /// read still verifies the listed size and hash.
    #[cfg(windows)]
    fn of(metadata: &fs::Metadata) -> Self {
        use std::os::windows::fs::MetadataExt as _;
        Self {
            dev: 0,
            ino: metadata.creation_time(),
            len: metadata.len(),
            mtime: (metadata.last_write_time().cast_signed(), 0),
            ctime: (i64::from(metadata.file_attributes()), 0),
        }
    }
}

struct View {
    owner: ViewOwner,
    /// The open order across the table; the smallest of an owner's views is evicted first.
    opened: u64,
    root: PathBuf,
    core: Option<Arc<cloudless_core::CoreRuntime>>,
    files: BTreeMap<String, ListedFile>,
}

#[derive(Default)]
struct Table {
    views: BTreeMap<ContentViewToken, View>,
    next_opened: u64,
}

/// The Host-wide table of open content views.
#[derive(Default)]
pub(crate) struct ContentViews {
    table: Mutex<Table>,
}

/// Everything one read needs, copied out of the table so no lock is held across file work.
pub(crate) struct ReadTarget {
    owner: ViewOwner,
    root: PathBuf,
    core: Option<Arc<cloudless_core::CoreRuntime>>,
    file: ListedFile,
}

impl ContentViews {
    /// Resolves every source under `root` and opens a view for `owner`.
    ///
    /// Blocking: it inspects the file system.
    pub(crate) fn open(
        &self,
        owner: ViewOwner,
        root: &Path,
        request: OpenRequest,
    ) -> Result<Value, PackageErrorCode> {
        for file in &request.files {
            let Source::File(source) = &file.source else {
                return Err(PackageErrorCode::CapabilityRequestInvalid);
            };
            open_source(root, source)?;
        }
        self.insert(owner, root, request, None)
    }

    pub(crate) async fn open_blobs(
        &self,
        owner: ViewOwner,
        core: Arc<cloudless_core::CoreRuntime>,
        request: OpenRequest,
    ) -> Result<Value, PackageErrorCode> {
        let workspace = owner
            .instance
            .workspace_id
            .as_str()
            .parse()
            .map_err(|_| PackageErrorCode::CapabilityRequestInvalid)?;
        let package = owner.instance.package_identity.as_str();
        for batch in request.files.chunks(256) {
            let descriptors = batch
                .iter()
                .map(|file| match file.source {
                    Source::Blob(blob) => Ok(blob),
                    _ => Err(PackageErrorCode::CapabilityRequestInvalid),
                })
                .collect::<Result<Vec<_>, _>>()?;
            let statuses = core
                .blob_status(workspace, package, descriptors)
                .await
                .map_err(|_| PackageErrorCode::CapabilityUnavailable)?;
            if statuses
                .iter()
                .any(|status| status.state != cloudless_core::BlobState::Present)
            {
                return Err(PackageErrorCode::CapabilityUnavailable);
            }
        }
        self.insert(owner, Path::new(""), request, Some(core))
    }

    fn insert(
        &self,
        owner: ViewOwner,
        root: &Path,
        request: OpenRequest,
        core: Option<Arc<cloudless_core::CoreRuntime>>,
    ) -> Result<Value, PackageErrorCode> {
        let files = request
            .files
            .into_iter()
            .map(|file| {
                (
                    file.path,
                    ListedFile {
                        source: file.source,
                        sha256: file.sha256,
                        size: file.size,
                        media_type: file.media_type,
                        verdict: Verdict::Unverified,
                    },
                )
            })
            .collect();
        let mut table = self.table.lock().unwrap();
        let token = loop {
            let token = random_token()?;
            if !table.views.contains_key(&token) {
                break token;
            }
        };
        let owned = table
            .views
            .values()
            .filter(|view| view.owner == owner)
            .count();
        if owned >= MAX_VIEWS_PER_GENERATION {
            let oldest = table
                .views
                .iter()
                .filter(|(_, view)| view.owner == owner)
                .min_by_key(|(_, view)| view.opened)
                .map(|(token, _)| token.clone());
            if let Some(oldest) = oldest {
                table.views.remove(&oldest);
            }
        }
        let opened = table.next_opened;
        table.next_opened += 1;
        table.views.insert(
            token.clone(),
            View {
                owner,
                opened,
                root: root.to_owned(),
                core,
                files,
            },
        );
        Ok(json!({
            "view": token.as_str(),
            "url": content_url(&token, &request.entry),
        }))
    }

    /// Closes one of `owner`'s views. Returns whether it was open.
    pub(crate) fn close(&self, owner: &ViewOwner, token: &ContentViewToken) -> bool {
        let mut table = self.table.lock().unwrap();
        if table
            .views
            .get(token)
            .is_some_and(|view| view.owner == *owner)
        {
            table.views.remove(token);
            true
        } else {
            false
        }
    }

    /// Closes every view of one Package Instance: its generation has ended.
    pub(crate) fn close_instance(&self, instance: &PackageInstanceKey) {
        self.table
            .lock()
            .unwrap()
            .views
            .retain(|_, view| view.owner.instance != *instance);
    }

    /// Closes every view of one ended generation.
    fn close_owner(&self, owner: &ViewOwner) {
        self.table
            .lock()
            .unwrap()
            .views
            .retain(|_, view| view.owner != *owner);
    }

    fn target(&self, token: &ContentViewToken, path: &str) -> Option<ReadTarget> {
        let table = self.table.lock().unwrap();
        let view = table.views.get(token)?;
        let file = view.files.get(path)?;
        Some(ReadTarget {
            owner: view.owner.clone(),
            root: view.root.clone(),
            core: view.core.clone(),
            file: file.clone(),
        })
    }

    /// Linearizes delivery against close/eviction after blocking file work. No await follows.
    fn finish_read(
        &self,
        token: &ContentViewToken,
        path: &str,
        read: Option<(Vec<u8>, ReadStamp)>,
    ) -> Option<Vec<u8>> {
        let mut table = self.table.lock().unwrap();
        let file = table.views.get_mut(token)?.files.get_mut(path)?;
        let Some((bytes, fingerprint)) = read else {
            file.verdict = Verdict::Failed;
            return None;
        };
        match file.verdict {
            Verdict::Failed => None,
            Verdict::Verified(known) if known != fingerprint => {
                file.verdict = Verdict::Failed;
                None
            }
            _ => {
                file.verdict = Verdict::Verified(fingerprint);
                Some(bytes)
            }
        }
    }

    #[cfg(test)]
    fn open_count(&self, owner: &ViewOwner) -> usize {
        self.table
            .lock()
            .unwrap()
            .views
            .values()
            .filter(|view| view.owner == *owner)
            .count()
    }
}

impl ReadTarget {
    /// Reads a retained blob through Core, authenticating the complete bytes against the listed
    /// SHA-256.
    ///
    /// Asynchronous: Core owns the blocking boundary for each range read, so no caller holds a
    /// blocking worker while waiting for another one. Only hashing runs on a blocking worker.
    /// `None` is every failure: the caller answers not-found without detail.
    async fn read_blob(&self) -> Option<(Vec<u8>, ReadStamp)> {
        if self.file.verdict == Verdict::Failed {
            return None;
        }
        let Source::Blob(blob) = self.file.source else {
            return None;
        };
        let core = self.core.as_ref()?;
        let workspace = self.owner.instance.workspace_id.as_str().parse().ok()?;
        let package = self.owner.instance.package_identity.as_str();
        let mut bytes = Vec::with_capacity(blob.size as usize);
        loop {
            let chunk = core
                .read_blob(workspace, package, blob, bytes.len() as u64, 512 * 1024)
                .await
                .ok()?;
            bytes.extend_from_slice(&chunk);
            if bytes.len() as u64 == blob.size {
                break;
            }
            if chunk.is_empty() || bytes.len() as u64 > blob.size {
                return None;
            }
        }
        let expected = self.file.sha256.clone();
        tokio::task::spawn_blocking(move || (sha256(&bytes) == expected).then_some(bytes))
            .await
            .ok()?
            .map(|bytes| (bytes, ReadStamp::Blob))
    }

    /// Reads the file, checking its type, size and fingerprint on every read and its SHA-256
    /// on the first.
    ///
    /// The metadata comes from the opened handle, before and after the read, so the checks and
    /// the bytes refer to the same file and a change during the read is refused. Blocking.
    /// `None` is every failure: the caller answers not-found without detail.
    fn read_file(&self) -> Option<(Vec<u8>, ReadStamp)> {
        if self.file.verdict == Verdict::Failed {
            return None;
        }
        let Source::File(source) = &self.file.source else {
            return None;
        };
        let mut handle = open_source(&self.root, source).ok()?;
        let metadata = handle.metadata().ok()?;
        if !metadata.is_file() || metadata.len() != self.file.size {
            return None;
        }
        let fingerprint = Fingerprint::of(&metadata);
        if let Verdict::Verified(known) = self.file.verdict
            && known != ReadStamp::File(fingerprint)
        {
            return None;
        }
        let mut bytes = Vec::with_capacity(usize::try_from(self.file.size).ok()?);
        (&mut handle)
            .take(self.file.size + 1)
            .read_to_end(&mut bytes)
            .ok()?;
        if bytes.len() as u64 != self.file.size
            || Fingerprint::of(&handle.metadata().ok()?) != fingerprint
        {
            return None;
        }
        if self.file.verdict == Verdict::Unverified && sha256(&bytes) != self.file.sha256 {
            return None;
        }
        Some((bytes, ReadStamp::File(fingerprint)))
    }
}

/// Validates one `open` request without touching the file system.
pub(crate) fn parse_open(object: &Map<String, Value>) -> Result<OpenRequest, PackageErrorCode> {
    parse_request(object, false)
}

pub(crate) fn parse_open_blobs(
    object: &Map<String, Value>,
) -> Result<OpenRequest, PackageErrorCode> {
    parse_request(object, true)
}

fn parse_request(
    object: &Map<String, Value>,
    blobs: bool,
) -> Result<OpenRequest, PackageErrorCode> {
    exact_fields(object, &["method", "entry", "files"])?;
    let entry = object
        .get("entry")
        .and_then(Value::as_str)
        .ok_or(PackageErrorCode::CapabilityRequestInvalid)?;
    let values = object
        .get("files")
        .and_then(Value::as_array)
        .ok_or(PackageErrorCode::CapabilityRequestInvalid)?;
    if values.is_empty() {
        return Err(PackageErrorCode::CapabilityRequestInvalid);
    }
    if values.len() > MAX_CONTENT_FILES {
        return Err(PackageErrorCode::ContentTooLarge);
    }
    let mut files = Vec::with_capacity(values.len());
    let mut paths = std::collections::BTreeSet::new();
    let mut total = 0_u64;
    for value in values {
        let file = parse_file(value, blobs)?;
        if !paths.insert(file.path.clone()) {
            return Err(PackageErrorCode::InvalidContentPath);
        }
        total += file.size;
        if total > MAX_CONTENT_TOTAL_BYTES {
            return Err(PackageErrorCode::ContentTooLarge);
        }
        files.push(file);
    }
    if !paths.contains(entry) {
        return Err(PackageErrorCode::InvalidContentPath);
    }
    Ok(OpenRequest {
        entry: entry.to_owned(),
        files,
    })
}

fn parse_file(value: &Value, blobs: bool) -> Result<RequestedFile, PackageErrorCode> {
    let object = value
        .as_object()
        .ok_or(PackageErrorCode::CapabilityRequestInvalid)?;
    exact_fields(
        object,
        if blobs {
            &["path", "sha256", "size", "blobId"]
        } else {
            &["path", "sha256", "size", "source"]
        },
    )?;
    let text = |name: &str| {
        object
            .get(name)
            .and_then(Value::as_str)
            .ok_or(PackageErrorCode::CapabilityRequestInvalid)
    };
    let path = text("path")?;
    let digest = text("sha256")?;
    let size = object
        .get("size")
        .and_then(Value::as_u64)
        .ok_or(PackageErrorCode::CapabilityRequestInvalid)?;
    if digest.len() != 64
        || !digest
            .bytes()
            .all(|byte| byte.is_ascii_digit() || (b'a'..=b'f').contains(&byte))
    {
        return Err(PackageErrorCode::CapabilityRequestInvalid);
    }
    if !is_valid_content_path(path) {
        return Err(PackageErrorCode::InvalidContentPath);
    }
    let media_type = media_type_for_path(path).ok_or(PackageErrorCode::UnsupportedMediaType)?;
    if size > MAX_CONTENT_FILE_BYTES {
        return Err(PackageErrorCode::ContentTooLarge);
    }
    let source = if blobs {
        Source::Blob(crate::capability::blobs::descriptor(
            &json!({"blobId":object["blobId"],"sha256":digest,"size":size}),
        )?)
    } else {
        let source = object
            .get("source")
            .and_then(Value::as_object)
            .ok_or(PackageErrorCode::CapabilityRequestInvalid)?;
        exact_fields(source, &["kind", "path"])?;
        if source.get("kind").and_then(Value::as_str) != Some("file") {
            return Err(PackageErrorCode::CapabilityRequestInvalid);
        }
        let path = source
            .get("path")
            .and_then(Value::as_str)
            .ok_or(PackageErrorCode::CapabilityRequestInvalid)?;
        if path.len() > MAX_SOURCE_PATH_BYTES
            || !is_normalized_relative_path(path)
            || path.chars().any(char::is_control)
        {
            return Err(PackageErrorCode::InvalidContentPath);
        }
        Source::File(path.to_owned())
    };
    Ok(RequestedFile {
        path: path.to_owned(),
        sha256: digest.to_owned(),
        size,
        source,
        media_type,
    })
}

/// Resolves a validated source path under `root`, refusing a symlink anywhere on the way, a
/// missing component, and a last component that is not a regular file.
#[cfg(unix)]
pub(crate) fn open_source(root: &Path, source: &str) -> Result<fs::File, PackageErrorCode> {
    use nix::fcntl::{OFlag, open, openat};
    use nix::sys::stat::Mode;
    let refused = PackageErrorCode::InvalidContentPath;
    if source.len() > MAX_SOURCE_PATH_BYTES
        || !is_normalized_relative_path(source)
        || source.chars().any(char::is_control)
    {
        return Err(refused);
    }
    let mut directory = open(
        root,
        OFlag::O_RDONLY | OFlag::O_DIRECTORY | OFlag::O_NOFOLLOW | OFlag::O_CLOEXEC,
        Mode::empty(),
    )
    .map_err(|_| refused)?;
    let mut segments = source.split('/').peekable();
    while let Some(segment) = segments.next() {
        let last = segments.peek().is_none();
        let mut flags = OFlag::O_RDONLY | OFlag::O_NOFOLLOW | OFlag::O_CLOEXEC | OFlag::O_NONBLOCK;
        if !last {
            flags |= OFlag::O_DIRECTORY;
        }
        let fd = openat(&directory, segment, flags, Mode::empty()).map_err(|_| refused)?;
        if last {
            let file = fs::File::from(fd);
            if !file.metadata().map_err(|_| refused)?.is_file() {
                return Err(refused);
            }
            return Ok(file);
        }
        directory = fd;
    }
    Err(refused)
}

/// As on Unix, but checked by path: Windows has no `openat`. The walk runs again after the open,
/// so a directory swapped for a link in between is refused. `:` would name a drive or a stream.
#[cfg(windows)]
pub(crate) fn open_source(root: &Path, source: &str) -> Result<fs::File, PackageErrorCode> {
    use std::os::windows::fs::OpenOptionsExt as _;
    const FILE_FLAG_OPEN_REPARSE_POINT: u32 = 0x0020_0000;
    let refused = PackageErrorCode::InvalidContentPath;
    if source.len() > MAX_SOURCE_PATH_BYTES
        || !is_normalized_relative_path(source)
        || source.contains(':')
        || source.chars().any(char::is_control)
    {
        return Err(refused);
    }
    let walk = || {
        let mut path = root.to_owned();
        let mut segments = source.split('/').peekable();
        loop {
            let metadata = fs::symlink_metadata(&path).map_err(|_| refused)?;
            let last = segments.peek().is_none();
            // A junction also counts as a symbolic link here.
            if metadata.file_type().is_symlink()
                || (last && !metadata.is_file())
                || (!last && !metadata.is_dir())
            {
                return Err(refused);
            }
            match segments.next() {
                Some(segment) => path.push(segment),
                None => return Ok(path),
            }
        }
    };
    let file = fs::OpenOptions::new()
        .read(true)
        .custom_flags(FILE_FLAG_OPEN_REPARSE_POINT)
        .open(walk()?)
        .map_err(|_| refused)?;
    let metadata = file.metadata().map_err(|_| refused)?;
    if !metadata.is_file() || metadata.file_type().is_symlink() {
        return Err(refused);
    }
    walk()?;
    Ok(file)
}

fn exact_fields(object: &Map<String, Value>, expected: &[&str]) -> Result<(), PackageErrorCode> {
    if object.len() == expected.len() && object.keys().all(|key| expected.contains(&key.as_str())) {
        Ok(())
    } else {
        Err(PackageErrorCode::CapabilityRequestInvalid)
    }
}

fn random_token() -> Result<ContentViewToken, PackageErrorCode> {
    let mut random = [0_u8; 16];
    getrandom::fill(&mut random).map_err(|_| PackageErrorCode::CapabilityUnavailable)?;
    let text = random
        .iter()
        .map(|byte| format!("{byte:02x}"))
        .collect::<String>();
    ContentViewToken::new(text).map_err(|_| PackageErrorCode::CapabilityUnavailable)
}

/// `cloudless-content://localhost/<token>/<entry>`, with every entry byte outside the URL
/// unreserved set and `/` percent-encoded. The Shell decodes the path before `ReadContent`.
fn content_url(token: &ContentViewToken, entry: &str) -> String {
    let mut url = format!("{URL_PREFIX}{}/", token.as_str());
    for byte in entry.bytes() {
        if byte.is_ascii_alphanumeric() || matches!(byte, b'-' | b'.' | b'_' | b'~' | b'/') {
            url.push(char::from(byte));
        } else {
            url.push_str(&format!("%{byte:02X}"));
        }
    }
    url
}

#[allow(clippy::result_large_err)]
impl PackageHost {
    /// Serves one listed file of a live view with its verified bytes and allowlisted media type.
    pub(crate) async fn read_content(
        &self,
        input: ReadContent,
    ) -> Result<PackageHostOutcome, PackageErrorEnvelope> {
        let not_found = || host_error(PackageErrorCode::ContentNotFound, PackageErrorStage::Ui);
        let views = Arc::clone(&self.inner.calls.content_views);
        let target = views
            .target(&input.token, &input.path)
            .ok_or_else(not_found)?;
        let actor = self
            .inner
            .data
            .lock()
            .await
            .instances
            .get(&target.owner.instance)
            .cloned();
        let live = match actor {
            Some(ref actor) => actor.live_generation().await == Some(target.owner.generation),
            None => false,
        };
        if !live {
            views.close_owner(&target.owner);
            return Err(not_found());
        }
        let media_type = target.file.media_type;
        let owner = target.owner.clone();
        let read = match target.file.source {
            // Core reads blobs on its own blocking workers; awaiting them here keeps this
            // request from holding one worker while it waits for another.
            Source::Blob(_) => target.read_blob().await,
            // Reading and hashing a content file is blocking file work.
            Source::File(_) => tokio::task::spawn_blocking(move || target.read_file())
                .await
                .map_err(|_| not_found())?,
        };
        // Generation retirement may have started while file work was running.
        if let Some(actor) = actor
            && actor.live_generation().await != Some(owner.generation)
        {
            views.close_owner(&owner);
        }
        let bytes = views
            .finish_read(&input.token, &input.path, read)
            .ok_or_else(not_found)?;
        Ok(PackageHostOutcome::Content {
            bytes,
            media_type: media_type.to_owned(),
        })
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use sha2::Digest as _;

    fn owner(generation: u64) -> ViewOwner {
        ViewOwner {
            instance: PackageInstanceKey::new(
                "team.cloudless.fixture".parse().unwrap(),
                crate::WorkspaceId::new("workspace").unwrap(),
            ),
            generation,
        }
    }

    fn request(entry: &str, files: &[(&str, &str)]) -> Map<String, Value> {
        let files = files
            .iter()
            .map(|(path, source)| {
                json!({"path":path,"sha256":"0".repeat(64),"size":1,"source":{"kind":"file","path":source}})
            })
            .collect::<Vec<_>>();
        json!({"method":"open","entry":entry,"files":files})
            .as_object()
            .unwrap()
            .clone()
    }

    #[test]
    fn view_urls_percent_encode_the_entry() {
        let token = ContentViewToken::new("0123456789abcdef0123456789abcdef").unwrap();
        assert_eq!(
            content_url(&token, "pages/index.html"),
            format!("{URL_PREFIX}0123456789abcdef0123456789abcdef/pages/index.html")
        );
        assert_eq!(
            content_url(&token, "a b/é.html"),
            format!("{URL_PREFIX}0123456789abcdef0123456789abcdef/a%20b/%C3%A9.html")
        );
    }

    #[test]
    fn open_requests_are_validated_before_the_file_system() {
        assert!(parse_open(&request("index.html", &[("index.html", "a/b")])).is_ok());
        assert_eq!(
            parse_open(&request("missing.html", &[("index.html", "a")])).unwrap_err(),
            PackageErrorCode::InvalidContentPath
        );
        assert_eq!(
            parse_open(&request(
                "index.html",
                &[("index.html", "a"), ("index.html", "b")]
            ))
            .unwrap_err(),
            PackageErrorCode::InvalidContentPath
        );
        assert_eq!(
            parse_open(&request("index.html", &[("index.html", "../escape")])).unwrap_err(),
            PackageErrorCode::InvalidContentPath
        );
        assert_eq!(
            parse_open(&request("index.html", &[("index.html", "/absolute")])).unwrap_err(),
            PackageErrorCode::InvalidContentPath
        );
        assert_eq!(
            parse_open(&request("index.exe", &[("index.exe", "a")])).unwrap_err(),
            PackageErrorCode::UnsupportedMediaType
        );
        let mut extra = request("index.html", &[("index.html", "a")]);
        extra.insert("package".into(), json!("team.cloudless.other"));
        assert_eq!(
            parse_open(&extra).unwrap_err(),
            PackageErrorCode::CapabilityRequestInvalid
        );
        let empty = json!({"method":"open","entry":"index.html","files":[]});
        assert_eq!(
            parse_open(empty.as_object().unwrap()).unwrap_err(),
            PackageErrorCode::CapabilityRequestInvalid
        );
        let long_source = "s".repeat(MAX_SOURCE_PATH_BYTES + 1);
        assert_eq!(
            parse_open(&request("index.html", &[("index.html", &long_source)])).unwrap_err(),
            PackageErrorCode::InvalidContentPath
        );
    }

    #[test]
    fn the_least_recently_opened_view_of_a_generation_is_evicted() {
        let root = tempfile::tempdir().unwrap();
        fs::write(root.path().join("a"), b"a").unwrap();
        let views = ContentViews::default();
        let open = |owner: ViewOwner| {
            let value = views
                .open(
                    owner,
                    root.path(),
                    parse_open(&request("index.html", &[("index.html", "a")])).unwrap(),
                )
                .unwrap();
            ContentViewToken::new(value["view"].as_str().unwrap()).unwrap()
        };
        let first = open(owner(1));
        let others: Vec<_> = (1..MAX_VIEWS_PER_GENERATION)
            .map(|_| open(owner(1)))
            .collect();
        let foreign = open(owner(2));
        assert_eq!(views.open_count(&owner(1)), MAX_VIEWS_PER_GENERATION);
        let newest = open(owner(1));
        assert_eq!(views.open_count(&owner(1)), MAX_VIEWS_PER_GENERATION);
        assert!(views.target(&first, "index.html").is_none());
        assert!(views.target(&others[0], "index.html").is_some());
        assert!(views.target(&newest, "index.html").is_some());
        assert!(views.target(&foreign, "index.html").is_some());
        assert!(
            !views.close(&owner(2), &newest),
            "another generation's view"
        );
        assert!(views.close(&owner(1), &newest));
        assert!(!views.close(&owner(1), &newest), "already closed");
        views.close_instance(&owner(1).instance);
        assert_eq!(views.open_count(&owner(1)), 0);
        assert_eq!(views.open_count(&owner(2)), 0);
    }
    /// A live view of one 4-byte blob under one Core, for blob read tests.
    async fn blob_view(
        root: &std::path::Path,
    ) -> (
        Arc<cloudless_core::CoreRuntime>,
        ContentViews,
        ViewOwner,
        ContentViewToken,
    ) {
        let core = Arc::new(
            cloudless_core::CoreRuntime::open_loopback_for_tests(
                cloudless_core::CoreRuntimeConfig::new(root),
            )
            .await
            .unwrap(),
        );
        let workspace = core.create_workspace("Blob read close").unwrap().id();
        let package = "team.cloudless.fixture";
        core.append_record(workspace, package, "test", b"key")
            .unwrap();
        fs::write(root.join("source"), b"blob").unwrap();
        let blob = core
            .put_blob(
                workspace,
                package,
                "view",
                fs::File::open(root.join("source")).unwrap(),
                sha2::Sha256::digest(b"blob").into(),
                4,
            )
            .await
            .unwrap();
        let views = ContentViews::default();
        let owner = ViewOwner {
            instance: PackageInstanceKey::new(
                package.parse().unwrap(),
                crate::WorkspaceId::new(workspace.to_string()).unwrap(),
            ),
            generation: 1,
        };
        let value = json!({"method":"open_blobs","entry":"index.html","files":[{"path":"index.html","blobId":blob.id.to_string(),"sha256":sha256(b"blob"),"size":4}]});
        let view = views
            .open_blobs(
                owner.clone(),
                core.clone(),
                parse_open_blobs(value.as_object().unwrap()).unwrap(),
            )
            .await
            .unwrap();
        let token = ContentViewToken::new(view["view"].as_str().unwrap()).unwrap();
        (core, views, owner, token)
    }

    #[tokio::test]
    async fn blob_read_admitted_before_close_cannot_deliver_after_close() {
        let root = tempfile::tempdir().unwrap();
        let (core, views, owner, token) = blob_view(root.path()).await;
        let target = views.target(&token, "index.html").unwrap();
        let read = target.read_blob().await;
        assert!(read.is_some());
        assert!(views.close(&owner, &token));
        assert!(views.finish_read(&token, "index.html", read).is_none());
        core.shutdown().await.unwrap();
    }

    // Regression: blob reads once held a blocking worker while waiting for Core's own blocking
    // read, so concurrent reads that filled the pool waited on each other forever. With a
    // single blocking worker, any such nesting would hang.
    #[test]
    fn concurrent_blob_reads_complete_with_a_single_blocking_worker() {
        let runtime = tokio::runtime::Builder::new_multi_thread()
            .worker_threads(2)
            .max_blocking_threads(1)
            .enable_all()
            .build()
            .unwrap();
        runtime.block_on(async {
            let root = tempfile::tempdir().unwrap();
            let (core, views, _owner, token) = blob_view(root.path()).await;
            let mut reads = tokio::task::JoinSet::new();
            for _ in 0..8 {
                let target = views.target(&token, "index.html").unwrap();
                reads.spawn(async move { target.read_blob().await });
            }
            let results =
                tokio::time::timeout(std::time::Duration::from_secs(30), reads.join_all())
                    .await
                    .expect("blob reads must not deadlock the blocking pool");
            for result in results {
                assert_eq!(result.unwrap().0, b"blob");
            }
            core.shutdown().await.unwrap();
        });
    }

    // Verifies: TEAM.SYS.PKG-R22.
    #[test]
    fn a_read_admitted_before_close_cannot_deliver_after_close() {
        let root = tempfile::tempdir().unwrap();
        fs::write(root.path().join("a"), b"a").unwrap();
        let views = ContentViews::default();
        let mut req = request("index.html", &[("index.html", "a")]);
        req["files"][0]["sha256"] = json!(sha256(b"a"));
        let opened = views
            .open(owner(1), root.path(), parse_open(&req).unwrap())
            .unwrap();
        let token = ContentViewToken::new(opened["view"].as_str().unwrap()).unwrap();
        let target = views.target(&token, "index.html").unwrap();
        let read = target.read_file();
        assert!(read.is_some());
        assert!(views.close(&owner(1), &token));
        assert!(views.finish_read(&token, "index.html", read).is_none());
    }
}
