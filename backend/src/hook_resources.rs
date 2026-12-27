//! Hook resource paths shared by the manifest writer and engine launch.
use std::path::{Path, PathBuf};

pub(crate) const DATABASE_FORMAT: i64 = 1;
pub(crate) const APPLICATION_ID: i32 = i32::from_be_bytes(*b"PINH");

pub(crate) fn require_database_format(db: &rusqlite::Connection) -> Result<(), String> {
    let (application, version, dated): (i32, i64, bool) = db.query_row(
        "SELECT application_id, user_version, EXISTS(
            SELECT 1 FROM pragma_table_info('deliveries')
            WHERE name='received_at' AND type='INTEGER' AND [notnull]=1
        ) FROM pragma_application_id, pragma_user_version",
        [], |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?)),
    ).map_err(|e| e.to_string())?;
    if (application, version) != (APPLICATION_ID, DATABASE_FORMAT) {
        return Err(format!("Unsupported Ambient Hooks database format (application_id={application}, user_version={version})"));
    }
    if !dated {
        return Err("Unsupported Ambient Hooks receipt format: required received_at missing or nullable".into());
    }
    Ok(())
}

pub(crate) fn hook_directory(root: &Path, project: &str, id: &str) -> Result<PathBuf, String> {
    let id = uuid::Uuid::parse_str(id).map_err(|e| e.to_string())?;
    let key = git2::Oid::hash_object(git2::ObjectType::Blob, project.as_bytes())
        .map_err(|e| e.to_string())?;
    Ok(root
        .join("ambient-hooks")
        .join(key.to_string())
        .join(id.to_string()))
}

#[cfg(all(
    not(feature = "fixture"),
    any(target_os = "linux", target_os = "macos")
))]
pub(crate) fn run_script_directories(
    root: &Path,
    run_id: &str,
    repository: &str,
) -> Result<Vec<PathBuf>, String> {
    use rusqlite::{params, Connection, OpenFlags};
    let path = root.join("ambient-hooks.sqlite");
    let Some(path) = crate::path_safety::real_child_path(root, &path, true)? else {
        return Ok(Vec::new());
    };
    let db = Connection::open_with_flags(path, OpenFlags::SQLITE_OPEN_READ_ONLY)
        .map_err(|e| e.to_string())?;
    require_database_format(&db)?;
    let project = crate::path_identity::path_key(Path::new(repository));
    let mut query = db
        .prepare(
            "SELECT DISTINCT h.id,h.project FROM deliveries d
        JOIN hooks h ON h.id=d.hook JOIN hook_runs r ON r.run_id=d.run_id
        WHERE d.run_id=?1 AND r.project=?2",
        )
        .map_err(|e| e.to_string())?;
    let ids = query
        .query_map(params![run_id, project], |r| {
            Ok((r.get::<_, String>(0)?, r.get::<_, String>(1)?))
        })
        .map_err(|e| e.to_string())?;
    let mut dirs = Vec::new();
    for id in ids {
        let (id, storage_project) = id.map_err(|e| e.to_string())?;
        let dir = hook_directory(root, &storage_project, &id)?;
        for name in ["scripts", "outputs"] {
            if let Some(real) = crate::path_safety::real_child_path(root, &dir.join(name), false)? {
                dirs.push(real);
            }
        }
    }
    Ok(dirs)
}
