//! Private byte views: native CoW clones where supported, otherwise reliable
//! copies. No writable hard links, shared mutable inode, or execution fallback.
use crate::source_error::SourceError;
use std::{fs, io, path::Path};

pub(crate) mod sparse;

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) enum CopyKind {
    Clone,
    Bytes,
}

pub(crate) fn copy(source: &Path, destination: &Path) -> Result<CopyKind, SourceError> {
    copy_with_clone(source, destination, clone)
}

fn copy_with_clone(
    source: &Path,
    destination: &Path,
    clone_file: impl FnOnce(&Path, &Path) -> io::Result<()>,
) -> Result<CopyKind, SourceError> {
    if try_clone_with(source, destination, clone_file)? {
        return Ok(CopyKind::Clone);
    }
    copy_new(source, destination)?;
    Ok(CopyKind::Bytes)
}

// Only the operation that created a destination may clean up a partial write.
// A failed source open, for example, says nothing about who owns the target.
fn write_new(
    destination: &Path,
    write: impl FnOnce(&mut fs::File) -> io::Result<()>,
) -> io::Result<()> {
    let mut options = fs::OpenOptions::new();
    options.create_new(true).write(true);
    #[cfg(windows)]
    {
        use std::os::windows::fs::OpenOptionsExt;
        // Allow readers, not replacement or another writer during the clone.
        options.read(true).share_mode(1); // FILE_SHARE_READ
    }
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        options.mode(0o600);
    }
    let mut file = options.open(destination)?;
    if let Err(error) = write(&mut file) {
        #[cfg(unix)]
        {
            use std::os::unix::fs::MetadataExt;
            let ours = file.metadata()?;
            let current = fs::symlink_metadata(destination)?;
            if (ours.dev(), ours.ino()) != (current.dev(), current.ino()) {
                return Err(io::ErrorKind::AlreadyExists.into());
            }
        }
        drop(file);
        fs::remove_file(destination)?;
        return Err(error);
    }
    Ok(())
}

#[cfg(windows)]
fn copy_new(source: &Path, destination: &Path) -> Result<(), String> {
    // Preserve alternate streams and native copy behavior, but unlike
    // fs::copy do not replace a concurrent writer after a failed clone.
    let source = crate::path_identity::windows_api_path(source)?;
    let destination = crate::path_identity::windows_api_path(destination)?;
    // SAFETY: both buffers are NUL-terminated and live throughout the call.
    if unsafe { CopyFileW(source.as_ptr(), destination.as_ptr(), 1) } == 0 {
        return Err(io::Error::last_os_error().to_string());
    }
    Ok(())
}

#[cfg(not(windows))]
fn copy_new(source: &Path, destination: &Path) -> Result<(), String> {
    let input = fs::File::open(source).map_err(|e| e.to_string())?;
    write_new(destination, |output| {
        #[cfg(target_os = "macos")]
        {
            use std::os::fd::AsRawFd;
            // Retain resource forks, ACLs and extended attributes on a byte copy.
            let flags = libc::COPYFILE_DATA | libc::COPYFILE_METADATA;
            if unsafe {
                libc::fcopyfile(
                    input.as_raw_fd(),
                    output.as_raw_fd(),
                    std::ptr::null_mut(),
                    flags,
                )
            } != 0
            {
                return Err(io::Error::last_os_error());
            }
            Ok(())
        }
        #[cfg(not(target_os = "macos"))]
        {
            io::copy(&mut &input, output)?;
            output.set_permissions(input.metadata()?.permissions())
        }
    })
    .map_err(|e| e.to_string())
}

/// Try native cloning once per volume pair, then preserve sparse files on
/// volumes without CoW. Bound retained sparse data across the complete view.
pub(crate) struct SeedCopies {
    try_native: bool,
    sparse_budget: u64,
}

impl SeedCopies {
    pub(crate) fn new() -> Self {
        Self {
            try_native: true,
            sparse_budget: sparse::SEED_BUDGET,
        }
    }

    /// Return the estimated new bytes only after an actual private copy.
    pub(crate) fn copy(&mut self, source: &Path, destination: &Path) -> Option<u64> {
        if self.try_native {
            match try_clone(source, destination) {
                // ReFS clones leave at most a single unaligned tail.
                Ok(true) => return Some(64 * 1024),
                Ok(false) => self.try_native = false,
                Err(_) => {} // a single ineligible file need not disable later clones
            }
        }
        let cost = sparse::copy(source, destination, self.sparse_budget).ok()?;
        self.sparse_budget = self.sparse_budget.saturating_sub(cost);
        Some(cost)
    }
}

/// Optional checkout seeds must never consume a second full copy. `false`
/// means no clone was made and the caller should use the Git blob instead.
pub(crate) fn try_clone(source: &Path, destination: &Path) -> Result<bool, SourceError> {
    try_clone_with(source, destination, clone)
}

fn try_clone_with(
    source: &Path,
    destination: &Path,
    clone_file: impl FnOnce(&Path, &Path) -> io::Result<()>,
) -> Result<bool, SourceError> {
    match fs::symlink_metadata(destination) {
        Ok(_) => {
            return Err(SourceError::Failed(format!(
                "Private copy destination already exists: {}",
                destination.display()
            )));
        }
        Err(error) if error.kind() == io::ErrorKind::NotFound => {}
        Err(error) => {
            return Err(SourceError::Failed(format!(
                "Cannot inspect private copy destination {}: {error}",
                destination.display()
            )));
        }
    }
    let metadata = fs::symlink_metadata(source).map_err(|e| e.to_string())?;
    if !metadata.is_file() || is_link(&metadata) {
        return Err("Private copy source must be a regular file".into());
    }
    // Windows block cloning needs at least one 64-KiB aligned extent. Most
    // project/Git files are smaller: do not open, create and delete a failed
    // clone destination before copying the same bytes again.
    #[cfg(windows)]
    if metadata.len() < 65536 {
        return Ok(false);
    }
    match clone_file(source, destination) {
        Ok(()) => {
            #[cfg(target_os = "macos")]
            clear_cloned_immutable_flags(destination, &metadata).map_err(|error| {
                let _ = fs::remove_file(destination);
                format!("Cannot clear cloned file flags on {}: {error}", destination.display())
            })?;
            Ok(true)
        }
        // Native clone operations clean up only their own partial files.
        Err(error) if error.kind() == io::ErrorKind::AlreadyExists => Err(SourceError::Failed(format!(
            "Private copy destination already exists: {}",
            destination.display()
        ))),
        Err(error) if unsupported(&error) => Ok(false),
        // A short read of the block clone's tail means the observed source shrank.
        Err(error) if error.kind() == io::ErrorKind::UnexpectedEof => {
            Err(SourceError::Changed(format!("Native private clone failed: {error}")))
        }
        Err(error) => Err(format!("Native private clone failed: {error}").into()),
    }
}

/// Copy ordinary files into an already prepared workspace. The caller owns
/// Git-aware exclusions; this routine never reads `.gitignore` or follows links.
pub(crate) fn copy_tree(
    source: &Path,
    destination: &Path,
    excluded: impl Fn(&Path) -> bool,
) -> Result<(), SourceError> {
    if !fs::symlink_metadata(source)
        .map_err(|error| error.to_string())?
        .is_dir()
    {
        return Err(SourceError::Failed(format!(
            "Workspace copy source is not a directory: {}",
            source.display()
        )));
    }
    if !fs::symlink_metadata(destination)
        .map_err(|error| error.to_string())?
        .is_dir()
    {
        return Err(SourceError::Failed(format!(
            "Workspace copy destination is not a directory: {}",
            destination.display()
        )));
    }
    let source = source.canonicalize().map_err(|error| error.to_string())?;
    let destination = destination
        .canonicalize()
        .map_err(|error| error.to_string())?;
    if source == destination {
        return Err("Workspace copy source and destination are identical".into());
    }
    copy_directory(&source, &destination, Path::new(""), &excluded)
}

fn copy_directory(
    source: &Path,
    destination: &Path,
    relative: &Path,
    excluded: &impl Fn(&Path) -> bool,
) -> Result<(), SourceError> {
    for item in fs::read_dir(source).map_err(|error| error.to_string())? {
        let item = item.map_err(|error| error.to_string())?;
        let name = item.file_name();
        let child_relative = relative.join(&name);
        if excluded(&child_relative) {
            continue;
        }
        let from = item.path();
        let to = destination.join(&name);
        let metadata = fs::symlink_metadata(&from).map_err(|error| error.to_string())?;
        let kind = metadata.file_type();
        if is_link(&metadata) {
            copy_symlink(&from, &to)?;
        } else if kind.is_dir() {
            match fs::symlink_metadata(&to) {
                Ok(existing) if existing.file_type().is_symlink() || !existing.is_dir() => {
                    return Err(SourceError::Failed(format!(
                        "Ordinary workspace directory collides with {}",
                        to.display()
                    )));
                }
                Ok(_) => {}
                Err(error) if error.kind() == io::ErrorKind::NotFound => {
                    fs::create_dir(&to).map_err(|error| error.to_string())?;
                }
                Err(error) => return Err(error.to_string().into()),
            }
            copy_directory(&from, &to, &child_relative, excluded)?;
            fs::set_permissions(&to, metadata.permissions()).map_err(|error| error.to_string())?;
        } else if kind.is_file() {
            copy(&from, &to)?;
            fs::set_permissions(&to, metadata.permissions()).map_err(|error| error.to_string())?;
        } else {
            return Err(SourceError::Failed(format!(
                "Unsupported special workspace file: {}",
                from.display()
            )));
        }
    }
    Ok(())
}

fn is_link(metadata: &fs::Metadata) -> bool {
    if metadata.file_type().is_symlink() {
        return true;
    }
    #[cfg(windows)]
    {
        use std::os::windows::fs::MetadataExt;
        metadata.file_attributes() & 0x400 != 0
    }
    #[cfg(not(windows))]
    false
}

fn copy_symlink(source: &Path, destination: &Path) -> Result<(), String> {
    let target = fs::read_link(source).map_err(|error| error.to_string())?;
    #[cfg(unix)]
    {
        std::os::unix::fs::symlink(target, destination).map_err(|error| error.to_string())
    }
    #[cfg(windows)]
    {
        let target_path = if target.is_absolute() {
            target.clone()
        } else {
            source
                .parent()
                .unwrap_or_else(|| Path::new("."))
                .join(&target)
        };
        if fs::metadata(&target_path).is_ok_and(|metadata| metadata.is_dir()) {
            std::os::windows::fs::symlink_dir(target, destination)
                .map_err(|error| error.to_string())
        } else {
            std::os::windows::fs::symlink_file(target, destination)
                .map_err(|error| error.to_string())
        }
    }
}

fn unsupported(error: &io::Error) -> bool {
    #[cfg(windows)]
    {
        matches!(error.raw_os_error(), Some(1 | 17 | 50 | 87))
            || error.kind() == io::ErrorKind::Unsupported
    }
    #[cfg(unix)]
    {
        #[allow(unreachable_patterns)]
        let known = matches!(
            error.raw_os_error(),
            Some(
                libc::EXDEV
                    | libc::ENOTSUP
                    | libc::EOPNOTSUPP
                    | libc::ENOTTY
                    | libc::EINVAL
                    | libc::ENOSYS
            )
        );
        known || error.kind() == io::ErrorKind::Unsupported
    }
    #[cfg(not(any(unix, windows)))]
    {
        error.kind() == io::ErrorKind::Unsupported
    }
}

#[cfg(target_os = "linux")]
fn clone(source: &Path, destination: &Path) -> io::Result<()> {
    use std::os::fd::AsRawFd;
    let source = fs::File::open(source)?;
    write_new(destination, |file| {
        if unsafe { libc::ioctl(file.as_raw_fd(), libc::FICLONE, source.as_raw_fd()) } != 0 {
            return Err(io::Error::last_os_error());
        }
        Ok(())
    })
}

#[cfg(target_os = "macos")]
fn clear_cloned_immutable_flags(destination: &Path, source_metadata: &fs::Metadata) -> io::Result<()> {
    use std::{ffi::CString, os::macos::fs::MetadataExt, os::unix::ffi::OsStrExt};
    extern "C" {
        fn lchflags(path: *const libc::c_char, flags: u32) -> libc::c_int;
    }
    let blocked = libc::UF_IMMUTABLE | libc::UF_APPEND;
    let flags = source_metadata.st_flags();
    if flags & blocked == 0 {
        return Ok(());
    }
    let destination = CString::new(destination.as_os_str().as_bytes())?;
    if unsafe { lchflags(destination.as_ptr(), flags & !blocked) } != 0 {
        return Err(io::Error::last_os_error());
    }
    Ok(())
}

#[cfg(target_os = "macos")]
fn clone(source: &Path, destination: &Path) -> io::Result<()> {
    use std::{ffi::CString, os::unix::ffi::OsStrExt};
    const CLONE_NOFOLLOW: u32 = 0x0001;
    let source = CString::new(source.as_os_str().as_bytes())?;
    let destination = CString::new(destination.as_os_str().as_bytes())?;
    if unsafe { clonefile(source.as_ptr(), destination.as_ptr(), CLONE_NOFOLLOW) } != 0 {
        return Err(io::Error::last_os_error());
    }
    Ok(())
}
#[cfg(target_os = "macos")]
extern "C" {
    fn clonefile(source: *const libc::c_char, destination: *const libc::c_char, flags: u32) -> i32;
}

// FSCTL_DUPLICATE_EXTENTS_TO_FILE requires each request to be strictly
// smaller than 4 GiB, even for a single contiguous multi-GiB model file.
#[cfg(any(windows, test))]
fn clone_extents(aligned_bytes: u64) -> impl Iterator<Item = (u64, u64)> {
    const CHUNK: u64 = 1 << 30;
    (0..aligned_bytes)
        .step_by(CHUNK as usize)
        .map(move |offset| (offset, (aligned_bytes - offset).min(CHUNK)))
}

#[cfg(windows)]
fn clone(source: &Path, destination: &Path) -> io::Result<()> {
    let source = fs::File::open(source)?;
    let size = source.metadata()?.len();
    if size > i64::MAX as u64 || size < 65536 {
        return Err(io::Error::from(io::ErrorKind::Unsupported));
    }
    write_new(destination, |file| clone_blocks(source, file, size))
}

#[cfg(windows)]
fn clone_blocks(mut source: fs::File, destination: &mut fs::File, size: u64) -> io::Result<()> {
    use std::{
        io::{Read, Seek, Write},
        os::windows::io::AsRawHandle,
    };
    #[repr(C)]
    struct Extents {
        source: *mut std::ffi::c_void,
        source_offset: i64,
        target_offset: i64,
        bytes: i64,
    }
    // Do not extend a multi-GiB destination on NTFS just to discover that
    // block cloning is unsupported. If the volume probe itself is unavailable,
    // let the actual clone request decide as before.
    const FILE_SUPPORTS_BLOCK_REFCOUNTING: u32 = 0x0800_0000;
    let mut flags = 0;
    let known = unsafe {
        GetVolumeInformationByHandleW(
            destination.as_raw_handle(),
            std::ptr::null_mut(),
            0,
            std::ptr::null_mut(),
            std::ptr::null_mut(),
            &mut flags,
            std::ptr::null_mut(),
            0,
        )
    };
    if known != 0 && flags & FILE_SUPPORTS_BLOCK_REFCOUNTING == 0 {
        return Err(io::ErrorKind::Unsupported.into());
    }
    // A conservative cluster-aligned range; unsupported FS/alignment is an
    // explicit byte-copy outcome, not a claim that NTFS/ReFS clones always work.
    let bytes = size / 65536 * 65536;
    destination.set_len(size)?;
    for (offset, length) in clone_extents(bytes) {
        let mut extents = Extents {
            source: source.as_raw_handle(),
            source_offset: offset as i64,
            target_offset: offset as i64,
            bytes: length as i64,
        };
        let mut returned = 0;
        if unsafe {
            DeviceIoControl(
                destination.as_raw_handle(),
                0x0009_8344,
                (&mut extents as *mut Extents).cast(),
                std::mem::size_of_val(&extents) as u32,
                std::ptr::null_mut(),
                0,
                &mut returned,
                std::ptr::null_mut(),
            )
        } == 0
        {
            return Err(io::Error::last_os_error());
        }
    }
    let tail_len = (size - bytes) as usize;
    if tail_len > 0 {
        source.seek(io::SeekFrom::Start(bytes))?;
        destination.seek(io::SeekFrom::Start(bytes))?;
        let mut tail = vec![0u8; tail_len];
        source.read_exact(&mut tail).map_err(|error| {
            if error.kind() == io::ErrorKind::UnexpectedEof {
                io::Error::new(error.kind(), "Source changed during private block clone")
            } else {
                error
            }
        })?;
        destination.write_all(&tail)?;
    }
    destination.sync_all()?;
    Ok(())
}
#[cfg(windows)]
#[link(name = "kernel32")]
extern "system" {
    fn CopyFileW(source: *const u16, destination: *const u16, fail_if_exists: i32) -> i32;
    fn GetVolumeInformationByHandleW(
        file: *mut std::ffi::c_void,
        volume_name: *mut u16,
        volume_name_size: u32,
        serial: *mut u32,
        max_component_length: *mut u32,
        flags: *mut u32,
        fs_name: *mut u16,
        fs_name_size: u32,
    ) -> i32;
    fn DeviceIoControl(
        file: *mut std::ffi::c_void,
        code: u32,
        input: *mut std::ffi::c_void,
        input_size: u32,
        output: *mut std::ffi::c_void,
        output_size: u32,
        returned: *mut u32,
        overlapped: *mut std::ffi::c_void,
    ) -> i32;
}

#[cfg(not(any(target_os = "linux", target_os = "macos", windows)))]
fn clone(_: &Path, _: &Path) -> io::Result<()> {
    Err(io::Error::from(io::ErrorKind::Unsupported))
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn private_copies_never_alias_writers_and_never_overwrite_existing_paths() {
        let root = tempfile::tempdir().unwrap();
        let source = root.path().join("source");
        let a = root.path().join("a");
        let b = root.path().join("b");
        fs::write(&source, vec![7; 2 * 1024 * 1024 + 57]).unwrap();
        let kind = copy(&source, &a).unwrap();
        copy(&source, &b).unwrap();
        assert_eq!(fs::read(&source).unwrap(), fs::read(&a).unwrap());
        fs::write(&a, b"private replacement").unwrap();
        assert_eq!(fs::read(&source).unwrap(), fs::read(&b).unwrap());
        assert!(copy(&source, &a).is_err());
        assert_eq!(fs::read(&a).unwrap(), b"private replacement");
        eprintln!("Native filesystem private copy outcome: {kind:?}");
    }

    #[test]
    fn clone_short_read_carries_change_but_matching_diagnostic_does_not() {
        let tmp = tempfile::tempdir().unwrap();
        let source = tmp.path().join("source");
        let target = tmp.path().join("target");
        fs::write(&source, vec![0; 65537]).unwrap();
        let fail = |kind| {
            copy_with_clone(&source, &target, |_, _| {
                Err(io::Error::new(kind, "Source changed during private block clone"))
            })
            .unwrap_err()
        };
        let changed = fail(io::ErrorKind::UnexpectedEof);
        let failed = fail(io::ErrorKind::Other);
        assert_eq!(changed.to_string(), failed.to_string());
        assert!(matches!(changed, SourceError::Changed(_)));
        assert!(matches!(failed, SourceError::Failed(_)));
        assert!(!target.exists());
    }

    #[test]
    fn clone_only_never_falls_back_to_a_full_copy() {
        let root = tempfile::tempdir().unwrap();
        let source = root.path().join("source");
        let destination = root.path().join("seed");
        fs::write(&source, vec![7; 128 * 1024]).unwrap();
        let unsupported = |_: &Path, target: &Path| {
            write_new(target, |file| {
                use std::io::Write;
                file.write_all(b"partial")?;
                Err(io::Error::from(io::ErrorKind::Unsupported))
            })
        };
        assert!(!try_clone_with(&source, &destination, unsupported).unwrap());
        assert!(!destination.exists());
        assert_eq!(
            copy_with_clone(&source, &destination, unsupported).unwrap(),
            CopyKind::Bytes
        );
        assert_eq!(fs::read(destination).unwrap(), fs::read(source).unwrap());
    }

    #[test]
    fn failed_clone_never_deletes_or_overwrites_a_destination_it_did_not_create() {
        let root = tempfile::tempdir().unwrap();
        let source = root.path().join("source");
        fs::write(&source, vec![7; 128 * 1024]).unwrap();
        for reason in [io::ErrorKind::Unsupported, io::ErrorKind::PermissionDenied] {
            let destination = root.path().join(format!("copy-{reason:?}"));
            let result = copy_with_clone(&source, &destination, |_, target| {
                fs::write(target, b"other writer")?;
                Err(reason.into())
            });
            assert!(result.is_err());
            assert_eq!(fs::read(destination).unwrap(), b"other writer");
        }
    }

    #[cfg(unix)]
    #[test]
    fn partial_clone_cleanup_does_not_remove_a_replacement_inode() {
        let root = tempfile::tempdir().unwrap();
        let target = root.path().join("target");
        let err = write_new(&target, |_| {
            fs::remove_file(&target)?;
            fs::write(&target, b"other writer")?;
            Err(io::ErrorKind::Unsupported.into())
        })
        .unwrap_err();
        assert_eq!(err.kind(), io::ErrorKind::AlreadyExists);
        assert_eq!(fs::read(target).unwrap(), b"other writer");
    }

    #[cfg(windows)]
    #[test]
    fn exclusive_windows_fallback_retains_named_streams_when_supported() {
        let root = tempfile::tempdir().unwrap();
        let source = root.path().join("source");
        fs::write(&source, b"body").unwrap();
        if fs::write(root.path().join("source:data"), b"extra").is_err() {
            return;
        }
        let target = root.path().join("copy");
        copy_new(&source, &target).unwrap();
        assert_eq!(fs::read(root.path().join("copy:data")).unwrap(), b"extra");
        fs::write(&source, b"changed").unwrap();
        assert!(copy_new(&source, &target).is_err());
        assert_eq!(fs::read(target).unwrap(), b"body");
    }

    #[test]
    fn multi_gib_block_clone_is_aligned_and_gapless() {
        for size in [65536, 1 << 30, 4 << 30, (9 << 30) + 65536] {
            let mut next = 0;
            for (offset, len) in clone_extents(size) {
                assert_eq!(offset, next);
                assert!(len > 0 && len < 4 << 30);
                assert_eq!(len % 65536, 0);
                next += len;
            }
            assert_eq!(next, size);
        }
    }

    #[test]
    fn clone_collision_does_not_remove_the_concurrent_destination() {
        let root = tempfile::tempdir().unwrap();
        let source = root.path().join("source");
        let destination = root.path().join("destination");
        fs::write(&source, vec![7; 128 * 1024]).unwrap();

        let result = copy_with_clone(&source, &destination, |_, target| {
            fs::write(target, b"concurrent writer").unwrap();
            Err(io::Error::from(io::ErrorKind::AlreadyExists))
        });

        assert!(result.unwrap_err().to_string().contains("destination already exists"));
        assert_eq!(fs::read(destination).unwrap(), b"concurrent writer");
    }

    #[cfg(windows)]
    #[test]
    fn small_files_skip_block_clone_without_leaving_a_partial_destination() {
        let root = tempfile::tempdir().unwrap();
        for size in [0, 1, 65535] {
            let source = root.path().join(format!("source-{size}"));
            let destination = root.path().join(format!("copy-{size}"));
            let bytes = vec![7; size];
            fs::write(&source, &bytes).unwrap();
            assert!(unsupported(&clone(&source, &destination).unwrap_err()));
            assert!(!destination.exists());
            assert_eq!(copy(&source, &destination).unwrap(), CopyKind::Bytes);
            assert_eq!(fs::read(&destination).unwrap(), bytes);
            fs::write(&destination, b"private edit").unwrap();
            assert_eq!(fs::read(&source).unwrap(), bytes);
            assert!(copy(&source, &destination).is_err());
            assert_eq!(fs::read(&destination).unwrap(), b"private edit");
        }
    }

    #[cfg(unix)]
    #[test]
    fn tree_copy_preserves_permissions_and_links_without_following_them() {
        use std::os::unix::{fs::symlink, fs::PermissionsExt};
        let root = tempfile::tempdir().unwrap();
        let source = root.path().join("source");
        let destination = root.path().join("destination");
        let outside = root.path().join("outside");
        fs::create_dir_all(source.join("nested")).unwrap();
        fs::create_dir(&destination).unwrap();
        fs::create_dir(&outside).unwrap();
        fs::write(source.join("nested/tool"), "tool").unwrap();
        fs::set_permissions(
            source.join("nested/tool"),
            fs::Permissions::from_mode(0o750),
        )
        .unwrap();
        fs::write(outside.join("secret"), "secret").unwrap();
        symlink(&outside, source.join("external")).unwrap();

        copy_tree(&source, &destination, |_| false).unwrap();

        assert_eq!(
            fs::read_to_string(destination.join("nested/tool")).unwrap(),
            "tool"
        );
        assert_eq!(
            fs::symlink_metadata(destination.join("external"))
                .unwrap()
                .file_type()
                .is_symlink(),
            true
        );
        assert_eq!(
            fs::read_link(destination.join("external")).unwrap(),
            outside
        );
        assert_eq!(
            fs::metadata(destination.join("nested/tool"))
                .unwrap()
                .permissions()
                .mode()
                & 0o777,
            0o750
        );
    }

    #[cfg(target_os = "macos")]
    #[test]
    fn macos_clone_clears_immutable_flags_and_recognizes_eopnotsupp() {
        use std::ffi::CString;
        use std::os::macos::fs::MetadataExt;
        use std::os::unix::{ffi::OsStrExt, fs::PermissionsExt};

        extern "C" {
            fn lchflags(path: *const libc::c_char, flags: u32) -> libc::c_int;
        }

        assert!(unsupported(&io::Error::from_raw_os_error(libc::EOPNOTSUPP)));
        let root = tempfile::tempdir().unwrap();
        let source = root.path().join("immutable-source");
        let destination = root.path().join("cloned-destination");
        fs::write(&source, b"immutable payload").unwrap();
        fs::set_permissions(&source, fs::Permissions::from_mode(0o444)).unwrap();
        let c_source = CString::new(source.as_os_str().as_bytes()).unwrap();
        assert_eq!(
            unsafe { lchflags(c_source.as_ptr(), libc::UF_IMMUTABLE) },
            0
        );

        let copied = copy(&source, &destination);
        unsafe { lchflags(c_source.as_ptr(), 0) };
        copied.unwrap();

        let dst_meta = fs::symlink_metadata(&destination).unwrap();
        assert_eq!(dst_meta.st_flags() & (libc::UF_IMMUTABLE | libc::UF_APPEND), 0);
        assert_eq!(fs::read(&destination).unwrap(), b"immutable payload");
        fs::set_permissions(&destination, fs::Permissions::from_mode(0o644)).unwrap();
        fs::write(&destination, b"writable copy").unwrap();
    }
}
