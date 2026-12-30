//! One recursive subscription covers the registered Hook tree. Outside scripts
//! share non-recursive parent subscriptions. Paths are hints, never authority.
use super::*;
use notify::{event::ModifyKind, EventKind, RecommendedWatcher, RecursiveMode, Watcher};
use std::{collections::HashMap, ffi::OsString, time::Duration};

#[derive(Default)]
pub(super) struct Batch {
    pub all: bool,
    pub drain: bool,
    pub ids: BTreeSet<String>,
    pub manifests: BTreeSet<String>,
    pub scripts: BTreeSet<String>,
    pub replaced: BTreeSet<String>,
    pub pause_changed: BTreeSet<String>,
    pub checks: HashMap<String, Vec<std::sync::mpsc::Sender<Result<Value, String>>>>,
}

impl Batch {
    fn directory(&mut self, id: &str) {
        self.ids.insert(id.into());
        self.replaced.insert(id.into());
    }

    fn scripts(&mut self, ids: &BTreeSet<String>) {
        self.ids.extend(ids.iter().cloned());
        self.scripts.extend(ids.iter().cloned());
    }
}

#[derive(Default)]
pub(super) struct Inbox {
    batch: Mutex<Batch>,
    ready: Condvar,
    // Freeze validated subscriptions with their source event, even if the
    // receiver DB is down. The drain still checks the live definition.
    subscriptions: Mutex<HashMap<String, (String, Arc<str>, bool)>>,
}

// The primary and the per-Run services all use the same data root. Never keep a
// service or a database connection alive on behalf of a notification producer.
fn inboxes() -> &'static Mutex<HashMap<PathBuf, Weak<Inbox>>> {
    static INBOXES: OnceLock<Mutex<HashMap<PathBuf, Weak<Inbox>>>> = OnceLock::new();
    INBOXES.get_or_init(Default::default)
}

pub(super) fn subscription(root: &Path, id: &str, active: Option<(&str, &str, bool)>) {
    let inbox = inboxes().lock().unwrap().get(root).and_then(Weak::upgrade);
    if let Some(inbox) = inbox {
        let mut entries = inbox.subscriptions.lock().unwrap();
        if let Some((repo, encoded, local)) = active {
            entries.insert(id.into(), (repo.into(), encoded.into(), local));
        } else {
            entries.remove(id);
        }
    }
}

pub(super) fn subscriptions(root: &Path, repo: &str) -> (Vec<(String, String)>, bool) {
    let Some(inbox) = inboxes().lock().unwrap().get(root).and_then(Weak::upgrade) else {
        return Default::default();
    };
    // Path identity can touch the filesystem. Never hold the registry lock there.
    let entries = inbox.subscriptions.lock().unwrap().clone();
    let mut subscriptions = Vec::new();
    let mut needs_log = false;
    for (id, (project, encoded, local)) in entries {
        if same_repository_binding(repo, &project) {
            subscriptions.push((id, encoded.to_string()));
            needs_log |= local;
        }
    }
    (subscriptions, needs_log)
}

fn signal(root: &Path, update: impl FnOnce(&mut Batch)) {
    let inbox = inboxes().lock().unwrap().get(root).and_then(Weak::upgrade);
    if let Some(inbox) = inbox {
        inbox.send(update);
    }
}

pub(super) fn refresh(root: &Path, id: String) {
    signal(root, |work| {
        work.ids.insert(id);
    });
}

pub(super) fn pause_changed(root: &Path, id: &str) {
    signal(root, |work| {
        work.ids.insert(id.into());
        work.pause_changed.insert(id.into());
    });
}

// The single watcher consumes batches sequentially. A new pause transition
// queued while it validated a candidate supersedes that candidate.
pub(super) fn pause_pending(root: &Path, id: &str) -> bool {
    let inbox = inboxes().lock().unwrap().get(root).and_then(Weak::upgrade);
    inbox.is_some_and(|i| i.batch.lock().unwrap().pause_changed.contains(id))
}

// Queue behind the same watcher that publishes activation, not the previous
// status file. Force a fresh read even for same-size saves with coarse mtimes.
pub(super) fn check(root: &Path, id: &str) -> Result<Value, String> {
    use std::sync::mpsc;
    let (tx, rx) = mpsc::channel();
    signal(root, |work| {
        work.ids.insert(id.into());
        work.manifests.insert(id.into());
        work.scripts.insert(id.into());
        work.checks.entry(id.into()).or_default().push(tx);
    });
    match rx.recv_timeout(Duration::from_secs(8)) {
        Ok(result) => result,
        Err(mpsc::RecvTimeoutError::Timeout) => Ok(json!({
            "status":"pending", "code":"receiver_pending", "retryable":true,
            "error":"Waiting for the Hook receiver", "hint":"Retry the same check without changing the definition."
        })),
        Err(mpsc::RecvTimeoutError::Disconnected) => Err("Hook receiver unavailable".into()),
    }
}

pub(super) fn rescan(root: &Path) {
    signal(root, |work| work.all = true);
}

pub(super) fn pending(root: &Path) {
    signal(root, |work| work.drain = true);
}

impl Inbox {
    pub fn register(root: &Path) -> Arc<Self> {
        let inbox = Arc::new(Self::default());
        let mut map = inboxes().lock().unwrap();
        map.retain(|_, entry| entry.strong_count() > 0);
        map.insert(root.into(), Arc::downgrade(&inbox));
        inbox
    }

    fn send(&self, update: impl FnOnce(&mut Batch)) {
        update(&mut self.batch.lock().unwrap());
        self.ready.notify_one();
    }

    pub fn take(&self, timeout: Duration) -> Batch {
        let (mut work, _) = self
            .ready
            .wait_timeout_while(self.batch.lock().unwrap(), timeout, |work| {
                !work.all && !work.drain && work.ids.is_empty()
            })
            .unwrap();
        if !work.ids.is_empty() {
            // Bound the batching window even under continuous writes.
            drop(work);
            thread::sleep(Duration::from_millis(60));
            work = self.batch.lock().unwrap();
        }
        std::mem::take(&mut *work)
    }
}

#[derive(Default)]
struct Routes {
    // Neither a copied draft nor an arbitrary hook.json under scripts/ registers a Hook.
    manifests: HashMap<PathBuf, String>,
    files: HashMap<PathBuf, HashMap<OsString, BTreeSet<String>>>,
}

impl Routes {
    fn route(&self, tree: &Path, path: &Path, kind: EventKind, inbox: &Inbox) {
        let structural = matches!(
            kind,
            EventKind::Create(_)
                | EventKind::Remove(_)
                | EventKind::Modify(ModifyKind::Name(_))
                | EventKind::Any
        );
        let (Some(parent), Some(name)) = (path.parent(), path.file_name()) else {
            return;
        };
        if structural {
            if path == tree {
                inbox.send(|work| {
                    work.all = true;
                    work.replaced.extend(self.manifests.values().cloned());
                });
                return;
            }
            if let Some(id) = self.manifests.get(path) {
                // The relative script path and JSON may be identical but a running
                // listener still has its working directory in the old tree.
                inbox.send(|work| work.directory(id));
            } else if parent == tree {
                for (dir, id) in &self.manifests {
                    if dir.parent() == Some(path) {
                        inbox.send(|work| work.directory(id));
                    }
                }
            }
            if let Some(files) = self.files.get(path) {
                if path.starts_with(tree) {
                    inbox.send(|work| {
                        for ids in files.values() {
                            work.scripts(ids);
                        }
                    });
                } else {
                    inbox.send(|work| work.all = true);
                }
            }
        }
        if let Some(id) = self.manifests.get(parent) {
            if name == "hook.json" {
                inbox.send(|work| {
                    work.ids.insert(id.clone());
                    work.manifests.insert(id.clone());
                });
            } else if kind.is_remove() && name == "connection.json" {
                inbox.send(|work| {
                    work.ids.insert(id.clone());
                });
            }
        }
        if let Some(ids) = self.files.get(parent).and_then(|files| files.get(name)) {
            inbox.send(|work| work.scripts(ids));
        }
    }
}

pub(super) struct Watches {
    native: Option<RecommendedWatcher>,
    storage: PathBuf,
    tree: PathBuf,
    routes: Arc<Mutex<Routes>>,
    dependencies: HashMap<String, BTreeSet<PathBuf>>,
    external: BTreeSet<PathBuf>,
    pub fallback: BTreeSet<String>,
}

impl Watches {
    pub fn new(root: &Path, inbox: Arc<Inbox>) -> Self {
        let routes = Arc::new(Mutex::new(Routes::default()));
        let paths = routes.clone();
        let storage = root.join("ambient-hooks");
        let safe_tree = crate::path_safety::real_child_path(root, &storage, false)
            .ok()
            .flatten();
        let tree = safe_tree.as_ref().unwrap_or(&storage).clone();
        let base = tree.clone();
        let handler = move |result: notify::Result<notify::Event>| {
            let event = match result {
                Ok(event) if !event.need_rescan() => event,
                _ => return inbox.send(|work| work.all = true),
            };
            if event.kind.is_access() {
                return;
            }
            let paths = paths.lock().unwrap();
            for path in event.paths {
                paths.route(&base, &path, event.kind, &inbox);
            }
        };
        let config = notify::Config::default()
            .with_event_kinds(notify::EventKindMask::CORE)
            .with_follow_symlinks(false);
        let native = safe_tree.and_then(|_| {
            let open = || -> notify::Result<_> {
                let mut watcher = RecommendedWatcher::new(handler, config)?;
                watcher.watch(&tree, RecursiveMode::Recursive)?;
                // Detect replacement of the tree itself, not just its children.
                watcher.watch(tree.parent().unwrap(), RecursiveMode::NonRecursive)?;
                Ok(watcher)
            };
            open()
                .inspect_err(|e| eprintln!("Cannot watch Hook tree; using polling: {e}"))
                .ok()
        });
        Self {
            native,
            storage,
            tree,
            routes,
            dependencies: HashMap::new(),
            external: BTreeSet::new(),
            fallback: BTreeSet::new(),
        }
    }

    pub fn available(&self) -> bool {
        self.native.is_some()
    }

    pub fn forget(&mut self, id: &str) {
        self.scripts(id, []);
        self.fallback.remove(id);
        self.routes
            .lock()
            .unwrap()
            .manifests
            .retain(|_, registered| registered != id);
    }

    pub fn manifest(&mut self, id: &str, dir: &Path) {
        self.fallback.remove(id);
        if self.native.is_none() {
            self.fallback.insert(id.into());
        }
        // The SQLite root may lack the Windows verbatim prefix or use a /tmp
        // alias. Match notifications in the canonical watcher's spelling.
        if let Ok(relative) = dir.strip_prefix(&self.storage) {
            self.routes
                .lock()
                .unwrap()
                .manifests
                .entry(self.tree.join(relative))
                .or_insert_with(|| id.into());
        }
    }

    fn unsubscribe(&mut self, id: &str, path: &Path) {
        let (Some(parent), Some(name)) = (path.parent(), path.file_name()) else {
            return;
        };
        let mut routes = self.routes.lock().unwrap();
        let Some(files) = routes.files.get_mut(parent) else {
            return;
        };
        if let Some(ids) = files.get_mut(name) {
            ids.remove(id);
            if ids.is_empty() {
                files.remove(name);
            }
        }
        if files.is_empty() {
            routes.files.remove(parent);
            // Some backends synchronize with the callback on unwatch.
            drop(routes);
            if self.external.remove(parent) {
                if let Some(native) = &mut self.native {
                    let _ = native.unwatch(parent);
                }
            }
        }
    }

    // Subscribe before checking existence, including when a script is being
    // installed after its manifest. Resolve parents so ../ and absolute aliases
    // share a watch; do not resolve the leaf that an editor may replace.
    pub fn scripts(&mut self, id: &str, files: impl IntoIterator<Item = PathBuf>) {
        let paths: BTreeSet<_> = files
            .into_iter()
            .filter_map(|file| {
                let parent = file.parent()?;
                let name = file.file_name()?;
                match parent.canonicalize() {
                    Ok(actual) => Some(actual.join(name)),
                    Err(_) => {
                        self.fallback.insert(id.into());
                        None
                    }
                }
            })
            .collect();
        if let Some(old) = self.dependencies.remove(id) {
            for path in old.difference(&paths) {
                self.unsubscribe(id, path);
            }
        }
        for path in &paths {
            let parent = path.parent().unwrap();
            if !parent.starts_with(&self.tree)
                && Some(parent) != self.tree.parent()
                && !self.external.contains(parent)
            {
                if self
                    .native
                    .as_mut()
                    .is_some_and(|native| native.watch(parent, RecursiveMode::NonRecursive).is_ok())
                {
                    self.external.insert(parent.into());
                } else {
                    self.fallback.insert(id.into());
                }
            }
            self.routes
                .lock()
                .unwrap()
                .files
                .entry(parent.into())
                .or_default()
                .entry(path.file_name().unwrap().into())
                .or_default()
                .insert(id.into());
        }
        if !paths.is_empty() {
            self.dependencies.insert(id.into(), paths);
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn ambient_watch_shared_listener_survives_replacement_and_unsubscribe() {
        let tmp = tempfile::tempdir().unwrap();
        let root = tmp.path().canonicalize().unwrap();
        fs::create_dir(root.join("ambient-hooks")).unwrap();
        let dir = root.join("project");
        fs::create_dir(&dir).unwrap();
        let inbox = Inbox::register(&root);
        let mut watches = Watches::new(&root, inbox.clone());
        let script = dir.join("shared script.js");
        let save =
            |content: &[u8]| crate::path_safety::write_file_no_follow(&script, content).unwrap();
        watches.scripts("first", [script.clone()]);
        watches.scripts("second", [script.clone()]);
        assert!(watches.fallback.is_empty());
        assert_eq!(watches.external.len(), 1);
        fs::write(dir.join("connection.json"), "ignored").unwrap();
        assert!(inbox.take(Duration::from_millis(150)).ids.is_empty());
        save(b"first");
        let work = inbox.take(Duration::from_secs(5));
        assert_eq!(work.ids, BTreeSet::from(["first".into(), "second".into()]));
        assert!(work.manifests.is_empty() && !work.drain);
        watches.scripts("first", []);
        save(b"replacement");
        let work = inbox.take(Duration::from_secs(5));
        assert_eq!(work.ids, BTreeSet::from(["second".into()]));
        watches.scripts("second", []);
        assert!(watches.external.is_empty());
    }

    #[test]
    fn ambient_watch_replacement_routes_only_to_the_matching_draft() {
        let tree = Path::new("ambient-hooks");
        let project = tree.join("project");
        let mut routes = Routes::default();
        for id in 0..50 {
            routes
                .manifests
                .insert(project.join(id.to_string()), id.to_string());
        }
        for kind in [
            EventKind::Modify(ModifyKind::Name(notify::event::RenameMode::From)),
            EventKind::Remove(notify::event::RemoveKind::Folder),
            EventKind::Create(notify::event::CreateKind::Folder),
        ] {
            let inbox = Inbox::default();
            routes.route(tree, &project.join("3"), kind, &inbox);
            let work = inbox.batch.into_inner().unwrap();
            assert!(!work.all);
            assert_eq!(work.replaced, BTreeSet::from(["3".into()]));
            assert_eq!(work.ids, work.replaced);
        }
    }

    fn expect_delivery(inbox: &Inbox, description: &str, mut matches: impl FnMut(&Batch) -> bool) {
        let deadline = std::time::Instant::now() + Duration::from_secs(5);
        loop {
            let remaining = deadline.saturating_duration_since(std::time::Instant::now());
            assert!(!remaining.is_zero(), "watcher missed {description}");
            if matches(&inbox.take(remaining)) {
                return;
            }
        }
    }

    #[test]
    fn ambient_watch_tree_routes_replaced_directories_without_per_draft_watches() {
        let tmp = tempfile::tempdir().unwrap();
        let root = tmp.path().canonicalize().unwrap();
        let project = root.join("ambient-hooks/project");
        for i in 0..50 {
            fs::create_dir_all(project.join(i.to_string()).join("scripts")).unwrap();
        }
        let inbox = Inbox::register(&root);
        let mut watches = Watches::new(&root, inbox.clone());
        for i in 0..50 {
            let id = i.to_string();
            let dir = project.join(&id);
            watches.manifest(&id, &dir);
            watches.scripts(&id, [dir.join("scripts/main.js")]);
        }
        assert!(watches.available() && watches.external.is_empty() && watches.fallback.is_empty());
        // Native batches can include unrelated setup mkdir events. Use a
        // destination that never existed during setup to prove fresh delivery.
        let dir = project.join("3");
        let moved = project.join("moved");
        watches.manifest("moved", &moved);
        fs::rename(&dir, &moved).unwrap();
        fs::create_dir(&dir).unwrap();
        let mut replaced = BTreeSet::new();
        expect_delivery(&inbox, "directory replacement", |work| {
            replaced.extend(work.replaced.iter().cloned());
            replaced.contains("3") && replaced.contains("moved")
        });
        fs::write(dir.join("hook.json"), "{}").unwrap();
        expect_delivery(&inbox, "new manifest", |work| work.manifests.contains("3"));
        watches.scripts("3", [root.join("absent/script.js")]);
        assert_eq!(watches.fallback, BTreeSet::from(["3".into()]));
    }
}
