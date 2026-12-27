//! File admission shared by the Run and Hook database owners.
use rusqlite::Connection;
use std::path::Path;

pub(crate) fn probe_database(path: &Path) -> Result<Option<Connection>, String> {
    use std::{fs, io::ErrorKind};
    if path == Path::new(":memory:") {
        return Ok(None);
    }
    let empty = match fs::metadata(path) {
        Ok(meta) => meta.len() == 0,
        Err(error) if error.kind() == ErrorKind::NotFound => true,
        Err(error) => return Err(error.to_string()),
    };
    if empty {
        // Never initialize over the remaining files of a partial restore.
        for suffix in ["-wal", "-shm", "-journal"] {
            let mut name = path.as_os_str().to_owned();
            name.push(suffix);
            match fs::symlink_metadata(&name) {
                Err(error) if error.kind() == ErrorKind::NotFound => continue,
                Err(error) => return Err(error.to_string()),
                Ok(_) => return Err(format!(
                    "Missing or empty {} with {} present. Preserve the data directory and restore a complete database backup.",
                    path.display(), Path::new(&name).display()
                )),
            }
        }
        return Ok(None);
    }
    let connection = Connection::open_with_flags(path, rusqlite::OpenFlags::SQLITE_OPEN_READ_ONLY)
        .map_err(|error| error.to_string())?;
    connection
        .busy_timeout(std::time::Duration::from_secs(10))
        .map_err(|error| error.to_string())?;
    Ok(Some(connection))
}

pub(crate) fn is_uninitialized(db: &Connection) -> Result<bool, String> {
    db.query_row(
        "SELECT application_id=0 AND user_version=0 AND NOT EXISTS(SELECT 1 FROM sqlite_schema)
         FROM pragma_application_id, pragma_user_version",
        [],
        |row| row.get(0),
    )
    .map_err(|error| error.to_string())
}
