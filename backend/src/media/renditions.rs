//! Immutable, content-addressed renditions. Resource authorization stays in MediaService.
use std::collections::{HashMap, VecDeque};
use std::io::{Cursor, ErrorKind, Read, Write};
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex};

use image::{ImageDecoder, ImageEncoder, ImageReader, Limits};
use serde::Deserialize;
use sha2::{Digest, Sha256};

use super::{
    DECODE_MAX_ALLOC_BYTES, ImageStore, MAX_DIMENSION, MAX_PIXELS, MAX_READ_BYTES, MediaError,
    OpenedImage,
};

const RENDITION_CACHE_CAPACITY: usize = 1024;
const HASH_CHUNK_BYTES: usize = 64 * 1024;

#[derive(Debug, Clone, Copy, Default, Deserialize, PartialEq, Eq, Hash)]
#[serde(rename_all = "lowercase")]
pub enum ImageVariant {
    #[default]
    Original,
    Thumb,
    Detail,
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

    fn evict_source(&mut self, source_key: &str) -> Vec<PathBuf> {
        let mut paths = Vec::new();
        self.entries.retain(|key, value| {
            if key.0 == source_key {
                if let Some(path) = value.path.clone() {
                    paths.push(path);
                }
                false
            } else {
                true
            }
        });
        self.order.retain(|key| key.0 != source_key);
        paths
    }
}

#[derive(Clone, Default)]
pub(super) struct RenditionCache(Arc<Mutex<LruRenditions>>);

impl RenditionCache {
    pub(super) fn evict_source(&self, source_key: &str) -> Vec<PathBuf> {
        self.0
            .lock()
            .map(|mut guard| guard.evict_source(source_key))
            .unwrap_or_default()
    }
}

/// 当 `.renditions-v1` 存在已生成的缩略图时，从源图片字节推算其可能落盘的 `Thumb`/`Detail`
/// 路径，以便在服务重启或冷缓存状态下删除原图时同步抹除磁盘派生副本。
pub(super) fn rendition_paths_for_source(root: &Path, source_path: &Path) -> Vec<PathBuf> {
    let renditions_dir = root.join(".renditions-v1");
    let Ok(dir_meta) = std::fs::symlink_metadata(&renditions_dir) else {
        return Vec::new();
    };
    if !dir_meta.is_dir() || dir_meta.file_type().is_symlink() {
        return Vec::new();
    }
    let Ok(canonical_dir) = std::fs::canonicalize(&renditions_dir) else {
        return Vec::new();
    };
    if !canonical_dir.starts_with(root) {
        return Vec::new();
    }
    let has_any = std::fs::read_dir(&canonical_dir)
        .ok()
        .and_then(|mut iter| iter.next())
        .is_some();
    if !has_any {
        return Vec::new();
    }
    let Ok(file) = std::fs::File::open(source_path) else {
        return Vec::new();
    };
    let mut bytes = Vec::new();
    if file
        .take(MAX_READ_BYTES + 1)
        .read_to_end(&mut bytes)
        .is_err()
        || bytes.len() as u64 > MAX_READ_BYTES
    {
        return Vec::new();
    }
    let mut paths = Vec::new();
    for variant in [ImageVariant::Thumb, ImageVariant::Detail] {
        if let Ok((encoded, _)) = thumbnail(&bytes, variant) {
            paths.push(canonical_dir.join(hex_digest(&encoded)));
        }
    }
    paths
}

/// 仅删除位于 `root/.renditions-v1` 内的普通非符号链接派生文件（不存在视为成功）。
pub(super) fn remove_rendition_paths(root: &Path, paths: &[PathBuf]) -> Result<(), MediaError> {
    if paths.is_empty() {
        return Ok(());
    }
    let renditions_dir = root.join(".renditions-v1");
    let canonical_dir = match std::fs::canonicalize(&renditions_dir) {
        Ok(dir) if dir.starts_with(root) => dir,
        Ok(_) => return Ok(()),
        Err(error) if error.kind() == ErrorKind::NotFound => return Ok(()),
        Err(error) => return Err(MediaError::Io(error)),
    };
    for path in paths {
        let metadata = match std::fs::symlink_metadata(path) {
            Ok(meta) => meta,
            Err(error) if error.kind() == ErrorKind::NotFound => continue,
            Err(error) => return Err(MediaError::Io(error)),
        };
        if metadata.file_type().is_symlink() || !metadata.is_file() {
            continue;
        }
        let canonical = match std::fs::canonicalize(path) {
            Ok(canonical) => canonical,
            Err(error) if error.kind() == ErrorKind::NotFound => continue,
            Err(error) => return Err(MediaError::Io(error)),
        };
        if !canonical.starts_with(&canonical_dir) {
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

impl ImageStore {
    /// The caller must authorize and open the source first, even on every cache hit.
    pub async fn prepare(
        &self,
        source: OpenedImage,
        directory: &str,
        filename: &str,
        variant: ImageVariant,
    ) -> Result<PreparedImage, MediaError> {
        let metadata = source.file.metadata().await?;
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
        let key = (format!("{directory}/{filename}"), variant, fingerprint);
        let cached = self
            .renditions
            .0
            .lock()
            .map_err(|_| MediaError::Task)?
            .get(&key);
        let source = if let Some(cached) = cached {
            match finish(source, cached, self.root()).await? {
                FinishOutcome::Ready(prepared) => return Ok(prepared),
                FinishOutcome::Stale(recovered_source) => {
                    // On-disk rendition disappeared (e.g. operator pruned `.renditions-v1`);
                    // evict the stale entry and regenerate cleanly instead of failing 500.
                    if let Ok(mut cache) = self.renditions.0.lock() {
                        cache.remove(&key);
                    }
                    recovered_source
                }
            }
        } else {
            source
        };
        let permit = self.image_permit().await?;
        let root = self.root().to_owned();
        let source_type = source.content_type;
        let mut input = source.file.into_std().await;
        let (input, cached) = tokio::task::spawn_blocking(move || {
            let _permit = permit;
            let cached = match variant {
                ImageVariant::Original => {
                    let digest = stream_hex_digest(&mut input)?;
                    Cached {
                        path: None,
                        digest,
                        content_type: source_type,
                    }
                }
                _ => {
                    let mut bytes = Vec::new();
                    (&mut input)
                        .take(MAX_READ_BYTES + 1)
                        .read_to_end(&mut bytes)?;
                    if bytes.len() as u64 > MAX_READ_BYTES {
                        return Err(MediaError::TooLarge);
                    }
                    let (bytes, content_type) = thumbnail(&bytes, variant)?;
                    let digest = hex_digest(&bytes);
                    let path = persist(&root, &digest, &bytes)?;
                    Cached {
                        path: Some(path),
                        digest,
                        content_type,
                    }
                }
            };
            use std::io::{Seek, SeekFrom};
            input.seek(SeekFrom::Start(0))?;
            Ok::<_, MediaError>((input, cached))
        })
        .await
        .map_err(|_| MediaError::Task)??;
        {
            let mut cache = self.renditions.0.lock().map_err(|_| MediaError::Task)?;
            cache.insert(key, cached.clone());
        }
        match finish(
            OpenedImage {
                file: tokio::fs::File::from_std(input),
                content_type: source_type,
                len: source.len,
            },
            cached,
            self.root(),
        )
        .await?
        {
            FinishOutcome::Ready(prepared) => Ok(prepared),
            FinishOutcome::Stale(_) => Err(MediaError::NotFound),
        }
    }
}

enum FinishOutcome {
    Ready(PreparedImage),
    Stale(OpenedImage),
}

async fn finish(
    mut source: OpenedImage,
    cached: Cached,
    root: &Path,
) -> Result<FinishOutcome, MediaError> {
    if let Some(path) = cached.path {
        let metadata = match tokio::fs::symlink_metadata(&path).await {
            Ok(metadata) => metadata,
            Err(error) if error.kind() == ErrorKind::NotFound => {
                return Ok(FinishOutcome::Stale(source));
            }
            Err(error) => return Err(MediaError::Io(error)),
        };
        if !metadata.is_file() || metadata.file_type().is_symlink() {
            return Ok(FinishOutcome::Stale(source));
        }
        let canonical = match tokio::fs::canonicalize(&path).await {
            Ok(canonical) => canonical,
            Err(error) if error.kind() == ErrorKind::NotFound => {
                return Ok(FinishOutcome::Stale(source));
            }
            Err(error) => return Err(MediaError::Io(error)),
        };
        if !canonical.starts_with(root) {
            return Ok(FinishOutcome::Stale(source));
        }
        let opened = match tokio::fs::File::open(path).await {
            Ok(file) => file,
            Err(error) if error.kind() == ErrorKind::NotFound => {
                return Ok(FinishOutcome::Stale(source));
            }
            Err(error) => return Err(MediaError::Io(error)),
        };
        let len = opened.metadata().await?.len();
        source.file = opened;
        source.len = len;
    }
    source.content_type = cached.content_type;
    let extension = match cached.content_type {
        "image/jpeg" => "jpg",
        "image/png" => "png",
        "image/webp" => "webp",
        "image/gif" => "gif",
        _ => return Err(MediaError::UnsupportedFormat),
    };
    Ok(FinishOutcome::Ready(PreparedImage {
        object_key: format!("media/v1/{}.{}", cached.digest, extension),
        digest: cached.digest,
        opened: source,
    }))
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
    let directory = root.join(".renditions-v1");
    std::fs::create_dir_all(&directory)?;
    if std::fs::symlink_metadata(&directory)?
        .file_type()
        .is_symlink()
        || !directory.canonicalize()?.starts_with(root)
    {
        return Err(MediaError::InvalidDirectory);
    }
    let path = directory.join(digest);
    match std::fs::symlink_metadata(&path) {
        Ok(metadata) if metadata.is_file() && !metadata.file_type().is_symlink() => {
            return Ok(path);
        }
        Ok(_) => return Err(MediaError::InvalidName),
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => {}
        Err(error) => return Err(error.into()),
    }
    let mut temp = tempfile::NamedTempFile::new_in(&directory)?;
    temp.write_all(bytes)?;
    temp.as_file().sync_all()?;
    match temp.persist_noclobber(&path) {
        Ok(_) => {}
        Err(error) if error.error.kind() == std::io::ErrorKind::AlreadyExists => {}
        Err(error) => return Err(error.error.into()),
    }
    Ok(path)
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
}
