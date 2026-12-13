//! Immutable, content-addressed renditions. Resource authorization stays in MediaService.
use std::collections::{HashMap, HashSet, VecDeque};
use std::io::{Cursor, ErrorKind, Read, Write};
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex};

use image::{ImageDecoder, ImageEncoder, ImageReader, Limits};
use serde::Deserialize;
use sha2::{Digest, Sha256};

use super::storage::{resolve_in_root, validate_filename};
use super::{
    DECODE_MAX_ALLOC_BYTES, ImageStore, MAX_DIMENSION, MAX_PIXELS, MAX_READ_BYTES, MediaDirectory,
    MediaError, OpenedImage,
};

const RENDITION_CACHE_CAPACITY: usize = 4096;
const HASH_CHUNK_BYTES: usize = 64 * 1024;
const MAX_INDEX_FILE_BYTES: u64 = 256;

#[derive(Debug, Clone, Copy, Default, Deserialize, PartialEq, Eq, Hash)]
#[serde(rename_all = "lowercase")]
pub enum ImageVariant {
    #[default]
    Original,
    Thumb,
    Detail,
}

impl ImageVariant {
    const fn as_str(self) -> &'static str {
        match self {
            ImageVariant::Original => "original",
            ImageVariant::Thumb => "thumb",
            ImageVariant::Detail => "detail",
        }
    }
}

pub struct PreparedImage {
    pub opened: OpenedImage,
    /// SHA-256 of the actual response bytes, including the thumbnail encoding.
    pub digest: String,
    pub object_key: String,
}

#[derive(Clone)]
struct Cached {
    path: Option<PathBuf>,
    index_path: Option<PathBuf>,
    digest: String,
    content_type: &'static str,
}

// Only metadata is held in memory, with a hard LRU cap. Originals are immutable in the app;
// file-handle metadata invalidates this cache on an operator's replacement as well.
type CacheKey = (String, ImageVariant, String);

#[derive(Default)]
struct LruRenditions {
    entries: HashMap<CacheKey, Cached>,
    order: VecDeque<CacheKey>,
}

impl LruRenditions {
    fn get(&mut self, key: &CacheKey) -> Option<Cached> {
        let value = self.entries.get(key)?.clone();
        if let Some(pos) = self.order.iter().position(|item| item == key) {
            self.order.remove(pos);
            self.order.push_back(key.clone());
        }
        Some(value)
    }

    fn insert(&mut self, key: CacheKey, value: Cached) {
        if self.entries.contains_key(&key) {
            self.entries.insert(key.clone(), value);
            if let Some(pos) = self.order.iter().position(|item| item == &key) {
                self.order.remove(pos);
                self.order.push_back(key);
            }
            return;
        }
        while self.entries.len() >= RENDITION_CACHE_CAPACITY {
            let Some(oldest) = self.order.pop_front() else {
                self.entries.clear();
                break;
            };
            self.entries.remove(&oldest);
        }
        self.order.push_back(key.clone());
        self.entries.insert(key, value);
    }

    fn remove(&mut self, key: &CacheKey) {
        self.entries.remove(key);
        self.order.retain(|item| item != key);
    }

    fn evict_source_and_collect_other_digests(
        &mut self,
        source_key: &str,
    ) -> (Vec<PathBuf>, HashSet<String>, HashSet<String>) {
        let mut evicted_metas = Vec::new();
        let mut evicted_digests = HashSet::new();
        let mut other_digests = HashSet::new();
        self.entries.retain(|key, value| {
            if key.0 == source_key {
                if value.path.is_some() {
                    evicted_digests.insert(value.digest.clone());
                }
                if let Some(index_path) = value.index_path.clone() {
                    evicted_metas.push(index_path);
                }
                false
            } else {
                if value.path.is_some() {
                    other_digests.insert(value.digest.clone());
                }
                true
            }
        });
        self.order.retain(|key| key.0 != source_key);
        (evicted_metas, evicted_digests, other_digests)
    }
}

#[derive(Clone, Default)]
pub(super) struct RenditionCache(Arc<Mutex<LruRenditions>>);

impl RenditionCache {
    pub(super) fn evict_source_and_collect_other_digests(
        &self,
        source_key: &str,
    ) -> (Vec<PathBuf>, HashSet<String>, HashSet<String>) {
        self.0
            .lock()
            .map(|mut guard| guard.evict_source_and_collect_other_digests(source_key))
            .unwrap_or_default()
    }

    #[cfg(test)]
    pub(super) fn has_source(&self, source_key: &str) -> bool {
        self.0
            .lock()
            .map(|guard| guard.entries.keys().any(|key| key.0 == source_key))
            .unwrap_or(false)
    }
}

#[derive(Clone, Default)]
pub(super) struct SourceLocks(Arc<Mutex<HashMap<String, Arc<Mutex<()>>>>>);

impl SourceLocks {
    fn lock_for(&self, source_key: &str) -> Arc<Mutex<()>> {
        let mut map = self
            .0
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        map.entry(source_key.to_owned())
            .or_insert_with(|| Arc::new(Mutex::new(())))
            .clone()
    }

    fn prune_if_unused(&self, source_key: &str) {
        let mut map = self
            .0
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        if let Some(entry) = map.get(source_key)
            && Arc::strong_count(entry) == 1
        {
            map.remove(source_key);
        }
    }

    /// Runs `f` while holding the per-`source_key` mutex, guaranteeing the local `Arc`
    /// is dropped and unused map entries are pruned on EVERY exit path (early return, error,
    /// or panic unwind).
    pub(super) fn with_lock<T>(
        &self,
        source_key: &str,
        f: impl FnOnce() -> Result<T, MediaError>,
    ) -> Result<T, MediaError> {
        struct PruneOnDrop<'a> {
            locks: &'a SourceLocks,
            source_key: &'a str,
            lock: Option<Arc<Mutex<()>>>,
        }
        impl Drop for PruneOnDrop<'_> {
            fn drop(&mut self) {
                self.lock.take();
                self.locks.prune_if_unused(self.source_key);
            }
        }
        let owner = PruneOnDrop {
            locks: self,
            source_key,
            lock: Some(self.lock_for(source_key)),
        };
        let _guard = owner
            .lock
            .as_ref()
            .expect("source lock present")
            .lock()
            .map_err(|_| MediaError::Task)?;
        f()
    }

    #[cfg(test)]
    pub(super) fn len(&self) -> usize {
        self.0
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
            .len()
    }
}

fn source_fingerprint(metadata: &std::fs::Metadata) -> Result<String, MediaError> {
    let mut fingerprint = format!(
        "{}:{:?}:{:?}",
        metadata.len(),
        metadata.modified()?,
        metadata.created().ok()
    );
    #[cfg(unix)]
    {
        use std::os::unix::fs::MetadataExt;
        fingerprint.push_str(&format!(
            ":{}:{}:{}:{}",
            metadata.dev(),
            metadata.ino(),
            metadata.ctime(),
            metadata.ctime_nsec()
        ));
    }
    Ok(fingerprint)
}

fn source_key_prefix(source_key: &str) -> String {
    hex_digest(format!("src-v1\0{source_key}").as_bytes())
}

fn index_filename(source_key: &str, variant: ImageVariant, fingerprint: &str) -> String {
    let src_hash = source_key_prefix(source_key);
    let fp_hash = hex_digest(fingerprint.as_bytes());
    format!("idx-{src_hash}-{}-{fp_hash}.meta", variant.as_str())
}

fn parse_static_mime(value: &str) -> Option<&'static str> {
    match value {
        "image/jpeg" => Some("image/jpeg"),
        "image/png" => Some("image/png"),
        "image/webp" => Some("image/webp"),
        "image/gif" => Some("image/gif"),
        _ => None,
    }
}

fn is_valid_sha256_hex(value: &str) -> bool {
    value.len() == 64
        && value
            .bytes()
            .all(|byte| matches!(byte, b'0'..=b'9' | b'a'..=b'f'))
}

#[cfg(unix)]
const fn unix_o_nofollow() -> i32 {
    #[cfg(all(target_os = "linux", target_arch = "x86_64"))]
    {
        // Linux x86_64 UAPI `O_NOFOLLOW` (octal 0400000 = 0x20000).
        0o400_000
    }
    #[cfg(all(target_os = "linux", target_arch = "aarch64"))]
    {
        // Linux aarch64 UAPI `O_NOFOLLOW` (octal 0100000 = 0x8000).
        0o100_000
    }
    #[cfg(target_os = "macos")]
    {
        // macOS `O_NOFOLLOW` (0x0100).
        0x0100
    }
    #[cfg(not(any(
        all(target_os = "linux", target_arch = "x86_64"),
        all(target_os = "linux", target_arch = "aarch64"),
        target_os = "macos"
    )))]
    {
        0
    }
}

#[cfg(unix)]
const fn unix_eloop() -> Option<i32> {
    #[cfg(target_os = "linux")]
    {
        Some(40)
    }
    #[cfg(target_os = "macos")]
    {
        Some(62)
    }
    #[cfg(not(any(target_os = "linux", target_os = "macos")))]
    {
        None
    }
}

/// 打开 `canonical_dir` 内的单个普通非符号链接文件：Unix 上附加 `O_NOFOLLOW` 在内核
/// `open()` 阶段原子拒绝符号链接替换，再基于已打开句柄复核 `is_file()`、大小上限与
/// `(dev, ino)` 及父目录归属，消除验证与打开之间的替换竞态。
fn open_regular_nofollow(
    root: &Path,
    canonical_dir: &Path,
    filename: &str,
    max_bytes: Option<u64>,
) -> Result<Option<(std::fs::File, u64)>, MediaError> {
    if filename.is_empty()
        || filename == "."
        || filename == ".."
        || filename.contains('/')
        || filename.contains('\\')
    {
        return Ok(None);
    }
    let candidate = canonical_dir.join(filename);
    let pre_meta = match std::fs::symlink_metadata(&candidate) {
        Ok(meta) => meta,
        Err(error) if error.kind() == ErrorKind::NotFound => return Ok(None),
        Err(error) => return Err(MediaError::Io(error)),
    };
    if !pre_meta.is_file() || pre_meta.file_type().is_symlink() {
        return Ok(None);
    }
    let mut options = std::fs::OpenOptions::new();
    options.read(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        let flag = unix_o_nofollow();
        if flag != 0 {
            options.custom_flags(flag);
        }
    }
    let file = match options.open(&candidate) {
        Ok(file) => file,
        Err(error) if error.kind() == ErrorKind::NotFound => return Ok(None),
        #[cfg(unix)]
        Err(error) if unix_eloop().is_some() && error.raw_os_error() == unix_eloop() => {
            return Ok(None);
        }
        Err(error) => return Err(MediaError::Io(error)),
    };
    let fd_meta = file.metadata().map_err(MediaError::Io)?;
    if !fd_meta.is_file() {
        return Ok(None);
    }
    if let Some(limit) = max_bytes
        && fd_meta.len() > limit
    {
        return Ok(None);
    }
    #[cfg(unix)]
    {
        use std::os::unix::fs::MetadataExt;
        if (fd_meta.dev(), fd_meta.ino()) != (pre_meta.dev(), pre_meta.ino()) {
            return Ok(None);
        }
    }
    let rechecked_dir = match std::fs::canonicalize(canonical_dir) {
        Ok(dir) => dir,
        Err(error) if error.kind() == ErrorKind::NotFound => return Ok(None),
        Err(error) => return Err(MediaError::Io(error)),
    };
    if rechecked_dir != canonical_dir || !rechecked_dir.starts_with(root) {
        return Ok(None);
    }
    Ok(Some((file, fd_meta.len())))
}

/// 校验并返回 `root/.renditions-v1` 的 canonical 路径。
///
/// 安全边界（见 `media/mod.rs`）：无 `unsafe` 与外部 FFI 依赖的前提下，`std::fs` 无法使用
/// `openat`/`unlinkat` 绑定父目录句柄；因此必须依赖并校验宿主机目录所有权模型：`root` 与
/// `.renditions-v1` 均不得为符号链接、不得允许组或其他本地用户写入（Unix `mode & 0o022 == 0`
/// 且与 `root` 同 UID），新建 `.renditions-v1` 使用 `0o750`。在此之上辅以 `O_NOFOLLOW`、`fstat`
/// `(dev, ino)` 与 `canonicalize` 防御纵深。
fn validated_renditions_dir(root: &Path, create: bool) -> Option<PathBuf> {
    let root_meta = std::fs::symlink_metadata(root).ok()?;
    if !root_meta.is_dir() || root_meta.file_type().is_symlink() {
        return None;
    }
    #[cfg(unix)]
    {
        use std::os::unix::fs::MetadataExt;
        if root_meta.mode() & 0o022 != 0 {
            return None;
        }
    }
    let renditions_dir = root.join(".renditions-v1");
    if create {
        let mut builder = std::fs::DirBuilder::new();
        #[cfg(unix)]
        {
            use std::os::unix::fs::DirBuilderExt;
            builder.mode(0o750);
        }
        match builder.create(&renditions_dir) {
            Ok(()) => {}
            Err(error) if error.kind() == ErrorKind::AlreadyExists => {}
            Err(_) => return None,
        }
    }
    let dir_meta = std::fs::symlink_metadata(&renditions_dir).ok()?;
    if !dir_meta.is_dir() || dir_meta.file_type().is_symlink() {
        return None;
    }
    #[cfg(unix)]
    {
        use std::os::unix::fs::MetadataExt;
        if dir_meta.uid() != root_meta.uid() || dir_meta.mode() & 0o022 != 0 {
            return None;
        }
    }
    let canonical_dir = std::fs::canonicalize(&renditions_dir).ok()?;
    if canonical_dir != renditions_dir || !canonical_dir.starts_with(root) {
        return None;
    }
    Some(canonical_dir)
}

fn read_index_entry(
    root: &Path,
    canonical_dir: &Path,
    index_name: &str,
) -> Option<(String, &'static str, PathBuf)> {
    let (file, _) =
        open_regular_nofollow(root, canonical_dir, index_name, Some(MAX_INDEX_FILE_BYTES))
            .ok()??;
    let mut raw = String::new();
    file.take(MAX_INDEX_FILE_BYTES + 1)
        .read_to_string(&mut raw)
        .ok()?;
    if raw.len() as u64 > MAX_INDEX_FILE_BYTES {
        return None;
    }
    let mut lines = raw.lines();
    let digest = lines.next()?.trim();
    let mime = parse_static_mime(lines.next()?.trim())?;
    if lines.next().is_some() || !is_valid_sha256_hex(digest) {
        return None;
    }
    Some((digest.to_owned(), mime, canonical_dir.join(index_name)))
}

fn load_disk_index(
    root: &Path,
    index_name: &str,
    variant: ImageVariant,
    expected_original_mime: &'static str,
) -> Option<Cached> {
    let canonical_dir = validated_renditions_dir(root, false)?;
    let (digest, mime, index_path) = read_index_entry(root, &canonical_dir, index_name)?;
    if variant == ImageVariant::Original {
        if mime != expected_original_mime {
            return None;
        }
        return Some(Cached {
            path: None,
            index_path: Some(index_path),
            digest,
            content_type: mime,
        });
    }
    Some(Cached {
        path: Some(canonical_dir.join(&digest)),
        index_path: Some(index_path),
        digest,
        content_type: mime,
    })
}

fn parse_index_variant_is_original(name: &str) -> Option<bool> {
    let after_idx = name.strip_prefix("idx-")?.strip_suffix(".meta")?;
    let (src_hash, rest) = after_idx.split_once('-')?;
    if !is_valid_sha256_hex(src_hash) {
        return None;
    }
    if rest.starts_with("original-") {
        Some(true)
    } else if rest.starts_with("thumb-") || rest.starts_with("detail-") {
        Some(false)
    } else {
        None
    }
}

fn persist_index(
    root: &Path,
    index_name: &str,
    digest: &str,
    content_type: &'static str,
) -> Result<PathBuf, MediaError> {
    if !is_valid_sha256_hex(digest) {
        return Err(MediaError::InvalidName);
    }
    let canonical_dir = validated_renditions_dir(root, true).ok_or(MediaError::InvalidDirectory)?;
    let dir_meta_before = std::fs::symlink_metadata(&canonical_dir)?;
    let path = canonical_dir.join(index_name);
    match std::fs::symlink_metadata(&path) {
        Ok(meta) if meta.is_file() && !meta.file_type().is_symlink() => return Ok(path),
        Ok(_) => return Err(MediaError::InvalidName),
        Err(error) if error.kind() == ErrorKind::NotFound => {}
        Err(error) => return Err(error.into()),
    }
    let payload = format!("{digest}\n{content_type}\n");
    let mut temp = tempfile::NamedTempFile::new_in(&canonical_dir)?;
    temp.write_all(payload.as_bytes())?;
    temp.as_file().sync_all()?;
    // Re-verify `.renditions-v1` was not swapped out before publishing.
    let dir_meta_after = std::fs::symlink_metadata(&canonical_dir)?;
    if dir_meta_after.file_type().is_symlink() || !dir_meta_after.is_dir() {
        return Err(MediaError::InvalidDirectory);
    }
    #[cfg(unix)]
    {
        use std::os::unix::fs::MetadataExt;
        if (dir_meta_before.dev(), dir_meta_before.ino())
            != (dir_meta_after.dev(), dir_meta_after.ino())
        {
            return Err(MediaError::InvalidDirectory);
        }
    }
    match temp.persist_noclobber(&path) {
        Ok(_) => Ok(path),
        Err(error) if error.error.kind() == ErrorKind::AlreadyExists => {
            let meta = std::fs::symlink_metadata(&path)?;
            if meta.is_file() && !meta.file_type().is_symlink() {
                Ok(path)
            } else {
                Err(MediaError::InvalidName)
            }
        }
        Err(error) => Err(error.error.into()),
    }
}

/// 当 `.renditions-v1` 存在已生成的缩略图或索引时，按 `source_key` 前缀枚举并收集该源文件
/// **全部历史代际与当前代际** 的 `idx-*.meta` 索引与对应缩略图路径，并兼容升级前未写索引的
/// 历史缩略图；同时检查其它源文件的 `.meta` 索引与内存引用，绝不删除仍被其它源文件共享的
/// 内容寻址缩略图块。
pub(super) fn rendition_paths_for_source_deletion(
    root: &Path,
    source_key: &str,
    source_path: Option<&Path>,
    evicted_metas: &[PathBuf],
    evicted_digests: &HashSet<String>,
    other_lru_digests: &HashSet<String>,
) -> Vec<PathBuf> {
    let Some(canonical_dir) = validated_renditions_dir(root, false) else {
        return Vec::new();
    };
    let Ok(entries) = std::fs::read_dir(&canonical_dir) else {
        return Vec::new();
    };

    let my_prefix = format!("idx-{}-", source_key_prefix(source_key));
    let mut meta_to_remove: Vec<PathBuf> = evicted_metas.to_vec();
    let mut candidate_digests: HashSet<String> = evicted_digests.clone();
    let mut other_referenced_digests: HashSet<String> = other_lru_digests.clone();
    let mut has_any = false;
    let mut current_names: Option<(String, String)> = None;
    let mut current_indexed = [false; 2];

    if let Some(sp) = source_path
        && let Ok(metadata) = std::fs::symlink_metadata(sp)
        && metadata.is_file()
        && !metadata.file_type().is_symlink()
        && let Ok(fingerprint) = source_fingerprint(&metadata)
    {
        current_names = Some((
            index_filename(source_key, ImageVariant::Thumb, &fingerprint),
            index_filename(source_key, ImageVariant::Detail, &fingerprint),
        ));
    }

    for entry in entries.flatten() {
        has_any = true;
        let Ok(name) = entry.file_name().into_string() else {
            continue;
        };
        let Some(is_original) = parse_index_variant_is_original(&name) else {
            continue;
        };
        if name.starts_with(&my_prefix) {
            meta_to_remove.push(canonical_dir.join(&name));
            if let Some((digest, _, _)) = read_index_entry(root, &canonical_dir, &name) {
                if !is_original {
                    candidate_digests.insert(digest);
                }
                if let Some((ref thumb_name, ref detail_name)) = current_names {
                    if &name == thumb_name {
                        current_indexed[0] = true;
                    } else if &name == detail_name {
                        current_indexed[1] = true;
                    }
                }
            }
        } else if !is_original
            && let Some((digest, _, _)) = read_index_entry(root, &canonical_dir, &name)
        {
            other_referenced_digests.insert(digest);
        }
    }

    // 兼容升级前尚未写入 idx-*.meta 的历史 `.renditions-v1/<digest>` 文件。
    if has_any
        && let Some(sp) = source_path
        && (!current_indexed[0] || !current_indexed[1])
        && let Some(parent) = sp.parent()
        && let Some(file_name) = sp.file_name().and_then(|n| n.to_str())
        && let Ok(Some((file, _))) =
            open_regular_nofollow(root, parent, file_name, Some(MAX_READ_BYTES))
    {
        let mut bytes = Vec::new();
        if file
            .take(MAX_READ_BYTES + 1)
            .read_to_end(&mut bytes)
            .is_ok()
            && bytes.len() as u64 <= MAX_READ_BYTES
        {
            for (idx, variant) in [ImageVariant::Thumb, ImageVariant::Detail]
                .into_iter()
                .enumerate()
            {
                if !current_indexed[idx]
                    && let Ok((encoded, _)) = thumbnail(&bytes, variant)
                {
                    candidate_digests.insert(hex_digest(&encoded));
                }
            }
        }
    }

    let mut paths = meta_to_remove;
    for digest in candidate_digests {
        if !other_referenced_digests.contains(&digest) {
            paths.push(canonical_dir.join(digest));
        }
    }
    paths.sort();
    paths.dedup();
    paths
}

/// 仅删除位于 `root/.renditions-v1` 内的普通非符号链接派生文件（不存在视为成功）。
pub(super) fn remove_rendition_paths(root: &Path, paths: &[PathBuf]) -> Result<(), MediaError> {
    if paths.is_empty() {
        return Ok(());
    }
    let Some(canonical_dir) = validated_renditions_dir(root, false) else {
        return Ok(());
    };
    for path in paths {
        let Some(file_name) = path.file_name().and_then(|n| n.to_str()) else {
            continue;
        };
        if file_name.is_empty()
            || file_name == "."
            || file_name == ".."
            || file_name.contains('/')
            || file_name.contains('\\')
        {
            continue;
        }
        let target = canonical_dir.join(file_name);
        let metadata = match std::fs::symlink_metadata(&target) {
            Ok(meta) => meta,
            Err(error) if error.kind() == ErrorKind::NotFound => continue,
            Err(error) => return Err(MediaError::Io(error)),
        };
        if metadata.file_type().is_symlink() || !metadata.is_file() {
            continue;
        }
        let canonical = match std::fs::canonicalize(&target) {
            Ok(canonical) => canonical,
            Err(error) if error.kind() == ErrorKind::NotFound => continue,
            Err(error) => return Err(MediaError::Io(error)),
        };
        if canonical.parent() != Some(canonical_dir.as_path()) {
            continue;
        }
        match std::fs::remove_file(&canonical) {
            Ok(()) => {}
            Err(error) if error.kind() == ErrorKind::NotFound => {}
            Err(error) => return Err(MediaError::Io(error)),
        }
    }
    Ok(())
}

fn revalidate_source_matches(
    root: &Path,
    directory: MediaDirectory,
    filename: &str,
    expected_fingerprint: &str,
) -> Result<bool, MediaError> {
    let Some(current_path) = resolve_in_root(root, directory, filename)? else {
        return Ok(false);
    };
    let current_meta = match std::fs::symlink_metadata(&current_path) {
        Ok(meta) => meta,
        Err(error) if error.kind() == ErrorKind::NotFound => return Ok(false),
        Err(error) => return Err(MediaError::Io(error)),
    };
    if current_meta.file_type().is_symlink() || !current_meta.is_file() {
        return Ok(false);
    }
    Ok(source_fingerprint(&current_meta)? == expected_fingerprint)
}

fn build_prepared(
    opened: OpenedImage,
    digest: String,
    content_type: &'static str,
) -> Result<PreparedImage, MediaError> {
    let extension = match content_type {
        "image/jpeg" => "jpg",
        "image/png" => "png",
        "image/webp" => "webp",
        "image/gif" => "gif",
        _ => return Err(MediaError::UnsupportedFormat),
    };
    Ok(PreparedImage {
        object_key: format!("media/v1/{digest}.{extension}"),
        digest,
        opened: OpenedImage {
            file: opened.file,
            content_type,
            len: opened.len,
        },
    })
}

impl ImageStore {
    /// The caller must authorize and open the source first, even on every cache hit.
    pub async fn prepare(
        &self,
        source: OpenedImage,
        directory: &str,
        filename: &str,
        variant: ImageVariant,
    ) -> Result<PreparedImage, MediaError> {
        let dir = MediaDirectory::parse(directory).ok_or(MediaError::InvalidDirectory)?;
        validate_filename(filename)?;
        let metadata = source.file.metadata().await?;
        let fingerprint = source_fingerprint(&metadata)?;
        let source_key = format!("{directory}/{filename}");
        let index_name = index_filename(&source_key, variant, &fingerprint);
        let key = (source_key.clone(), variant, fingerprint.clone());
        let cached = self
            .renditions
            .0
            .lock()
            .map_err(|_| MediaError::Task)?
            .get(&key);
        let source = if let Some(cached) = cached {
            match self.finish_cached(source, cached, &key).await? {
                FinishOutcome::Ready(prepared) => return Ok(prepared),
                FinishOutcome::Stale(recovered_source) => recovered_source,
            }
        } else {
            // Memory miss (e.g. fresh restart): try the persistent `.renditions-v1/idx-*.meta`
            // index under `source_lock` + `rendition_io_lock` so already-generated renditions
            // and original digests serve immediately without decoding or contending on
            // `rendition_permits`, while staying serialized with `remove_file`.
            let root = self.root().to_owned();
            let index_name_lookup = index_name.clone();
            let source_key_lookup = source_key.clone();
            let filename_lookup = filename.to_owned();
            let fingerprint_lookup = fingerprint.clone();
            let key_lookup = key.clone();
            let source_type = source.content_type;
            let source_locks = self.source_locks.clone();
            let rendition_io_lock = self.rendition_io_lock.clone();
            let renditions = self.renditions.clone();

            enum DiskHit {
                Ready {
                    file: Option<(std::fs::File, u64)>,
                    digest: String,
                    content_type: &'static str,
                },
                Miss,
            }

            let disk_outcome = tokio::task::spawn_blocking(move || {
                source_locks.with_lock(&source_key_lookup, || {
                    if !revalidate_source_matches(
                        &root,
                        dir,
                        &filename_lookup,
                        &fingerprint_lookup,
                    )? {
                        return Err(MediaError::NotFound);
                    }
                    let _io_guard = rendition_io_lock.lock().map_err(|_| MediaError::Task)?;
                    let Some(disk_cached) =
                        load_disk_index(&root, &index_name_lookup, variant, source_type)
                    else {
                        return Ok(DiskHit::Miss);
                    };
                    if let Some(ref blob_path) = disk_cached.path {
                        let Some(canonical_dir) = validated_renditions_dir(&root, false) else {
                            return Ok(DiskHit::Miss);
                        };
                        let Some(blob_name) = blob_path.file_name().and_then(|n| n.to_str()) else {
                            return Ok(DiskHit::Miss);
                        };
                        let Some((blob_file, blob_len)) =
                            open_regular_nofollow(&root, &canonical_dir, blob_name, None)?
                        else {
                            if let Some(ref stale_meta) = disk_cached.index_path {
                                let _ =
                                    remove_rendition_paths(&root, std::slice::from_ref(stale_meta));
                            }
                            return Ok(DiskHit::Miss);
                        };
                        if let Ok(mut cache) = renditions.0.lock() {
                            cache.insert(key_lookup, disk_cached.clone());
                        }
                        Ok(DiskHit::Ready {
                            file: Some((blob_file, blob_len)),
                            digest: disk_cached.digest,
                            content_type: disk_cached.content_type,
                        })
                    } else {
                        if let Ok(mut cache) = renditions.0.lock() {
                            cache.insert(key_lookup, disk_cached.clone());
                        }
                        Ok(DiskHit::Ready {
                            file: None,
                            digest: disk_cached.digest,
                            content_type: disk_cached.content_type,
                        })
                    }
                })
            })
            .await
            .map_err(|_| MediaError::Task)??;

            match disk_outcome {
                DiskHit::Ready {
                    file: Some((blob_file, blob_len)),
                    digest,
                    content_type,
                } => {
                    return build_prepared(
                        OpenedImage {
                            file: tokio::fs::File::from_std(blob_file),
                            content_type,
                            len: blob_len,
                        },
                        digest,
                        content_type,
                    );
                }
                DiskHit::Ready {
                    file: None,
                    digest,
                    content_type,
                } => {
                    return build_prepared(source, digest, content_type);
                }
                DiskHit::Miss => source,
            }
        };

        let permit = match variant {
            ImageVariant::Original => self.hash_permit().await?,
            ImageVariant::Thumb | ImageVariant::Detail => self.image_permit().await?,
        };

        // Re-check in-memory LRU after waiting for the permit: a concurrent request for the
        // exact same `(source_key, variant, fingerprint)` may have finished while we waited.
        let cached_after_wait = self
            .renditions
            .0
            .lock()
            .map_err(|_| MediaError::Task)?
            .get(&key);
        let source = if let Some(cached) = cached_after_wait {
            match self.finish_cached(source, cached, &key).await? {
                FinishOutcome::Ready(prepared) => return Ok(prepared),
                FinishOutcome::Stale(recovered_source) => recovered_source,
            }
        } else {
            source
        };

        let root = self.root().to_owned();
        let source_type = source.content_type;
        let source_len = source.len;
        let filename_owned = filename.to_owned();
        let source_locks = self.source_locks.clone();
        let rendition_io_lock = self.rendition_io_lock.clone();
        let renditions = self.renditions.clone();
        #[cfg(test)]
        let before_publish = self
            .before_publish_hook
            .lock()
            .ok()
            .and_then(|guard| guard.clone());
        #[cfg(test)]
        let fail_index_persist = self
            .fail_index_persist
            .load(std::sync::atomic::Ordering::SeqCst);
        let mut input = source.file.into_std().await;

        let (result_file, result_len, digest, content_type) =
            tokio::task::spawn_blocking(move || {
                let _permit = permit;
                // Compute digest / thumbnail bytes BEFORE acquiring `source_lock` so CPU work
                // never blocks concurrent deletes or other sources.
                enum Computed {
                    Original {
                        digest: String,
                    },
                    Rendition {
                        bytes: Vec<u8>,
                        digest: String,
                        content_type: &'static str,
                    },
                }

                let computed = match variant {
                    ImageVariant::Original => {
                        let digest = stream_hex_digest(&mut input)?;
                        use std::io::{Seek, SeekFrom};
                        input.seek(SeekFrom::Start(0))?;
                        Computed::Original { digest }
                    }
                    _ => {
                        let mut bytes = Vec::new();
                        (&mut input)
                            .take(MAX_READ_BYTES + 1)
                            .read_to_end(&mut bytes)?;
                        if bytes.len() as u64 > MAX_READ_BYTES {
                            return Err(MediaError::TooLarge);
                        }
                        let (encoded, content_type) = thumbnail(&bytes, variant)?;
                        let digest = hex_digest(&encoded);
                        Computed::Rendition {
                            bytes: encoded,
                            digest,
                            content_type,
                        }
                    }
                };

                #[cfg(test)]
                if let Some(hook) = before_publish {
                    hook();
                }

                // Serialize publication with `remove_file` per source key (and with shared-blob
                // deletion across sources via `rendition_io_lock`). Because `spawn_blocking`
                // runs to completion, async cancellation cannot release these locks early.
                source_locks.with_lock(&source_key, || {
                    if !revalidate_source_matches(&root, dir, &filename_owned, &fingerprint)? {
                        return Err(MediaError::NotFound);
                    }
                    let _io_guard = rendition_io_lock.lock().map_err(|_| MediaError::Task)?;
                    match computed {
                        Computed::Original { digest } => {
                            let index_path = {
                                #[cfg(test)]
                                {
                                    if fail_index_persist {
                                        None
                                    } else {
                                        persist_index(&root, &index_name, &digest, source_type).ok()
                                    }
                                }
                                #[cfg(not(test))]
                                {
                                    persist_index(&root, &index_name, &digest, source_type).ok()
                                }
                            };
                            let cached = Cached {
                                path: None,
                                index_path,
                                digest: digest.clone(),
                                content_type: source_type,
                            };
                            if let Ok(mut cache) = renditions.0.lock() {
                                cache.insert(key, cached);
                            }
                            Ok((input, source_len, digest, source_type))
                        }
                        Computed::Rendition {
                            bytes,
                            digest,
                            content_type,
                        } => {
                            // Persist the durable source-to-blob index FIRST so a transient index
                            // write failure can never leave an unindexed, undeletable blob behind.
                            #[cfg(test)]
                            if fail_index_persist {
                                return Err(MediaError::Io(std::io::Error::other(
                                    "injected index persist failure",
                                )));
                            }
                            let index_path =
                                persist_index(&root, &index_name, &digest, content_type)?;
                            let path = match persist(&root, &digest, &bytes) {
                                Ok(path) => path,
                                Err(error) => {
                                    let _ = remove_rendition_paths(
                                        &root,
                                        std::slice::from_ref(&index_path),
                                    );
                                    return Err(error);
                                }
                            };
                            let canonical_dir = match validated_renditions_dir(&root, false) {
                                Some(dir) => dir,
                                None => {
                                    let _ = remove_rendition_paths(
                                        &root,
                                        std::slice::from_ref(&index_path),
                                    );
                                    return Err(MediaError::NotFound);
                                }
                            };
                            let (blob_file, blob_len) = match open_regular_nofollow(
                                &root,
                                &canonical_dir,
                                &digest,
                                None,
                            )? {
                                Some(opened) => opened,
                                None => {
                                    let _ = remove_rendition_paths(
                                        &root,
                                        std::slice::from_ref(&index_path),
                                    );
                                    return Err(MediaError::NotFound);
                                }
                            };
                            let cached = Cached {
                                path: Some(path),
                                index_path: Some(index_path),
                                digest: digest.clone(),
                                content_type,
                            };
                            if let Ok(mut cache) = renditions.0.lock() {
                                cache.insert(key, cached);
                            }
                            Ok((blob_file, blob_len, digest, content_type))
                        }
                    }
                })
            })
            .await
            .map_err(|_| MediaError::Task)??;

        build_prepared(
            OpenedImage {
                file: tokio::fs::File::from_std(result_file),
                content_type,
                len: result_len,
            },
            digest,
            content_type,
        )
    }

    async fn finish_cached(
        &self,
        mut source: OpenedImage,
        cached: Cached,
        key: &CacheKey,
    ) -> Result<FinishOutcome, MediaError> {
        if let Some(path) = cached.path {
            let root_owned = self.root().to_owned();
            let io_lock = self.rendition_io_lock.clone();
            let source_locks = self.source_locks.clone();
            let renditions = self.renditions.clone();
            let key_owned = key.clone();
            let stale_meta = cached.index_path.clone();
            #[cfg(test)]
            let before_stale_cleanup = self
                .before_stale_cleanup_hook
                .lock()
                .ok()
                .and_then(|guard| guard.clone());

            let opened = tokio::task::spawn_blocking(move || {
                let Some(name) = path.file_name().and_then(|n| n.to_str()).map(str::to_owned)
                else {
                    return Ok(None);
                };
                // Fast path: open the cached rendition blob under `rendition_io_lock` only.
                {
                    let _io_guard = io_lock.lock().map_err(|_| MediaError::Task)?;
                    if let Some(canonical_dir) = validated_renditions_dir(&root_owned, false)
                        && let Some(opened) =
                            open_regular_nofollow(&root_owned, &canonical_dir, &name, None)?
                    {
                        return Ok(Some(opened));
                    }
                }

                #[cfg(test)]
                if let Some(hook) = before_stale_cleanup {
                    hook();
                }

                // Stale slow path: acquire `source_lock` -> `rendition_io_lock` -> `renditions`
                // in strict lock order, re-check whether a concurrent publisher already rebuilt
                // the blob, and only evict/unlink the stale index if the blob is STILL absent.
                source_locks.with_lock(&key_owned.0, || {
                    let _io_guard = io_lock.lock().map_err(|_| MediaError::Task)?;
                    if let Some(canonical_dir) = validated_renditions_dir(&root_owned, false)
                        && let Some(opened) =
                            open_regular_nofollow(&root_owned, &canonical_dir, &name, None)?
                    {
                        return Ok(Some(opened));
                    }
                    if let Ok(mut cache) = renditions.0.lock() {
                        cache.remove(&key_owned);
                    }
                    if let Some(ref stale_path) = stale_meta {
                        let _ =
                            remove_rendition_paths(&root_owned, std::slice::from_ref(stale_path));
                    }
                    Ok(None)
                })
            })
            .await
            .map_err(|_| MediaError::Task)??;

            let Some((file, len)) = opened else {
                return Ok(FinishOutcome::Stale(source));
            };
            source.file = tokio::fs::File::from_std(file);
            source.len = len;
        }
        Ok(FinishOutcome::Ready(build_prepared(
            source,
            cached.digest,
            cached.content_type,
        )?))
    }
}

enum FinishOutcome {
    Ready(PreparedImage),
    Stale(OpenedImage),
}

fn stream_hex_digest(reader: &mut impl Read) -> Result<String, MediaError> {
    let mut hasher = Sha256::new();
    let mut buf = [0u8; HASH_CHUNK_BYTES];
    let mut total: u64 = 0;
    loop {
        let read = reader.read(&mut buf)?;
        if read == 0 {
            break;
        }
        total = total.saturating_add(read as u64);
        if total > MAX_READ_BYTES {
            return Err(MediaError::TooLarge);
        }
        hasher.update(&buf[..read]);
    }
    Ok(hasher
        .finalize()
        .iter()
        .map(|byte| format!("{byte:02x}"))
        .collect())
}

fn hex_digest(bytes: &[u8]) -> String {
    Sha256::digest(bytes)
        .iter()
        .map(|byte| format!("{byte:02x}"))
        .collect()
}

fn thumbnail(bytes: &[u8], variant: ImageVariant) -> Result<(Vec<u8>, &'static str), MediaError> {
    thumbnail_with_budget(bytes, variant, DECODE_MAX_ALLOC_BYTES)
}

fn thumbnail_with_budget(
    bytes: &[u8],
    variant: ImageVariant,
    max_alloc: u64,
) -> Result<(Vec<u8>, &'static str), MediaError> {
    let header = ImageReader::new(Cursor::new(bytes))
        .with_guessed_format()
        .map_err(|_| MediaError::Decode)?;
    let (width, height) = header.into_dimensions().map_err(|_| MediaError::Decode)?;
    if width == 0
        || height == 0
        || width > MAX_DIMENSION
        || height > MAX_DIMENSION
        || u64::from(width) * u64::from(height) > MAX_PIXELS
    {
        return Err(MediaError::Dimensions);
    }
    let mut reader = ImageReader::new(Cursor::new(bytes))
        .with_guessed_format()
        .map_err(|_| MediaError::Decode)?;
    let mut limits = Limits::no_limits();
    limits.max_image_width = Some(MAX_DIMENSION);
    limits.max_image_height = Some(MAX_DIMENSION);
    limits.max_alloc = Some(max_alloc);
    reader.limits(limits.clone());
    let mut decoder = reader.into_decoder().map_err(|_| MediaError::Decode)?;
    // Account for DynamicImage's output before passing the remaining budget to the codec.
    limits
        .reserve(decoder.total_bytes())
        .map_err(|_| MediaError::Decode)?;
    decoder.set_limits(limits).map_err(|_| MediaError::Decode)?;
    let orientation = decoder.orientation().map_err(|_| MediaError::Decode)?;
    let mut decoded = image::DynamicImage::from_decoder(decoder).map_err(|_| MediaError::Decode)?;
    decoded.apply_orientation(orientation);
    let size = if variant == ImageVariant::Thumb {
        640
    } else {
        1280
    };
    let resized = if decoded.width() > size || decoded.height() > size {
        decoded.resize(size, size, image::imageops::FilterType::Triangle)
    } else {
        decoded
    };
    let mut output = Vec::new();
    let mime = if resized.color().has_alpha() {
        let pixels = resized.to_rgba8();
        image::codecs::png::PngEncoder::new(&mut output)
            .write_image(
                pixels.as_raw(),
                pixels.width(),
                pixels.height(),
                image::ExtendedColorType::Rgba8,
            )
            .map_err(|_| MediaError::Encode)?;
        "image/png"
    } else {
        let pixels = resized.to_rgb8();
        image::codecs::jpeg::JpegEncoder::new_with_quality(&mut output, 78)
            .write_image(
                pixels.as_raw(),
                pixels.width(),
                pixels.height(),
                image::ExtendedColorType::Rgb8,
            )
            .map_err(|_| MediaError::Encode)?;
        "image/jpeg"
    };
    Ok((output, mime))
}

fn persist(root: &Path, digest: &str, bytes: &[u8]) -> Result<PathBuf, MediaError> {
    if !is_valid_sha256_hex(digest) {
        return Err(MediaError::InvalidName);
    }
    let canonical_dir = validated_renditions_dir(root, true).ok_or(MediaError::InvalidDirectory)?;
    let dir_meta_before = std::fs::symlink_metadata(&canonical_dir)?;
    let path = canonical_dir.join(digest);
    match std::fs::symlink_metadata(&path) {
        Ok(metadata) if metadata.is_file() && !metadata.file_type().is_symlink() => {
            return Ok(path);
        }
        Ok(_) => return Err(MediaError::InvalidName),
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => {}
        Err(error) => return Err(error.into()),
    }
    let mut temp = tempfile::NamedTempFile::new_in(&canonical_dir)?;
    temp.write_all(bytes)?;
    temp.as_file().sync_all()?;
    let dir_meta_after = std::fs::symlink_metadata(&canonical_dir)?;
    if dir_meta_after.file_type().is_symlink() || !dir_meta_after.is_dir() {
        return Err(MediaError::InvalidDirectory);
    }
    #[cfg(unix)]
    {
        use std::os::unix::fs::MetadataExt;
        if (dir_meta_before.dev(), dir_meta_before.ino())
            != (dir_meta_after.dev(), dir_meta_after.ino())
        {
            return Err(MediaError::InvalidDirectory);
        }
    }
    match temp.persist_noclobber(&path) {
        Ok(_) => Ok(path),
        Err(error) if error.error.kind() == std::io::ErrorKind::AlreadyExists => {
            let meta = std::fs::symlink_metadata(&path)?;
            if meta.is_file() && !meta.file_type().is_symlink() {
                Ok(path)
            } else {
                Err(MediaError::InvalidName)
            }
        }
        Err(error) => Err(error.error.into()),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn rendition_rejects_decoded_output_over_budget() {
        let mut png = Vec::new();
        image::codecs::png::PngEncoder::new(&mut png)
            .write_image(
                &vec![0; 128 * 128 * 8],
                128,
                128,
                image::ExtendedColorType::Rgba16,
            )
            .unwrap();
        for variant in [ImageVariant::Thumb, ImageVariant::Detail] {
            assert!(matches!(
                thumbnail_with_budget(&png, variant, 64 * 1024),
                Err(MediaError::Decode)
            ));
            let (encoded, mime) = thumbnail(&png, variant).unwrap();
            let decoded = image::load_from_memory(&encoded).unwrap();
            assert_eq!(mime, "image/png");
            assert_eq!((decoded.width(), decoded.height()), (128, 128));
            assert_eq!(decoded.color(), image::ColorType::Rgba8);
        }
    }

    #[cfg(unix)]
    #[test]
    fn open_regular_nofollow_and_symlinked_renditions_are_rejected() {
        let root_dir = tempfile::tempdir().unwrap();
        let outside_dir = tempfile::tempdir().unwrap();
        let root = std::fs::canonicalize(root_dir.path()).unwrap();
        let sentinel = outside_dir.path().join("sentinel.txt");
        let digest = hex_digest(b"sentinel");
        std::fs::write(&sentinel, format!("{digest}\nimage/jpeg\n")).unwrap();

        // 0) Regular file inside `.renditions-v1` opens and reads cleanly with O_NOFOLLOW.
        let renditions_dir = root.join(".renditions-v1");
        std::fs::create_dir_all(&renditions_dir).unwrap();
        let canonical_renditions = std::fs::canonicalize(&renditions_dir).unwrap();
        let regular_meta = canonical_renditions.join("idx-regular.meta");
        std::fs::write(&regular_meta, format!("{digest}\nimage/jpeg\n")).unwrap();
        let (mut opened_regular, regular_len) =
            open_regular_nofollow(&root, &canonical_renditions, "idx-regular.meta", Some(256))
                .unwrap()
                .expect("普通索引文件应能通过 O_NOFOLLOW 打开");
        let mut opened_text = String::new();
        opened_regular.read_to_string(&mut opened_text).unwrap();
        assert_eq!(regular_len as usize, opened_text.len());
        assert_eq!(opened_text, format!("{digest}\nimage/jpeg\n"));
        std::fs::remove_file(&regular_meta).unwrap();

        // 1) Symlinked `.meta` and blob inside `.renditions-v1` must be rejected without
        // reading or deleting the outside sentinel.
        let link_meta = canonical_renditions.join("idx-symlink.meta");
        let link_blob = canonical_renditions.join(&digest);
        std::os::unix::fs::symlink(&sentinel, &link_meta).unwrap();
        std::os::unix::fs::symlink(&sentinel, &link_blob).unwrap();

        assert!(
            open_regular_nofollow(&root, &canonical_renditions, "idx-symlink.meta", Some(256))
                .unwrap()
                .is_none()
        );
        assert!(
            load_disk_index(&root, "idx-symlink.meta", ImageVariant::Thumb, "image/jpeg").is_none()
        );
        assert!(matches!(
            persist(&root, &digest, b"overwrite-attempt"),
            Err(MediaError::InvalidName)
        ));
        assert!(persist_index(&root, "idx-symlink.meta", &digest, "image/jpeg").is_err());
        remove_rendition_paths(&root, &[link_meta.clone(), link_blob.clone()]).unwrap();
        assert_eq!(
            std::fs::read_to_string(&sentinel).unwrap(),
            format!("{digest}\nimage/jpeg\n"),
            "外部 sentinel 文件不得被修改或删除"
        );

        // 2) Group-writable (`0o770`) and world-writable (`0o777`) `.renditions-v1` directories
        // violate the exclusive service-UID ownership boundary and must be rejected.
        use std::os::unix::fs::PermissionsExt;
        for bad_mode in [0o770, 0o777] {
            std::fs::set_permissions(&renditions_dir, std::fs::Permissions::from_mode(bad_mode))
                .unwrap();
            assert!(validated_renditions_dir(&root, false).is_none());
            assert!(matches!(
                persist(&root, &digest, b"other-writable"),
                Err(MediaError::InvalidDirectory)
            ));
        }
        std::fs::set_permissions(&renditions_dir, std::fs::Permissions::from_mode(0o750)).unwrap();

        // 3) Symlinked `.renditions-v1` directory pointing outside `root` must be rejected.
        std::fs::remove_file(&link_meta).unwrap();
        std::fs::remove_file(&link_blob).unwrap();
        std::fs::remove_dir(&renditions_dir).unwrap();
        std::os::unix::fs::symlink(outside_dir.path(), &renditions_dir).unwrap();

        assert!(validated_renditions_dir(&root, false).is_none());
        assert!(matches!(
            persist(&root, &digest, b"escape"),
            Err(MediaError::InvalidDirectory)
        ));
        assert!(persist_index(&root, "idx-escape.meta", &digest, "image/jpeg").is_err());
        remove_rendition_paths(&root, &[renditions_dir.join("sentinel.txt")]).unwrap();
        assert!(sentinel.is_file(), "外部 sentinel 文件不得被删除");
    }
}
