//! Run store identity. PRAGMA user_version names the format family. The
//! immutable format header separately pins the schema and transcript format.
use super::{heads, receipts, withdrawals, Connection, OnceLock, APPLICATION_ID, FORMAT_VERSION};
use sha2::{Digest, Sha256};
use std::collections::BTreeMap;

type Definitions = BTreeMap<(String, String), String>;

struct Schema {
    id: String,
    definitions: Definitions,
}

// Use exactly the same DDL for the reference database and a real new store.
fn create(db: &Connection) -> rusqlite::Result<()> {
    db.execute_batch(include_str!("schema.sql"))?;
    receipts::initialize(db)?;
    withdrawals::initialize(db)?;
    heads::initialize(db)
}

fn definitions(db: &Connection) -> rusqlite::Result<Definitions> {
    // Autoindexes and SQLite's internal objects are implementation details.
    // Do not hash creation order, page numbers, row contents or host line endings.
    let mut stmt = db.prepare_cached(
        "SELECT type,name,sql FROM main.sqlite_schema
         WHERE sql IS NOT NULL AND name NOT GLOB 'sqlite_*'",
    )?;
    let rows = stmt.query_map([], |row| {
        let sql: String = row.get(2)?;
        Ok(((row.get(0)?, row.get(1)?), sql.replace("\r\n", "\n")))
    })?;
    rows.collect()
}

fn fingerprint(definitions: &Definitions) -> String {
    let bytes = serde_json::to_vec(&definitions.iter().collect::<Vec<_>>())
        .expect("schema declarations are strings");
    format!("{:x}", Sha256::digest(bytes))
}

fn current() -> Result<&'static Schema, String> {
    static SCHEMA: OnceLock<Result<Schema, String>> = OnceLock::new();
    SCHEMA
        .get_or_init(|| {
            let db = Connection::open_in_memory().map_err(|e| e.to_string())?;
            create(&db).map_err(|e| e.to_string())?;
            let definitions = definitions(&db).map_err(|e| e.to_string())?;
            Ok(Schema {
                id: fingerprint(&definitions),
                definitions,
            })
        })
        .as_ref()
        .map_err(Clone::clone)
}

/// Candidate fingerprint for offline review, independent of the API lock.
pub fn schema_id() -> Result<&'static str, String> {
    Ok(&current()?.id)
}

pub fn verify_schema_binding() -> Result<(), String> {
    let id = schema_id()?;
    if id != include_str!("../../../store-schema.lock").trim() {
        return Err(format!("Unreviewed Pi^n Run database schema {id}. Review store-schema.lock before opening data."));
    }
    Ok(())
}

pub(super) fn initialize(db: &Connection) -> Result<(), String> {
    create(db).map_err(|e| e.to_string())?;
    db.execute(
        "INSERT INTO transcript_format(id,version,schema_id) VALUES(1,?1,?2)",
        rusqlite::params![crate::transcript::VERSION, schema_id()?],
    )
    .map_err(|e| e.to_string())?;
    Ok(())
}

pub(super) enum Admission {
    Empty,
    // SQLite's DDL change counter is only a cache invalidation hint for
    // the same open file. It never selects a store format.
    Current(i64),
    Incompatible(String),
}

fn identity(db: &Connection) -> Result<Admission, String> {
    verify_schema_binding()?;
    let (app, version, cookie): (i32, i64, i64) = db
        .prepare_cached(
            "SELECT application_id, user_version, schema_version
             FROM pragma_application_id, pragma_user_version, pragma_schema_version",
        )
        .and_then(|mut stmt| stmt.query_row([], |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?))))
        .map_err(|e| e.to_string())?;
    if (app, version) != (APPLICATION_ID, FORMAT_VERSION) {
        return if crate::sqlite::is_uninitialized(db)? {
            Ok(Admission::Empty)
        } else {
            Ok(Admission::Incompatible(format!(
                "application_id={app}, user_version={version}"
            )))
        };
    }

    // A missing header, missing row, malformed digest or failed read is
    // damage, never permission to silently switch to an empty database.
    let (transcript, stored): (i64, Option<String>) = db
        .prepare_cached("SELECT * FROM main.transcript_format WHERE id=1")
        .and_then(|mut stmt| {
            stmt.query_row([], |row| {
                let id = match row.get("schema_id") {
                    Ok(id) => Some(id),
                    Err(rusqlite::Error::InvalidColumnName(_)) => None,
                    Err(error) => return Err(error),
                };
                Ok((row.get("version")?, id))
            })
        })
        .map_err(|e| format!("Invalid Pi^n database format header: {e}"))?;
    let Some(stored) = stored else {
        // An unstamped Run database can be isolated, never read or upgraded.
        // Require the Run catalog anchors before classifying it as such.
        db.prepare("SELECT run_id,sequence,kind,payload FROM main.events LIMIT 0")
            .map_err(|e| format!("Invalid Pi^n database schema: {e}"))?;
        require_selection(db)?;
        return Ok(Admission::Incompatible(format!(
            "user_version={version}, missing schema_id"
        )));
    };
    if stored != schema_id()? {
        if stored.len() != 64
            || !stored
                .bytes()
                .all(|c| c.is_ascii_hexdigit() && !c.is_ascii_uppercase())
        {
            return Err("Invalid Pi^n database schema_id".into());
        }
        return Ok(Admission::Incompatible(format!(
            "user_version={version}, schema_id={stored}"
        )));
    }
    if transcript != i64::from(crate::transcript::VERSION) {
        return Err(format!("Unsupported Pi^n transcript format {transcript}"));
    }
    Ok(Admission::Current(cookie))
}

fn require_selection(db: &Connection) -> Result<(), String> {
    db.query_row(
        "SELECT run_id FROM main.workspace_selection WHERE id=1",
        [],
        |_| Ok(()),
    )
    .map_err(|e| format!("Missing explicit workspace selection state: {e}"))
}

fn validate_structure(db: &Connection) -> Result<(), String> {
    // Compare every owned object, including constraints and trigger bodies.
    // Additional diagnostic objects cannot replace a required definition.
    let actual = definitions(db).map_err(|e| format!("Invalid Pi^n database schema: {e}"))?;
    for (key, sql) in &current()?.definitions {
        if actual.get(key) != Some(sql) {
            return Err(format!(
                "Invalid current Pi^n database schema: missing or changed {} {}",
                key.0, key.1
            ));
        }
    }
    require_selection(db)
}

pub(super) fn inspect(db: &Connection, checked: Option<i64>) -> Result<Admission, String> {
    let admission = identity(db)?;
    if matches!(admission, Admission::Current(cookie) if checked != Some(cookie)) {
        validate_structure(db)?;
    }
    Ok(admission)
}

fn unsupported(reason: String) -> String {
    format!("Unsupported Pi^n database format ({reason}). Use a new data directory for this build.")
}

/// Only the owner may initialize an empty database.
pub(super) fn admit_owner(db: &Connection) -> Result<bool, String> {
    match inspect(db, None)? {
        Admission::Empty => Ok(false),
        Admission::Current(_) => Ok(true),
        Admission::Incompatible(reason) => Err(unsupported(reason)),
    }
}

pub(super) fn validate(db: &Connection, checked: Option<i64>) -> Result<i64, String> {
    match inspect(db, checked)? {
        Admission::Current(cookie) => Ok(cookie),
        Admission::Empty => Err(unsupported("uninitialized".into())),
        Admission::Incompatible(reason) => Err(unsupported(reason)),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::store::{ReaderPool, Store};

    #[test]
    fn run_schema_binding_covers_all_owners_and_excludes_data() {
        verify_schema_binding().unwrap();
        let db = Connection::open_in_memory().unwrap();
        initialize(&db).unwrap();
        let id: String = db
            .query_row(
                "SELECT schema_id FROM transcript_format WHERE id=1",
                [],
                |r| r.get(0),
            )
            .unwrap();
        assert_eq!(id, schema_id().unwrap());
        db.execute_batch(
            "INSERT INTO settings VALUES(1,'{}');
            UPDATE transcript_format SET version=999;
            INSERT INTO events(run_id,timestamp,payload,kind) VALUES('r',1,'{}','paused');",
        )
        .unwrap();
        let original = definitions(&db).unwrap();
        assert_eq!(fingerprint(&original), id);
        for (kind, name) in [
            ("table", "settings"),
            ("table", "pending_queue_withdrawals"),
            ("index", "receipt_expiry"),
            ("trigger", "head_append"),
        ] {
            let mut changed = original.clone();
            changed.remove(&(kind.to_owned(), name.to_owned())).unwrap();
            assert_ne!(fingerprint(&changed), id, "{name}");
        }
        db.execute_batch(
            "DROP TRIGGER head_append;
            CREATE TRIGGER head_append AFTER INSERT ON events BEGIN SELECT 1; END;",
        )
        .unwrap();
        assert_ne!(fingerprint(&definitions(&db).unwrap()), id);
        assert!(validate_structure(&db).unwrap_err().contains("head_append"));
    }

    #[test]
    fn pooled_reader_rechecks_changed_ddl_even_if_the_header_is_unchanged() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("events.sqlite");
        let store = Store::open(&path).unwrap();
        let pool = ReaderPool::new(path);
        drop(pool.checkout().unwrap());
        store
            .connection
            .execute_batch("DROP INDEX receipt_expiry")
            .unwrap();
        let error = pool
            .checkout()
            .err()
            .expect("must revalidate the changed schema");
        assert!(error.contains("receipt_expiry"));
    }

    #[test]
    fn schema_change_retires_pooled_readers_and_catalogs_without_rewriting() {
        let root = tempfile::tempdir().unwrap();
        let path = root.path().join("events.sqlite");
        let store = Store::open(&path).unwrap();
        let pool = ReaderPool::new(path.clone());
        drop(pool.checkout().unwrap());
        crate::store::conversation_summaries(&path).unwrap();
        store
            .connection
            .execute(
                "UPDATE transcript_format SET schema_id=lower(hex(zeroblob(32)))",
                [],
            )
            .unwrap();
        assert!(pool.checkout().is_err());
        assert!(crate::store::conversation_summaries(&path).is_err());
        crate::store::forget_catalog(&path);
        drop((pool, store));
        let before = std::fs::read(&path).unwrap();
        for open in [Store::open, Store::open_reader, Store::open_writer] {
            let err = open(&path).err().unwrap();
            assert!(err.contains("schema_id"), "{err}");
        }
        assert_eq!(std::fs::read(&path).unwrap(), before);
    }
}
