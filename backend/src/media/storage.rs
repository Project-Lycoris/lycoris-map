//! [`ImageStore`] 的实现与错误/结果类型。

use std::io::{Cursor, ErrorKind, Read, Write};
use std::path::{Path, PathBuf};
use std::sync::Arc;

use bytes::Bytes;
use image::codecs::jpeg::JpegEncoder;
use image::codecs::png::PngEncoder;
use image::{ExtendedColorType, ImageDecoder, ImageEncoder, ImageFormat, ImageReader, Limits};
use tokio::sync::{OwnedSemaphorePermit, Semaphore};

/// 单张上传图片的压缩字节上限（5 MiB）。
pub const MAX_UPLOAD_BYTES: usize = 5 * 1024 * 1024;
/// 允许的最大边长。
pub const MAX_DIMENSION: u32 = 10_000;
/// 允许的最大像素总数（2500 万）。
pub const MAX_PIXELS: u64 = 25_000_000;
/// 解码阶段允许的最大内存占用；25M 像素的 8 位 RGBA 约 100 MB，
/// 取 128 MiB 足以覆盖合法图片并留出解码器开销。
pub const DECODE_MAX_ALLOC_BYTES: u64 = 128 * 1024 * 1024;
/// 读取历史媒体的字节上限。远高于上传限制，避免把历史存在的大图
/// （可能超过 5 MiB）静默变成 404，只拦截明显非法的超大文件。
pub const MAX_READ_BYTES: u64 = 64 * 1024 * 1024;
/// 默认同时执行的图片处理任务数。
pub const DEFAULT_CONCURRENCY: usize = 1;
/// JPEG 重编码质量；Java `ImageIO` 默认约 0.75，这里取 75。
const JPEG_QUALITY: u8 = 75;
/// 文件名的字节长度上限，避免文件系统错误。
const MAX_FILENAME_LEN: usize = 255;

/// 允许的媒体目录白名单。
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum MediaDirectory {
    /// 用户头像。
    Avatars,
    /// 点位图片。
    Markers,
}

impl MediaDirectory {
    /// 目录名，用于磁盘路径与 URL。
    pub const fn as_str(self) -> &'static str {
        match self {
            MediaDirectory::Avatars => "avatars",
            MediaDirectory::Markers => "markers",
        }
    }

    /// 解析目录名；仅接受白名单内的精确值（大小写敏感，与 Java 一致）。
    pub fn parse(value: &str) -> Option<Self> {
        match value {
            "avatars" => Some(MediaDirectory::Avatars),
            "markers" => Some(MediaDirectory::Markers),
            _ => None,
        }
    }
}

/// 一次成功保存的结果：目录、文件名与对外 URL。
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct StoredImage {
    pub directory: MediaDirectory,
    pub filename: String,
    pub url: String,
}

impl StoredImage {
    fn new(directory: MediaDirectory, filename: String) -> Self {
        let url = format!("/uploads/{}/{}", directory.as_str(), filename);
        Self {
            directory,
            filename,
            url,
        }
    }
}

/// 读取到的图片字节与明确的 MIME 类型。
#[derive(Debug, Clone)]
pub struct ImageBytes {
    pub bytes: Bytes,
    pub content_type: &'static str,
}

/// 面向 HTTP 的流式读取句柄。
///
/// 上层应把它交给 `tokio_util::io::ReaderStream`（小缓冲）作为响应体，不整张读入
/// 内存；`len` 取自**文件句柄**的 metadata，供 Content-Length 或传输边界使用。
pub struct OpenedImage {
    pub file: tokio::fs::File,
    pub content_type: &'static str,
    pub len: u64,
}

/// 媒体核心错误。只描述原因，不决定 HTTP 状态——由上层按接口契约映射
/// （`Busy` 对应 503，`NotFound` 对应 404 等）。
#[derive(Debug, thiserror::Error)]
pub enum MediaError {
    #[error("文件为空")]
    Empty,
    #[error("图片文件过大")]
    TooLarge,
    #[error("图片尺寸过大，请缩小后上传")]
    Dimensions,
    #[error("请选择 JPG、PNG、GIF 或 WebP 图片")]
    UnsupportedFormat,
    #[error("图片损坏或无法解码，请换一张图片")]
    Decode,
    #[error("图片编码失败")]
    Encode,
    #[error("图片保存位置无效")]
    InvalidDirectory,
    #[error("文件名不合法")]
    InvalidName,
    #[error("文件名前缀不合法")]
    InvalidPrefix,
    #[error("图片不存在")]
    NotFound,
    #[error("图片处理繁忙，请稍后重试")]
    Busy,
    #[error("无法准备上传根目录")]
    Root(#[source] std::io::Error),
    #[error("图片存储 I/O 失败")]
    Io(#[from] std::io::Error),
    #[error("图片处理任务失败")]
    Task,
    #[error("图片处理并发上限必须大于 0")]
    InvalidConcurrency,
}

impl MediaError {
    /// 是否为可短暂重试的繁忙错误；上层据此返回 503 与 `Retry-After`。
    pub fn is_busy(&self) -> bool {
        matches!(self, MediaError::Busy)
    }
}

/// 图片存储核心。`Clone` 廉价（`PathBuf` + `Arc<Semaphore>`），可放入共享状态。
///
/// 上传保存（`permits`）、缩略图解码渲染（`rendition_permits`）与原图流式摘要
/// （`hash_permits`，仅 64 KiB 固定缓冲）使用独立许可池，避免公开图片读取饿死上传，
/// 也避免原图回退被高内存缩略图解码阻塞成级联 503。
#[derive(Clone)]
pub struct ImageStore {
    root: PathBuf,
    permits: Arc<Semaphore>,
    rendition_permits: Arc<Semaphore>,
    hash_permits: Arc<Semaphore>,
    pub(super) renditions: super::renditions::RenditionCache,
    pub(super) source_locks: super::renditions::SourceLocks,
    pub(super) rendition_io_lock: Arc<std::sync::Mutex<()>>,
    #[cfg(test)]
    pub(super) before_publish_hook: Arc<std::sync::Mutex<Option<Arc<dyn Fn() + Send + Sync>>>>,
    #[cfg(test)]
    pub(super) before_stale_cleanup_hook:
        Arc<std::sync::Mutex<Option<Arc<dyn Fn() + Send + Sync>>>>,
    #[cfg(test)]
    pub(super) fail_index_persist: Arc<std::sync::atomic::AtomicBool>,
}

impl ImageStore {
    /// 以显式 `root` 与并发上限构造。目录不存在时创建，随后 canonicalize；
    /// 之后所有路径判断都以该 canonical root 为基准。`max_concurrent` 必须大于 0：
    /// 0 会让所有保存永久繁忙，属于配置错误而非运行期繁忙。
    pub fn new(root: impl AsRef<Path>, max_concurrent: usize) -> Result<Self, MediaError> {
        if max_concurrent == 0 {
            return Err(MediaError::InvalidConcurrency);
        }
        let root = root.as_ref();
        std::fs::create_dir_all(root).map_err(MediaError::Root)?;
        let canonical = std::fs::canonicalize(root).map_err(MediaError::Root)?;
        if !canonical.is_dir() {
            return Err(MediaError::Root(std::io::Error::new(
                ErrorKind::NotADirectory,
                "上传根路径不是目录",
            )));
        }
        Ok(Self {
            root: canonical,
            permits: Arc::new(Semaphore::new(max_concurrent)),
            rendition_permits: Arc::new(Semaphore::new(max_concurrent)),
            hash_permits: Arc::new(Semaphore::new(max_concurrent.max(4))),
            renditions: Default::default(),
            source_locks: Default::default(),
            rendition_io_lock: Arc::new(std::sync::Mutex::new(())),
            #[cfg(test)]
            before_publish_hook: Arc::new(std::sync::Mutex::new(None)),
            #[cfg(test)]
            before_stale_cleanup_hook: Arc::new(std::sync::Mutex::new(None)),
            #[cfg(test)]
            fail_index_persist: Arc::new(std::sync::atomic::AtomicBool::new(false)),
        })
    }

    /// 使用默认并发（1 个图片任务）构造。
    pub fn with_default_concurrency(root: impl AsRef<Path>) -> Result<Self, MediaError> {
        Self::new(root, DEFAULT_CONCURRENCY)
    }

    /// canonical 上传根目录。
    pub fn root(&self) -> &Path {
        &self.root
    }

    pub(super) async fn image_permit(&self) -> Result<OwnedSemaphorePermit, MediaError> {
        // Wait with no decoded pixels/large byte buffers allocated. Allow enough queue
        // headroom for a cold nearby list to drain without turning thumbnails into 503s,
        // while staying well below the 30s HTTP request timeout.
        tokio::time::timeout(
            std::time::Duration::from_secs(12),
            self.rendition_permits.clone().acquire_owned(),
        )
        .await
        .map_err(|_| MediaError::Busy)?
        .map_err(|_| MediaError::Busy)
    }

    pub(super) async fn hash_permit(&self) -> Result<OwnedSemaphorePermit, MediaError> {
        // Original SHA-256 streaming uses only a 64 KiB fixed stack buffer (no decoded
        // pixel allocations), so it never needs to contend with thumbnail decode permits.
        tokio::time::timeout(
            std::time::Duration::from_secs(12),
            self.hash_permits.clone().acquire_owned(),
        )
        .await
        .map_err(|_| MediaError::Busy)?
        .map_err(|_| MediaError::Busy)
    }

    /// 保存一张合法图片。
    ///
    /// 输入 `bytes` 是压缩后的文件字节；`prefix` 由服务端提供（如 `avatar`、
    /// `marker`），内部会校验为 ASCII 字母数字与 `-`。成功返回 [`StoredImage`]，
    /// 只有返回后上层才可用其 URL 写数据库；失败绝不返回可引用 URL。
    ///
    /// 无并发许可时立即返回 [`MediaError::Busy`]，不做无界排队。
    pub async fn save(
        &self,
        directory: MediaDirectory,
        prefix: &str,
        bytes: Vec<u8>,
    ) -> Result<StoredImage, MediaError> {
        validate_prefix(prefix)?;
        if bytes.is_empty() {
            return Err(MediaError::Empty);
        }
        if bytes.len() > MAX_UPLOAD_BYTES {
            return Err(MediaError::TooLarge);
        }

        // 立即尝试获取许可；拿不到就报繁忙，不把大对象塞进等待队列。
        let permit = self
            .permits
            .clone()
            .try_acquire_owned()
            .map_err(|_| MediaError::Busy)?;
        let root = self.root.clone();
        let prefix = prefix.to_owned();

        // 许可被移动进阻塞任务，随任务结束才释放；外层请求超时不会提前放开许可。
        tokio::task::spawn_blocking(move || {
            let _permit: OwnedSemaphorePermit = permit;
            process_and_store(&root, directory, &prefix, bytes)
        })
        .await
        .map_err(|_| MediaError::Task)?
    }

    /// 打开一个图片文件用于**流式**发送（HTTP 图片/头像的推荐入口）。
    ///
    /// 完成目录白名单、文件名、canonical root 与普通文件检查后打开文件，并从
    /// 文件句柄取 metadata（长度以句柄为准）。不套用上传的 5 MiB 限制：历史大图
    /// （含合法 WebP 重编码成 PNG 后可能超过 5 MiB）同样可展示。传输缓冲、条件请求
    /// 与缓存头由上层决定。
    pub async fn open(&self, directory: &str, filename: &str) -> Result<OpenedImage, MediaError> {
        let directory = MediaDirectory::parse(directory).ok_or(MediaError::InvalidDirectory)?;
        validate_filename(filename)?;
        let content_type = content_type(filename).ok_or(MediaError::InvalidName)?;

        let root = self.root.clone();
        let filename = filename.to_owned();
        let path = tokio::task::spawn_blocking(move || {
            resolve_in_root(&root, directory, &filename)?.ok_or(MediaError::NotFound)
        })
        .await
        .map_err(|_| MediaError::Task)??;

        let file = tokio::fs::File::open(&path).await.map_err(MediaError::Io)?;
        let metadata = file.metadata().await.map_err(MediaError::Io)?;
        if !metadata.is_file() {
            return Err(MediaError::NotFound);
        }
        Ok(OpenedImage {
            file,
            content_type,
            len: metadata.len(),
        })
    }

    /// 按安全路径一次性读取图片原始字节，返回字节与明确 MIME。
    ///
    /// 这是带 [`MAX_READ_BYTES`] 上限的便利方法/测试辅助，**不是 HTTP 必须使用的方式**
    /// （HTTP 应使用 [`ImageStore::open`] 流式发送）。不重编码历史文件；越出 root 或
    /// 符号链接一律按不存在处理。历史上限以实际读取字节数为准：边读边计数，文件在检查
    /// 后增长也无法绕过，超限返回 [`MediaError::TooLarge`] 而不是静默 404。
    pub async fn read(&self, directory: &str, filename: &str) -> Result<ImageBytes, MediaError> {
        let directory = MediaDirectory::parse(directory).ok_or(MediaError::InvalidDirectory)?;
        validate_filename(filename)?;
        let content_type = content_type(filename).ok_or(MediaError::InvalidName)?;

        let root = self.root.clone();
        let filename = filename.to_owned();
        tokio::task::spawn_blocking(move || {
            let path = resolve_in_root(&root, directory, &filename)?.ok_or(MediaError::NotFound)?;
            // 只读上限 +1 字节即可判定是否超限，不先看 metadata，避免两步之间文件增长。
            let mut limited = std::fs::File::open(&path)?.take(MAX_READ_BYTES + 1);
            let mut buffer = Vec::new();
            limited.read_to_end(&mut buffer)?;
            if buffer.len() as u64 > MAX_READ_BYTES {
                tracing::warn!(
                    target: "lycoris_backend::media",
                    limit = MAX_READ_BYTES,
                    "读取图片超过上限，按过大错误拒绝而非静默 404"
                );
                return Err(MediaError::TooLarge);
            }
            Ok(ImageBytes {
                bytes: Bytes::from(buffer),
                content_type,
            })
        })
        .await
        .map_err(|_| MediaError::Task)?
    }

    /// 检查一个目录白名单内的文件名是否存在且为 root 内的普通文件。
    ///
    /// 目录或文件名不合法返回错误；不存在、非普通文件或符号链接逃逸返回 `false`。
    pub async fn exists(&self, directory: &str, filename: &str) -> Result<bool, MediaError> {
        let directory = MediaDirectory::parse(directory).ok_or(MediaError::InvalidDirectory)?;
        validate_filename(filename)?;
        let root = self.root.clone();
        let filename = filename.to_owned();
        tokio::task::spawn_blocking(move || {
            Ok(resolve_in_root(&root, directory, &filename)?.is_some())
        })
        .await
        .map_err(|_| MediaError::Task)?
    }

    /// 移除一个由本核心保存、且上层已确认**无数据库引用**的孤立文件。
    ///
    /// 只接受合法目录与 `[A-Za-z0-9_.-]+` 文件名，只删除 root 内的单个普通文件，
    /// 不做任何递归或目录扫描；文件已不存在视为成功（幂等）。是否可删由上层判断。
    pub async fn remove_new(&self, image: &StoredImage) -> Result<(), MediaError> {
        self.remove_file(image.directory, &image.filename).await
    }

    /// 移除指定目录中的单个受控文件，并同步清理内存 `RenditionCache` 与磁盘 `.renditions-v1`
    /// 派生缩略图副本（文件已不存在视为成功）。
    ///
    /// 先移除源原图再清理派生缩略图：Cloudflare Worker 的 R2 / 边缘分发副本在每次读取前均会对
    /// 源站执行不缓存的 `HEAD` 鉴权，原图移除后所有分发副本会立即 404，无法被重新读取或再生。
    pub async fn remove_file(
        &self,
        directory: MediaDirectory,
        filename: &str,
    ) -> Result<(), MediaError> {
        validate_filename(filename)?;
        let source_key = format!("{}/{}", directory.as_str(), filename);
        let renditions = self.renditions.clone();
        let source_locks = self.source_locks.clone();
        let rendition_io_lock = self.rendition_io_lock.clone();
        let filename = filename.to_owned();
        let root = self.root.clone();
        tokio::task::spawn_blocking(move || {
            source_locks.with_lock(&source_key, || {
                let _io_guard = rendition_io_lock.lock().map_err(|_| MediaError::Task)?;
                let (evicted_metas, evicted_digests, other_lru_digests) =
                    renditions.evict_source_and_collect_other_digests(&source_key);
                let source_path = resolve_in_root(&root, directory, &filename)?;
                let deletion_paths = super::renditions::rendition_paths_for_source_deletion(
                    &root,
                    &source_key,
                    source_path.as_deref(),
                    &evicted_metas,
                    &evicted_digests,
                    &other_lru_digests,
                );
                if let Some(path) = source_path {
                    match std::fs::remove_file(path) {
                        Ok(()) => {}
                        Err(error) if error.kind() == std::io::ErrorKind::NotFound => {}
                        Err(error) => return Err(MediaError::Io(error)),
                    }
                }
                super::renditions::remove_rendition_paths(&root, &deletion_paths)?;
                Ok(())
            })
        })
        .await
        .map_err(|_| MediaError::Task)??;
        Ok(())
    }

    /// 列出白名单目录中符合安全前缀的全部普通图片文件名（用于清除某用户的历史与当前头像）。
    pub async fn list_files_with_prefix(
        &self,
        directory: MediaDirectory,
        prefix: &str,
    ) -> Result<Vec<String>, MediaError> {
        validate_prefix(prefix)?;
        let prefix = prefix.to_owned();
        let root = self.root.clone();
        tokio::task::spawn_blocking(move || {
            let dir_path = root.join(directory.as_str());
            let dir_meta = match std::fs::symlink_metadata(&dir_path) {
                Ok(meta) => meta,
                Err(error) if error.kind() == ErrorKind::NotFound => return Ok(Vec::new()),
                Err(error) => return Err(MediaError::Io(error)),
            };
            if dir_meta.file_type().is_symlink() || !dir_meta.is_dir() {
                return Ok(Vec::new());
            }
            let canonical_dir = std::fs::canonicalize(&dir_path).map_err(MediaError::Io)?;
            if !canonical_dir.starts_with(&root) {
                return Ok(Vec::new());
            }
            let mut matched = Vec::new();
            for entry in std::fs::read_dir(&canonical_dir).map_err(MediaError::Io)? {
                let entry = entry.map_err(MediaError::Io)?;
                let Ok(name) = entry.file_name().into_string() else {
                    continue;
                };
                if !name.starts_with(&prefix) || validate_filename(&name).is_err() {
                    continue;
                }
                let Ok(file_type) = entry.file_type() else {
                    continue;
                };
                if file_type.is_symlink() || !file_type.is_file() {
                    continue;
                }
                matched.push(name);
            }
            matched.sort();
            Ok(matched)
        })
        .await
        .map_err(|_| MediaError::Task)?
    }

    /// 按内部 `/uploads/{directory}/{filename}` 引用移除未被引用的本地文件及其派生缩略图。
    /// 非受控或无法解析的 URL 视为无操作，绝不访问上传根目录之外的路径。
    pub async fn remove_url(&self, url: &str) -> Result<(), MediaError> {
        let Some((directory, filename)) = parse_media_url(url) else {
            return Ok(());
        };
        self.remove_file(directory, filename).await
    }
}

/// 校验服务端提供的文件名前缀：非空、长度有界、仅 ASCII 字母数字与 `-`。
fn validate_prefix(prefix: &str) -> Result<(), MediaError> {
    if prefix.is_empty() || prefix.len() > 100 {
        return Err(MediaError::InvalidPrefix);
    }
    if !prefix
        .bytes()
        .all(|b| b.is_ascii_alphanumeric() || b == b'-')
    {
        return Err(MediaError::InvalidPrefix);
    }
    Ok(())
}

/// 校验文件名：非空、非 `.`/`..`、仅 `[A-Za-z0-9_.-]`、后缀在图片白名单内。
///
/// 该字符集天然排除 `/`、`\`、`:`、`%`（含百分号编码穿越）与空白；绝对路径与
/// Windows 盘符同样因含分隔符/冒号被拒。
pub(super) fn validate_filename(filename: &str) -> Result<(), MediaError> {
    if filename.is_empty() || filename == "." || filename == ".." {
        return Err(MediaError::InvalidName);
    }
    if filename.len() > MAX_FILENAME_LEN {
        return Err(MediaError::InvalidName);
    }
    if !filename
        .bytes()
        .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'_' | b'.' | b'-'))
    {
        return Err(MediaError::InvalidName);
    }
    if content_type(filename).is_none() {
        return Err(MediaError::InvalidName);
    }
    Ok(())
}

/// 按扩展名（大小写不敏感，兼容历史大写后缀）映射 MIME。
fn content_type(filename: &str) -> Option<&'static str> {
    let (_, extension) = filename.rsplit_once('.')?;
    match extension.to_ascii_lowercase().as_str() {
        "jpg" | "jpeg" => Some("image/jpeg"),
        "png" => Some("image/png"),
        "gif" => Some("image/gif"),
        "webp" => Some("image/webp"),
        _ => None,
    }
}

/// 解析对外媒体 URL：仅接受 `/uploads/{avatars|markers}/{合法文件名}`。
///
/// 目录不在白名单、文件名含路径分隔符/穿越片段/不在图片后缀白名单时返回 `None`。
/// 供业务层在打开文件或信任存储值前，先做与存储核心一致的安全校验。
pub fn parse_media_url(url: &str) -> Option<(MediaDirectory, &str)> {
    let rest = url.strip_prefix("/uploads/")?;
    let (directory, filename) = rest.split_once('/')?;
    let directory = MediaDirectory::parse(directory)?;
    validate_filename(filename).ok()?;
    Some((directory, filename))
}

/// 解析 root 内的普通文件路径。
///
/// 不合法（越界、符号链接、非普通文件、缺失）返回 `Ok(None)`；目录/文件名校验
/// 由调用方在进入阻塞任务前完成。canonical 结果必须仍在 canonical root 内。
pub(super) fn resolve_in_root(
    root: &Path,
    directory: MediaDirectory,
    filename: &str,
) -> Result<Option<PathBuf>, MediaError> {
    let candidate = root.join(directory.as_str()).join(filename);
    let metadata = match std::fs::symlink_metadata(&candidate) {
        Ok(metadata) => metadata,
        Err(error) if error.kind() == ErrorKind::NotFound => return Ok(None),
        Err(error) => return Err(MediaError::Io(error)),
    };
    // 最终项为符号链接或非普通文件：拒绝（不跟随、不泄露存在性）。
    if metadata.file_type().is_symlink() || !metadata.is_file() {
        return Ok(None);
    }
    // canonicalize 会解析中间目录的符号链接/reparse；越出 root 一律拒绝。
    // 只记录结论，不记录用户提供的原始路径。
    let canonical = std::fs::canonicalize(&candidate).map_err(MediaError::Io)?;
    if !canonical.starts_with(root) {
        tracing::debug!(target: "lycoris_backend::media", "拒绝越出上传根目录的路径");
        return Ok(None);
    }
    Ok(Some(canonical))
}

/// 确保并返回白名单子目录的 canonical 路径，且该路径位于 root 内。
fn ensure_subdirectory(root: &Path, directory: MediaDirectory) -> Result<PathBuf, MediaError> {
    let directory_path = root.join(directory.as_str());
    std::fs::create_dir_all(&directory_path)?;
    let canonical = std::fs::canonicalize(&directory_path)?;
    if !canonical.starts_with(root) {
        return Err(MediaError::Io(std::io::Error::new(
            ErrorKind::PermissionDenied,
            "上传子目录越出根目录",
        )));
    }
    Ok(canonical)
}

/// 解码校验并重编码，返回新文件字节与扩展名。
///
/// 先按魔数判格式 → 只读头部尺寸并做边界检查 → 再设解码内存上限 → 只解首帧 →
/// 复核尺寸 → 按 alpha 重编码为 PNG/JPEG。全程不复制源元数据。
fn process_and_store(
    root: &Path,
    directory: MediaDirectory,
    prefix: &str,
    bytes: Vec<u8>,
) -> Result<StoredImage, MediaError> {
    let (data, extension) = decode_and_reencode(&bytes)?;
    let directory_path = ensure_subdirectory(root, directory)?;
    let filename = format!("{prefix}-{}.{extension}", uuid::Uuid::new_v4());
    let final_path = directory_path.join(&filename);
    write_atomically(&directory_path, &final_path, &data)?;
    Ok(StoredImage::new(directory, filename))
}

/// 校验并重编码；不触盘，便于在测试中直接验证边界。
fn decode_and_reencode(bytes: &[u8]) -> Result<(Vec<u8>, &'static str), MediaError> {
    decode_and_reencode_with_budget(bytes, DECODE_MAX_ALLOC_BYTES)
}

fn decode_and_reencode_with_budget(
    bytes: &[u8],
    max_alloc: u64,
) -> Result<(Vec<u8>, &'static str), MediaError> {
    // 1) 只读头部尺寸。`with_guessed_format` 依据魔数判格式，忽略扩展名/Content-Type。
    let header = ImageReader::new(Cursor::new(bytes))
        .with_guessed_format()
        .map_err(|_| MediaError::Decode)?;
    let format = header.format().ok_or(MediaError::UnsupportedFormat)?;
    if !is_allowed_format(format) {
        return Err(MediaError::UnsupportedFormat);
    }
    let (width, height) = header.into_dimensions().map_err(|_| MediaError::Decode)?;
    if !dimensions_within_limits(width, height) {
        return Err(MediaError::Dimensions);
    }

    // 2) 配置内存与边长上限后只解首帧，并读取 EXIF Orientation 旋正像素，
    // 避免剥离元数据后手机竖拍照片被永久存成侧躺或倒置。
    let mut decode_reader = ImageReader::new(Cursor::new(bytes))
        .with_guessed_format()
        .map_err(|_| MediaError::Decode)?;
    let mut limits = Limits::no_limits();
    limits.max_image_width = Some(MAX_DIMENSION);
    limits.max_image_height = Some(MAX_DIMENSION);
    limits.max_alloc = Some(max_alloc);
    decode_reader.limits(limits.clone());
    let mut decoder = decode_reader
        .into_decoder()
        .map_err(|_| MediaError::Decode)?;
    // into_decoder() does not reserve DynamicImage's output buffer as decode() does.
    limits
        .reserve(decoder.total_bytes())
        .map_err(|_| MediaError::Decode)?;
    decoder.set_limits(limits).map_err(|_| MediaError::Decode)?;
    let orientation = decoder
        .orientation()
        .unwrap_or(image::metadata::Orientation::NoTransforms);
    let mut decoded = image::DynamicImage::from_decoder(decoder).map_err(|_| MediaError::Decode)?;
    decoded.apply_orientation(orientation);

    // 3) 真正解码并旋正后复核维度，防止头部与实际不一致的构造文件。
    if !dimensions_within_limits(decoded.width(), decoded.height()) {
        return Err(MediaError::Dimensions);
    }

    // 4) 有 alpha 存 PNG，否则存 JPEG；to_rgba8/to_rgb8 统一为 8 位并剥离调色板/16 位。
    let alpha = decoded.color().has_alpha();
    let mut output = Vec::new();
    let extension = if alpha {
        let rgba = decoded.to_rgba8();
        let (width, height) = rgba.dimensions();
        PngEncoder::new(&mut output)
            .write_image(rgba.as_raw(), width, height, ExtendedColorType::Rgba8)
            .map_err(|_| MediaError::Encode)?;
        "png"
    } else {
        let rgb = decoded.to_rgb8();
        let (width, height) = rgb.dimensions();
        JpegEncoder::new_with_quality(&mut output, JPEG_QUALITY)
            .write_image(rgb.as_raw(), width, height, ExtendedColorType::Rgb8)
            .map_err(|_| MediaError::Encode)?;
        "jpg"
    };
    Ok((output, extension))
}

fn is_allowed_format(format: ImageFormat) -> bool {
    matches!(
        format,
        ImageFormat::Jpeg | ImageFormat::Png | ImageFormat::Gif | ImageFormat::WebP
    )
}

fn dimensions_within_limits(width: u32, height: u32) -> bool {
    width >= 1
        && height >= 1
        && width <= MAX_DIMENSION
        && height <= MAX_DIMENSION
        && u64::from(width) * u64::from(height) <= MAX_PIXELS
}

/// 同目录临时文件写完并刷盘后，原子且不覆盖已有文件地落到最终名。
///
/// 数据先 `sync_all`，再用 `persist_noclobber` 落到最终名（已存在同名文件则失败，
/// 不覆盖）；Unix 上随后尽力 `sync` 父目录，使新目录项在 PG 提交引用前尽可能持久。
/// Windows 无目录 fsync，依赖已落盘数据文件 + `persist_noclobber`，全程不使用 `unsafe`。
fn write_atomically(directory: &Path, final_path: &Path, data: &[u8]) -> Result<(), MediaError> {
    let mut temp = tempfile::Builder::new()
        .prefix(".tmp-")
        .tempfile_in(directory)?;
    temp.write_all(data)?;
    temp.flush()?;
    temp.as_file().sync_all()?;
    temp.persist_noclobber(final_path)
        .map_err(|error| MediaError::Io(error.error))?;
    #[cfg(unix)]
    {
        // 目录 fsync 在部分文件系统会返回错误，属于尽力而为，不影响已落盘文件。
        if let Ok(dir) = std::fs::File::open(directory) {
            let _ = dir.sync_all();
        }
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn upload_rejects_decoded_output_over_budget() {
        // A valid 128 KiB RGBA16 image exercises the same limit as a large upload,
        // without allocating a production-size decoded buffer in the regression test.
        let mut png = Vec::new();
        PngEncoder::new(&mut png)
            .write_image(&vec![0; 128 * 128 * 8], 128, 128, ExtendedColorType::Rgba16)
            .unwrap();
        assert!(matches!(
            decode_and_reencode_with_budget(&png, 64 * 1024),
            Err(MediaError::Decode)
        ));
        let (encoded, extension) = decode_and_reencode(&png).unwrap();
        let decoded = image::load_from_memory(&encoded).unwrap();
        assert_eq!(extension, "png");
        assert_eq!((decoded.width(), decoded.height()), (128, 128));
        assert_eq!(decoded.color(), image::ColorType::Rgba8);
    }

    #[test]
    fn filename_rules_enforce_charset_and_extension() {
        for ok in [
            "avatar-1234.png",
            "marker.jpeg",
            "a.b.c.webp",
            "A_1-2.GIF",
            ".png",
        ] {
            assert!(validate_filename(ok).is_ok(), "{ok} 应合法");
        }
        for bad in [
            "",
            ".",
            "..",
            "../secret.png",
            "a/b.png",
            "a\\b.png",
            "C:\\x.png",
            "/etc/passwd",
            "a:b.png",
            "%2e%2e%2fsecret.png",
            "a b.png",
            "image.svg",
            "no_extension",
            "trailing.",
        ] {
            assert!(validate_filename(bad).is_err(), "{bad} 应被拒绝");
        }
    }

    #[test]
    fn mime_mapping_is_case_insensitive() {
        assert_eq!(content_type("a.JPG"), Some("image/jpeg"));
        assert_eq!(content_type("a.JPEG"), Some("image/jpeg"));
        assert_eq!(content_type("a.PNG"), Some("image/png"));
        assert_eq!(content_type("a.gif"), Some("image/gif"));
        assert_eq!(content_type("a.WebP"), Some("image/webp"));
        assert_eq!(content_type("a.bmp"), None);
    }

    #[test]
    fn prefix_rejects_paths_and_empty() {
        assert!(validate_prefix("avatar").is_ok());
        assert!(validate_prefix("marker-1A").is_ok());
        for bad in ["", "a/b", "a\\b", "..", "a.png", "a b", "头像"] {
            assert!(validate_prefix(bad).is_err(), "{bad} 应被拒绝");
        }
    }

    #[test]
    fn read_limit_is_above_upload_limit_to_keep_history_visible() {
        // 历史存在的 >5 MiB 媒体必须可读，而不是被当成 404。
        assert!(MAX_READ_BYTES > MAX_UPLOAD_BYTES as u64);
    }

    #[test]
    fn new_rejects_zero_concurrency() {
        let dir = tempfile::tempdir().expect("创建临时目录失败");
        assert!(matches!(
            ImageStore::new(dir.path(), 0),
            Err(MediaError::InvalidConcurrency)
        ));
        assert!(ImageStore::new(dir.path(), 1).is_ok());
    }

    #[test]
    fn dimensions_limits_are_strict() {
        assert!(dimensions_within_limits(1, 1));
        assert!(dimensions_within_limits(5000, 5000));
        assert!(!dimensions_within_limits(0, 10));
        assert!(!dimensions_within_limits(10, 0));
        assert!(!dimensions_within_limits(10001, 1));
        assert!(!dimensions_within_limits(1, 10001));
        // 6000 * 5000 = 30M > 25M，即便两边都 <= 10000 也应拒绝。
        assert!(!dimensions_within_limits(6000, 5000));
    }

    #[test]
    fn atomic_write_does_not_overwrite_existing_file() {
        let dir = tempfile::tempdir().expect("创建临时目录失败");
        let final_path = dir.path().join("avatar-dup.png");
        std::fs::write(&final_path, b"existing").expect("预置文件失败");

        let error = write_atomically(dir.path(), &final_path, b"replacement").unwrap_err();
        assert!(matches!(error, MediaError::Io(_)), "覆盖已有名必须失败");
        assert_eq!(
            std::fs::read(&final_path).expect("读取预置文件失败"),
            b"existing",
            "已有文件不得被覆盖"
        );

        let fresh = dir.path().join("avatar-new.png");
        write_atomically(dir.path(), &fresh, b"data").expect("新名应能落盘");
        assert_eq!(std::fs::read(&fresh).unwrap(), b"data");
    }

    #[tokio::test]
    async fn busy_when_no_permit_and_permit_returned_after_task() {
        let dir = tempfile::tempdir().expect("创建临时目录失败");
        let store = ImageStore::new(dir.path(), 1).expect("构造 ImageStore 失败");
        assert_eq!(store.permits.available_permits(), 1);

        // 占住唯一许可，保存必须立即繁忙，且不会落盘。
        let held = store.permits.clone().try_acquire_owned().unwrap();
        assert_eq!(store.permits.available_permits(), 0);
        let busy = store
            .save(MediaDirectory::Avatars, "avatar", vec![0u8; 16])
            .await;
        assert!(matches!(busy, Err(MediaError::Busy)));
        assert!(busy.unwrap_err().is_busy());

        // 释放后许可归还；无效图片会在阻塞任务中失败，但许可必须随任务结束归还。
        drop(held);
        assert_eq!(store.permits.available_permits(), 1);
        let invalid = store
            .save(MediaDirectory::Avatars, "avatar", vec![0u8; 16])
            .await;
        assert!(matches!(invalid, Err(MediaError::UnsupportedFormat)));
        assert_eq!(
            store.permits.available_permits(),
            1,
            "阻塞任务结束后许可必须归还"
        );
    }

    #[tokio::test]
    async fn cold_restart_disk_index_and_original_hash_do_not_contend_with_decode_permit() {
        use super::super::renditions::ImageVariant;

        let dir = tempfile::tempdir().expect("创建临时目录失败");
        let input = {
            let image = image::RgbImage::from_fn(96, 64, |x, y| {
                image::Rgb([(x * 2) as u8, (y * 3) as u8, 100])
            });
            let mut output = Vec::new();
            image::codecs::jpeg::JpegEncoder::new_with_quality(&mut output, 85)
                .write_image(image.as_raw(), 96, 64, ExtendedColorType::Rgb8)
                .unwrap();
            output
        };

        let store1 = ImageStore::new(dir.path(), 1).expect("构造 ImageStore 失败");
        let saved = store1
            .save(MediaDirectory::Markers, "restart", input.clone())
            .await
            .unwrap();
        let saved_fresh_orig = store1
            .save(MediaDirectory::Markers, "fresh", input)
            .await
            .unwrap();

        // Warm all 3 variants in store1, then drop store1 to simulate a server restart.
        let mut warmed_keys = Vec::new();
        for variant in [
            ImageVariant::Original,
            ImageVariant::Thumb,
            ImageVariant::Detail,
        ] {
            let opened = store1.open("markers", &saved.filename).await.unwrap();
            let prepared = store1
                .prepare(opened, "markers", &saved.filename, variant)
                .await
                .unwrap();
            warmed_keys.push((variant, prepared.object_key));
        }
        drop(store1);

        // Fresh store with cold in-memory LRU and zero available decode permits.
        let store2 = ImageStore::new(dir.path(), 1).expect("重建 ImageStore 失败");
        let _held_decode = store2
            .rendition_permits
            .clone()
            .try_acquire_owned()
            .unwrap();
        assert_eq!(store2.rendition_permits.available_permits(), 0);

        // Every previously warmed variant must hit the persistent disk index immediately
        // without acquiring `rendition_permits` or timing out with Busy.
        for (variant, expected_key) in warmed_keys {
            let opened = store2.open("markers", &saved.filename).await.unwrap();
            let prepared = store2
                .prepare(opened, "markers", &saved.filename, variant)
                .await
                .expect("冷启动命中磁盘索引不应受缩略图解码许可阻塞");
            assert_eq!(prepared.object_key, expected_key);
        }

        // Even a brand-new cold Original must succeed while decode permits are saturated.
        let opened_fresh = store2
            .open("markers", &saved_fresh_orig.filename)
            .await
            .unwrap();
        let prepared_fresh = store2
            .prepare(
                opened_fresh,
                "markers",
                &saved_fresh_orig.filename,
                ImageVariant::Original,
            )
            .await
            .expect("冷原图流式哈希不应被缩略图解码许可阻塞");
        assert!(prepared_fresh.object_key.starts_with("media/v1/"));
    }

    #[tokio::test]
    async fn concurrent_delete_during_inflight_prepare_does_not_recreate_artifacts() {
        use super::super::renditions::ImageVariant;
        use std::sync::mpsc;

        let dir = tempfile::tempdir().expect("创建临时目录失败");
        let store = ImageStore::new(dir.path(), 1).expect("构造 ImageStore 失败");
        let input = {
            let image = image::RgbImage::from_fn(120, 80, |x, y| {
                image::Rgb([(x * 2) as u8, (y * 3) as u8, 42])
            });
            let mut output = Vec::new();
            image::codecs::jpeg::JpegEncoder::new_with_quality(&mut output, 85)
                .write_image(image.as_raw(), 120, 80, ExtendedColorType::Rgb8)
                .unwrap();
            output
        };
        let saved = store
            .save(MediaDirectory::Markers, "race", input)
            .await
            .unwrap();

        let (entered_tx, entered_rx) = mpsc::channel::<()>();
        let (release_tx, release_rx) = mpsc::channel::<()>();
        let entered_tx = std::sync::Mutex::new(Some(entered_tx));
        let release_rx = std::sync::Mutex::new(release_rx);
        *store.before_publish_hook.lock().unwrap() = Some(Arc::new(move || {
            if let Some(tx) = entered_tx.lock().unwrap().take() {
                let _ = tx.send(());
            }
            let _ = release_rx.lock().unwrap().recv();
        }));

        let store_for_prepare = store.clone();
        let filename_for_prepare = saved.filename.clone();
        let prepare_task = tokio::spawn(async move {
            let opened = store_for_prepare
                .open("markers", &filename_for_prepare)
                .await
                .unwrap();
            store_for_prepare
                .prepare(
                    opened,
                    "markers",
                    &filename_for_prepare,
                    ImageVariant::Thumb,
                )
                .await
        });

        // Wait until `prepare` has finished decoding and is paused right before publication.
        tokio::task::spawn_blocking(move || entered_rx.recv().unwrap())
            .await
            .unwrap();

        // Delete completes while `prepare` is in flight.
        store
            .remove_file(MediaDirectory::Markers, &saved.filename)
            .await
            .unwrap();
        assert!(!dir.path().join("markers").join(&saved.filename).exists());

        // Resume `prepare`; revalidation under `source_lock` must abort without publishing.
        release_tx.send(()).unwrap();
        let outcome = prepare_task.await.unwrap();
        assert!(
            matches!(outcome, Err(MediaError::NotFound)),
            "删除后正在进行的 prepare 必须返回 NotFound，而非复活磁盘或缓存副本"
        );

        let renditions_dir = dir.path().join(".renditions-v1");
        if renditions_dir.exists() {
            let entries: Vec<_> = std::fs::read_dir(&renditions_dir)
                .unwrap()
                .flatten()
                .map(|entry| entry.file_name())
                .collect();
            assert!(
                entries.is_empty(),
                "删除后不得在 .renditions-v1 留下任何缩略图或索引，残留: {entries:?}"
            );
        }
        let source_key = format!("markers/{}", saved.filename);
        assert!(
            !store.renditions.has_source(&source_key),
            "删除后不得向内存 LRU 写入已删源图的缓存项"
        );
        assert_eq!(store.source_locks.len(), 0, "任务结束后不得残留源锁");
    }

    fn test_jpeg(width: u32, height: u32, blue: u8) -> Vec<u8> {
        let image = image::RgbImage::from_fn(width, height, |x, y| {
            image::Rgb([(x * 2) as u8, (y * 3) as u8, blue])
        });
        let mut output = Vec::new();
        image::codecs::jpeg::JpegEncoder::new_with_quality(&mut output, 85)
            .write_image(image.as_raw(), width, height, ExtendedColorType::Rgb8)
            .unwrap();
        output
    }

    #[tokio::test]
    async fn index_persist_failure_leaves_no_undeletable_blob_across_replacement_and_restart() {
        use super::super::renditions::ImageVariant;
        use std::sync::atomic::Ordering;

        let dir = tempfile::tempdir().expect("创建临时目录失败");
        let store1 = ImageStore::new(dir.path(), 1).expect("构造 ImageStore 失败");
        let saved = store1
            .save(MediaDirectory::Markers, "idxfail", test_jpeg(100, 80, 10))
            .await
            .unwrap();

        // 1) Injected index write failure aborts before writing any blob.
        store1.fail_index_persist.store(true, Ordering::SeqCst);
        let failed = store1
            .prepare(
                store1.open("markers", &saved.filename).await.unwrap(),
                "markers",
                &saved.filename,
                ImageVariant::Thumb,
            )
            .await;
        assert!(failed.is_err(), "索引持久化失败时不得发布未登记缩略图");
        let renditions_dir = dir.path().join(".renditions-v1");
        if renditions_dir.exists() {
            let entries: Vec<_> = std::fs::read_dir(&renditions_dir)
                .unwrap()
                .flatten()
                .collect();
            assert!(
                entries.is_empty(),
                "索引落盘失败后不得遗留孤立缩略图块: {entries:?}"
            );
        }

        // 2) Warm generation A normally, replace source with B, fail index write for B,
        // then restart and delete: all artifacts must be completely removed.
        store1.fail_index_persist.store(false, Ordering::SeqCst);
        store1
            .prepare(
                store1.open("markers", &saved.filename).await.unwrap(),
                "markers",
                &saved.filename,
                ImageVariant::Thumb,
            )
            .await
            .unwrap();

        std::fs::write(
            dir.path().join("markers").join(&saved.filename),
            test_jpeg(140, 90, 200),
        )
        .unwrap();
        store1.fail_index_persist.store(true, Ordering::SeqCst);
        assert!(
            store1
                .prepare(
                    store1.open("markers", &saved.filename).await.unwrap(),
                    "markers",
                    &saved.filename,
                    ImageVariant::Thumb,
                )
                .await
                .is_err()
        );
        drop(store1);

        let store2 = ImageStore::new(dir.path(), 1).expect("重建 ImageStore 失败");
        store2
            .remove_file(MediaDirectory::Markers, &saved.filename)
            .await
            .unwrap();
        let remaining: Vec<_> = std::fs::read_dir(&renditions_dir)
            .unwrap()
            .flatten()
            .map(|entry| entry.file_name())
            .collect();
        assert!(
            remaining.is_empty(),
            "替换并重启后删除原图不得残留历代或未登记缩略图，残留: {remaining:?}"
        );
    }

    #[tokio::test]
    async fn shared_rendition_blob_survives_concurrent_and_sequential_delete_of_other_source() {
        use super::super::renditions::ImageVariant;
        use std::sync::mpsc;

        let dir = tempfile::tempdir().expect("创建临时目录失败");
        let store = ImageStore::new(dir.path(), 2).expect("构造 ImageStore 失败");
        let identical = test_jpeg(160, 120, 77);
        let source_a = store
            .save(MediaDirectory::Markers, "shared-a", identical.clone())
            .await
            .unwrap();
        let source_b = store
            .save(MediaDirectory::Markers, "shared-b", identical.clone())
            .await
            .unwrap();

        // Warm A so shared blob exists on disk.
        let prep_a = store
            .prepare(
                store.open("markers", &source_a.filename).await.unwrap(),
                "markers",
                &source_a.filename,
                ImageVariant::Thumb,
            )
            .await
            .unwrap();
        let shared_digest = prep_a.digest.clone();
        let blob_path = dir.path().join(".renditions-v1").join(&shared_digest);
        assert!(blob_path.is_file());

        // Concurrently publish B while deleting A: B must succeed without NotFound and retain the blob.
        let (entered_tx, entered_rx) = mpsc::channel::<()>();
        let (release_tx, release_rx) = mpsc::channel::<()>();
        let entered_tx = std::sync::Mutex::new(Some(entered_tx));
        let release_rx = std::sync::Mutex::new(release_rx);
        *store.before_publish_hook.lock().unwrap() = Some(Arc::new(move || {
            if let Some(tx) = entered_tx.lock().unwrap().take() {
                let _ = tx.send(());
            }
            let _ = release_rx.lock().unwrap().recv();
        }));

        let store_b = store.clone();
        let b_name = source_b.filename.clone();
        let task_b = tokio::spawn(async move {
            let opened = store_b.open("markers", &b_name).await.unwrap();
            store_b
                .prepare(opened, "markers", &b_name, ImageVariant::Thumb)
                .await
        });

        tokio::task::spawn_blocking(move || entered_rx.recv().unwrap())
            .await
            .unwrap();

        let store_del = store.clone();
        let a_name = source_a.filename.clone();
        let task_del_a = tokio::spawn(async move {
            store_del
                .remove_file(MediaDirectory::Markers, &a_name)
                .await
        });

        // Release B so publish(B) and remove_file(A) race on the shared blob digest.
        release_tx.send(()).unwrap();
        let (res_b, res_del_a) = tokio::join!(task_b, task_del_a);
        res_del_a.unwrap().unwrap();
        let prep_b = res_b
            .unwrap()
            .expect("并发删除同内容另一源文件时，当前源发布缩略图不得返回 NotFound");
        assert_eq!(prep_b.digest, shared_digest);
        assert!(blob_path.is_file(), "B 仍引用共享缩略图块时不得被 A 删除");

        *store.before_publish_hook.lock().unwrap() = None;

        // Sequential delete of a third identical source C must also preserve the blob for B.
        let source_c = store
            .save(MediaDirectory::Markers, "shared-c", identical)
            .await
            .unwrap();
        let prep_c = store
            .prepare(
                store.open("markers", &source_c.filename).await.unwrap(),
                "markers",
                &source_c.filename,
                ImageVariant::Thumb,
            )
            .await
            .unwrap();
        assert_eq!(prep_c.digest, shared_digest);
        store
            .remove_file(MediaDirectory::Markers, &source_c.filename)
            .await
            .unwrap();
        assert!(
            blob_path.is_file(),
            "顺序删除 C 时因 B 仍有 .meta 引用，共享缩略图块必须保留"
        );
        drop(store);

        // Cold store still serves B from disk index, then deleting B removes the final blob.
        let cold = ImageStore::new(dir.path(), 1).expect("重建 ImageStore 失败");
        let prep_b_cold = cold
            .prepare(
                cold.open("markers", &source_b.filename).await.unwrap(),
                "markers",
                &source_b.filename,
                ImageVariant::Thumb,
            )
            .await
            .unwrap();
        assert_eq!(prep_b_cold.digest, shared_digest);

        cold.remove_file(MediaDirectory::Markers, &source_b.filename)
            .await
            .unwrap();
        let remaining: Vec<_> = std::fs::read_dir(dir.path().join(".renditions-v1"))
            .unwrap()
            .flatten()
            .map(|entry| entry.file_name())
            .collect();
        assert!(
            remaining.is_empty(),
            "最后一个引用者 B 删除后，共享缩略图与所有索引必须彻底清空，残留: {remaining:?}"
        );
        assert_eq!(cold.source_locks.len(), 0);
    }

    #[tokio::test]
    async fn source_locks_pruned_on_early_exits_and_cancellation() {
        use super::super::renditions::ImageVariant;

        let dir = tempfile::tempdir().expect("创建临时目录失败");
        let store = ImageStore::new(dir.path(), 1).expect("构造 ImageStore 失败");
        let saved = store
            .save(MediaDirectory::Markers, "lockleak", test_jpeg(64, 64, 33))
            .await
            .unwrap();

        // 1) Failed revalidation during disk lookup (source deleted after `open`) must prune lock.
        let opened_for_reval = store.open("markers", &saved.filename).await.unwrap();
        std::fs::remove_file(dir.path().join("markers").join(&saved.filename)).unwrap();
        let reval_err = store
            .prepare(
                opened_for_reval,
                "markers",
                &saved.filename,
                ImageVariant::Thumb,
            )
            .await;
        assert!(matches!(reval_err, Err(MediaError::NotFound)));
        assert_eq!(
            store.source_locks.len(),
            0,
            "revalidation 失败后不得残留源锁"
        );

        // 2) Disk miss followed by async cancellation while waiting for decode permit must prune lock.
        let saved2 = store
            .save(MediaDirectory::Markers, "lockcancel", test_jpeg(64, 64, 44))
            .await
            .unwrap();
        let held_permit = store.rendition_permits.clone().try_acquire_owned().unwrap();
        let store_cancel = store.clone();
        let name_cancel = saved2.filename.clone();
        let handle = tokio::spawn(async move {
            let opened = store_cancel.open("markers", &name_cancel).await.unwrap();
            let _ = store_cancel
                .prepare(opened, "markers", &name_cancel, ImageVariant::Thumb)
                .await;
        });
        tokio::time::sleep(std::time::Duration::from_millis(50)).await;
        handle.abort();
        let _ = handle.await;
        drop(held_permit);
        assert_eq!(
            store.source_locks.len(),
            0,
            "磁盘未命中后取消任务不得残留源锁"
        );

        // 3) Disk miss followed by permit failure (Busy) must prune lock.
        store.rendition_permits.close();
        let busy = store
            .prepare(
                store.open("markers", &saved2.filename).await.unwrap(),
                "markers",
                &saved2.filename,
                ImageVariant::Thumb,
            )
            .await;
        assert!(matches!(busy, Err(MediaError::Busy)));
        assert_eq!(store.source_locks.len(), 0, "permit 失败后不得残留源锁");
    }

    #[tokio::test]
    async fn stale_memory_hit_does_not_delete_fresh_index_after_concurrent_regeneration() {
        use super::super::renditions::ImageVariant;
        use std::sync::mpsc;

        let dir = tempfile::tempdir().expect("创建临时目录失败");
        let store = ImageStore::new(dir.path(), 1).expect("构造 ImageStore 失败");
        let saved = store
            .save(
                MediaDirectory::Markers,
                "stalerace",
                test_jpeg(180, 120, 88),
            )
            .await
            .unwrap();

        let warmed = store
            .prepare(
                store.open("markers", &saved.filename).await.unwrap(),
                "markers",
                &saved.filename,
                ImageVariant::Thumb,
            )
            .await
            .unwrap();
        let renditions_dir = dir.path().join(".renditions-v1");
        let blob_path = renditions_dir.join(&warmed.digest);
        assert!(blob_path.is_file());

        // Prune the rendition blob on disk while leaving the LRU entry & `.meta` stale.
        std::fs::remove_file(&blob_path).unwrap();

        // Pause Request 1 right after fast-path stale detection, before serialized cleanup.
        let (entered_tx, entered_rx) = mpsc::channel::<()>();
        let (release_tx, release_rx) = mpsc::channel::<()>();
        let entered_tx = std::sync::Mutex::new(Some(entered_tx));
        let release_rx = std::sync::Mutex::new(release_rx);
        *store.before_stale_cleanup_hook.lock().unwrap() = Some(Arc::new(move || {
            if let Some(tx) = entered_tx.lock().unwrap().take() {
                let _ = tx.send(());
            }
            let _ = release_rx.lock().unwrap().recv();
        }));

        let store1 = store.clone();
        let filename1 = saved.filename.clone();
        let req1 = tokio::spawn(async move {
            let opened = store1.open("markers", &filename1).await.unwrap();
            store1
                .prepare(opened, "markers", &filename1, ImageVariant::Thumb)
                .await
        });

        tokio::task::spawn_blocking(move || entered_rx.recv().unwrap())
            .await
            .unwrap();

        // Clear hook so Request 2 (a concurrent cold/fresh publisher) regenerates the blob & `.meta`.
        *store.before_stale_cleanup_hook.lock().unwrap() = None;
        let publisher = ImageStore::new(dir.path(), 1).expect("构造并发发布 ImageStore 失败");
        let regen = publisher
            .prepare(
                publisher.open("markers", &saved.filename).await.unwrap(),
                "markers",
                &saved.filename,
                ImageVariant::Thumb,
            )
            .await
            .unwrap();
        assert_eq!(regen.digest, warmed.digest);
        assert!(blob_path.is_file());

        // Close Request 1's decode permit pool before resuming: if Request 1 mistakenly treated
        // the regenerated entry as stale or deleted the fresh `.meta`, it would hit Busy or lose
        // the `.meta` index! Instead it must re-check under lock and serve Ready with `.meta` intact.
        store.rendition_permits.close();
        release_tx.send(()).unwrap();
        let res1 = req1
            .await
            .unwrap()
            .expect("并发重建后，挂起的过期内存命中应复用新缩略图而不删除新索引");
        assert_eq!(res1.digest, warmed.digest);

        let meta_count = std::fs::read_dir(&renditions_dir)
            .unwrap()
            .flatten()
            .filter(|e| e.file_name().to_string_lossy().ends_with(".meta"))
            .count();
        assert_eq!(meta_count, 1, "并发重建后的持久 .meta 索引必须完好保留");

        // Replace source, restart, and delete: both the regenerated blob & `.meta` must be removed.
        std::fs::write(
            dir.path().join("markers").join(&saved.filename),
            test_jpeg(200, 140, 123),
        )
        .unwrap();
        drop(publisher);
        drop(store);
        let cold = ImageStore::new(dir.path(), 1).expect("重建 ImageStore 失败");
        cold.remove_file(MediaDirectory::Markers, &saved.filename)
            .await
            .unwrap();
        let remaining: Vec<_> = std::fs::read_dir(&renditions_dir)
            .unwrap()
            .flatten()
            .map(|entry| entry.file_name())
            .collect();
        assert!(
            remaining.is_empty(),
            "替换重启后删除原图不得残留任何未登记缩略图或索引，残留: {remaining:?}"
        );
    }
}
