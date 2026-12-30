//! Native execution resources. Device locks coordinate Pi^n instances for
//! this host user; they are not isolation from unrelated host applications.
pub use crate::environment_contract::{Device, Resources};
use crate::{
    native_runtime_storage,
    path_safety::real_child_path,
    process_control::{self, JobLimits},
    workspace,
};
use std::{
    fmt, fs,
    path::{Path, PathBuf},
    process::Command,
    time::Duration,
};
use uuid::Uuid;

/// The persisted contract describes a request, not permission to execute it.
/// Only admission checks this host and converts units for the native APIs.
pub(crate) struct ExecutionResources {
    limits: JobLimits,
    cuda: Option<CudaDevice>,
    pub(crate) initialize_timeout: Duration,
    pub(crate) result_timeout: Option<Duration>,
    pub(crate) output_limit: OutputLimit,
}

/// A managed command's per-stream budget. Discovery probes use a separate cap.
#[derive(Clone, Copy)]
pub(crate) struct OutputLimit(usize);

impl OutputLimit {
    pub(crate) const DEFAULT: Self = Self(4 * 1024 * 1024);

    pub(crate) fn checked(bytes: u64) -> Result<Self, String> {
        if !(Self::DEFAULT.0 as u64..=256 * 1024 * 1024).contains(&bytes) {
            return Err("Native output cap must be between 4 MiB and 256 MiB".into());
        }
        Ok(Self(bytes as usize))
    }

    pub(crate) fn bytes(self) -> usize {
        self.0
    }
}

impl Resources {
    pub fn validate(&self) -> Result<(), String> {
        ExecutionResources::check(Some(self)).map(drop)
    }
}

impl ExecutionResources {
    pub(crate) fn check(request: Option<&Resources>) -> Result<Self, String> {
        let defaults = Resources::default();
        let request = request.unwrap_or(&defaults);
        let limits = JobLimits::new(request.memory_bytes, request.cpu_rate)?;
        let timeout = |seconds| {
            if !(1..=365 * 24 * 3600).contains(&seconds) {
                return Err("Explicit native command timeout must be 1..31536000 seconds");
            }
            Ok(Duration::from_secs(seconds))
        };
        let initialize_timeout = timeout(request.initialize_timeout_seconds.unwrap_or(120))?;
        let result_timeout = request.result_timeout_seconds.map(timeout).transpose()?;
        let output_limit = request
            .max_output_bytes
            .map(OutputLimit::checked)
            .transpose()?
            .unwrap_or(OutputLimit::DEFAULT);
        let cuda = request
            .device
            .as_ref()
            .map(CudaDevice::try_from)
            .transpose()?;
        Ok(Self {
            limits,
            cuda,
            initialize_timeout,
            result_timeout,
            output_limit,
        })
    }

    pub(crate) fn has_cuda(&self) -> bool {
        self.cuda.is_some()
    }

    pub(crate) fn supports(&self, requirement: &str) -> bool {
        match requirement {
            "cpu-quota" => self.limits.has_cpu_limit(),
            "memory-quota" => self.limits.has_memory_limit(),
            "cuda" | "device-leases" => self.has_cuda(),
            _ => false,
        }
    }

    pub(crate) fn device_identity(&self) -> Result<Option<Vec<String>>, String> {
        self.cuda.as_ref().map(CudaDevice::identity).transpose()
    }

    pub(crate) fn bind(&self, command: &mut Command) -> Result<(), String> {
        if let Some(cuda) = &self.cuda {
            let binding = Device {
                backend: "cuda".into(),
                ids: cuda.ids.iter().map(ToString::to_string).collect(),
                probe: cuda.probe.to_string_lossy().into_owned(),
            };
            command.env(
                "PI_N_ACCELERATOR_BINDING",
                serde_json::to_string(&binding).map_err(|e| e.to_string())?,
            );
        }
        Ok(())
    }

    /// Checkout, execution and settlement share one lease. Acquire under the
    /// selected limits so even the device probe runs inside the writer's scope.
    pub(crate) fn with_execution_scope<T, E: From<String>>(
        self,
        work: impl FnOnce(Self) -> Result<T, E>,
    ) -> Result<T, E> {
        process_control::with_resource_limits(self.limits, || {
            let _lease = self.cuda.as_ref().map(CudaDevice::acquire).transpose()?;
            work(self)
        })
    }
}

#[derive(Clone, Copy, Debug, Eq, Ord, PartialEq, PartialOrd)]
struct GpuId(Uuid);

impl GpuId {
    fn parse(value: &str) -> Result<Self, String> {
        value
            .strip_prefix("GPU-")
            .filter(|uuid| uuid.len() == 36)
            .and_then(|uuid| Uuid::parse_str(uuid).ok())
            .map(Self)
            .ok_or_else(|| "CUDA devices must be distinct exact GPU UUIDs".into())
    }

    fn selection(raw: &[String]) -> Result<Vec<Self>, String> {
        if !(1..=8).contains(&raw.len()) {
            return Err("CUDA needs between 1 and 8 explicit GPU UUIDs".into());
        }
        let mut ids = Vec::with_capacity(raw.len());
        for value in raw {
            let id = Self::parse(value)?;
            if ids.contains(&id) {
                return Err("CUDA devices must be distinct exact GPU UUIDs".into());
            }
            ids.push(id);
        }
        Ok(ids)
    }
}

impl fmt::Display for GpuId {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        write!(f, "GPU-{}", self.0)
    }
}

struct CudaDevice {
    // Visibility order is part of the request; sort only the lock keys.
    ids: Vec<GpuId>,
    probe: PathBuf,
}

impl TryFrom<&Device> for CudaDevice {
    type Error = String;

    fn try_from(device: &Device) -> Result<Self, String> {
        if device.backend != "cuda" || !cfg!(any(windows, target_os = "linux")) {
            return Err(format!(
                "Native accelerator backend not implemented on this host: {}; no CPU/OS fallback",
                device.backend
            ));
        }
        let probe = PathBuf::from(&device.probe);
        if !probe.is_absolute() || !probe.is_file() {
            return Err(
                "CUDA needs explicit UUIDs and an existing absolute native nvidia-smi probe".into(),
            );
        }
        Ok(Self {
            ids: GpuId::selection(&device.ids)?,
            probe,
        })
    }
}

impl CudaDevice {
    fn acquire(&self) -> Result<DeviceLease, String> {
        let lease = acquire_ids(&lease_parent()?, &self.ids)?;
        self.identity()?;
        Ok(lease)
    }

    /// Stable native device evidence becomes part of D, not transient telemetry.
    fn identity(&self) -> Result<Vec<String>, String> {
        let mut command = Command::new(&self.probe);
        command
            .args([
                "--query-gpu=uuid,name,driver_version",
                "--format=csv,noheader",
            ])
            .env_clear();
        // Windows NVML locates native driver components through ProgramFiles;
        // these are OS installation roots, not inherited business PATH/secrets.
        for name in [
            "SystemRoot",
            "WINDIR",
            "ProgramFiles",
            "ProgramW6432",
            "TEMP",
            "TMP",
        ] {
            if let Some(value) = std::env::var_os(name) {
                command.env(name, value);
            }
        }
        let output = crate::environment::controlled_output(command)?;
        let output = String::from_utf8(output).map_err(|e| e.to_string())?;
        let mut selected = Vec::new();
        for id in &self.ids {
            let id = id.to_string();
            let row = output
                .lines()
                .find(|row| {
                    row.split(',')
                        .next()
                        .is_some_and(|key| key.trim().eq_ignore_ascii_case(&id))
                })
                .ok_or_else(|| {
                    format!("Requested native CUDA device unavailable: {id}; no substitute")
                })?;
            let fields: Vec<_> = row.split(',').map(str::trim).collect();
            if fields.len() != 3 || fields.iter().any(|value| value.is_empty()) {
                return Err("Invalid native accelerator identity probe".into());
            }
            selected.push(fields.join(","));
        }
        selected.sort();
        Ok(selected)
    }
}

#[derive(Debug)]
#[must_use = "dropping the lease releases all devices"]
struct DeviceLease {
    _files: Vec<fs::File>,
}

fn lease_parent() -> Result<PathBuf, String> {
    // Shared across data roots, not a per-Run/data-root pseudo-lease.
    let parent = workspace::host_cache_root().join("pi-n-device-leases");
    fs::create_dir_all(&parent).map_err(|e| e.to_string())?;
    real_child_path(
        parent.parent().ok_or("Missing device lease parent")?,
        &parent,
        false,
    )?;
    Ok(parent)
}

fn acquire_ids(parent: &Path, ids: &[GpuId]) -> Result<DeviceLease, String> {
    match try_acquire_ids(parent, ids)? {
        LeaseAttempt::Acquired(lease) => Ok(lease),
        LeaseAttempt::Busy(id) => Err(format!(
            "Native CUDA device lease busy: {id}; retry when the current writer drains"
        )),
    }
}

enum LeaseAttempt {
    Acquired(DeviceLease),
    Busy(GpuId),
}

fn try_acquire_ids(parent: &Path, ids: &[GpuId]) -> Result<LeaseAttempt, String> {
    let mut keys = ids.to_vec();
    keys.sort();
    let mut files = Vec::new();
    for id in keys {
        let path = parent.join(format!("cuda-gpu-{}.lock", id.0));
        real_child_path(parent, &path, true)?;
        let Some(file) = native_runtime_storage::lock_file(&path, false)? else {
            return Ok(LeaseAttempt::Busy(id));
        };
        files.push(file);
    }
    Ok(LeaseAttempt::Acquired(DeviceLease { _files: files }))
}

/// The trusted project must actually compute and synchronize through PyTorch;
/// finding nvidia-smi is only admission evidence, never framework acceptance.
pub(crate) const CUDA_PROOF: &str = r#"import json,os,torch
assert torch.cuda.is_available(), 'Declared CUDA unavailable; CPU fallback forbidden'
assert torch.version.cuda is not None and torch.version.hip is None
ids=os.environ['CUDA_VISIBLE_DEVICES'].split(',')
assert torch.cuda.device_count()==len(ids), 'Device visibility differs from the lease'
proof=[]
for i in range(len(ids)):
    p=torch.cuda.get_device_properties(i)
    actual=str(getattr(p,'uuid',''))
    actual='GPU-'+actual.removeprefix('GPU-')
    assert actual.lower()==ids[i].lower(), 'Computed device UUID differs from the lease; no substitute'
    x=torch.arange(1024,device='cuda:'+str(i),dtype=torch.int64)
    y=(x*x).sum()
    torch.cuda.synchronize(i)
    assert y.item()==sum(k*k for k in range(1024))
    proof.append({'id':ids[i],'actualId':actual,'name':p.name,'capability':list(torch.cuda.get_device_capability(i)),'sum':y.item()})
print(json.dumps({'backend':'cuda','framework':torch.__version__,'runtime':torch.version.cuda,'devices':proof},sort_keys=True))
"#;

#[cfg(test)]
mod tests {
    use super::*;

    fn with_execution_scope<T>(
        request: Option<&Resources>,
        work: impl FnOnce(ExecutionResources) -> Result<T, String>,
    ) -> Result<T, String> {
        ExecutionResources::check(request)?.with_execution_scope(work)
    }

    #[test]
    fn execution_scope_checks_requests_before_work_and_applies_native_units() {
        with_execution_scope(None, |resources| {
            assert_eq!(resources.initialize_timeout, Duration::from_secs(120));
            assert_eq!(resources.result_timeout, None);
            assert_eq!(resources.output_limit.bytes(), 4 * 1024 * 1024);
            Ok::<_, String>(())
        })
        .unwrap();

        let mut request = Resources {
            initialize_timeout_seconds: Some(1),
            result_timeout_seconds: Some(31_536_000),
            max_output_bytes: Some(256 * 1024 * 1024),
            ..Default::default()
        };
        with_execution_scope(Some(&request), |resources| {
            assert_eq!(resources.initialize_timeout, Duration::from_secs(1));
            assert_eq!(
                resources.result_timeout,
                Some(Duration::from_secs(31_536_000))
            );
            assert_eq!(resources.output_limit.bytes(), 256 * 1024 * 1024);
            Ok::<_, String>(())
        })
        .unwrap();

        request.result_timeout_seconds = Some(31_536_001);
        let result: Result<(), String> = with_execution_scope(Some(&request), |_| {
            panic!("invalid resources must not start a writer")
        });
        assert!(result.unwrap_err().contains("timeout"));
    }

    #[test]
    fn gpu_selection_preserves_visibility_order_and_rejects_aliases() {
        let first = GpuId(Uuid::from_u128(0xabcd));
        let second = GpuId(Uuid::from_u128(1));
        let upper = first.to_string().to_ascii_uppercase();
        assert_eq!(
            GpuId::selection(&[upper.clone(), second.to_string()]).unwrap(),
            [first, second]
        );
        assert!(GpuId::selection(&[upper, first.to_string()]).is_err());
        assert!(GpuId::selection(&[format!("GPU-{}", first.0.simple())]).is_err());
        assert!(GpuId::selection(&[]).is_err());
        let too_many: Vec<_> = (0..9)
            .map(|n| GpuId(Uuid::from_u128(n)).to_string())
            .collect();
        assert!(GpuId::selection(&too_many).is_err());
    }

    /// `flock` is per open file description and `fork` shares it, so a
    /// concurrently forked child (any test that spawns a process) can still
    /// hold an inherited description for a moment after this process drops it.
    /// Require the lease to be free, but allow that brief window: a real fd leak
    /// never releases, so it still fails.
    fn acquire_released(root: &Path, ids: &[GpuId]) -> DeviceLease {
        let deadline = std::time::Instant::now() + std::time::Duration::from_secs(10);
        loop {
            match try_acquire_ids(root, ids) {
                Ok(LeaseAttempt::Acquired(lease)) => return lease,
                Ok(LeaseAttempt::Busy(_)) if std::time::Instant::now() < deadline => {
                    std::thread::sleep(std::time::Duration::from_millis(20));
                }
                Ok(LeaseAttempt::Busy(id)) => panic!("Device lease was not released: {id}"),
                Err(error) => panic!("Device leases were not released: {error}"),
            }
        }
    }

    #[test]
    fn leases_are_exclusive_across_threads_and_release_partial_multi_device_acquisition() {
        let root = tempfile::tempdir().unwrap();
        let [a, b] = [GpuId(Uuid::from_u128(1)), GpuId(Uuid::from_u128(2))];
        let held = acquire_ids(root.path(), std::slice::from_ref(&b)).unwrap();
        let conflict = acquire_ids(root.path(), &[b, a]).unwrap_err();
        assert!(
            conflict.contains("busy"),
            "expected lease conflict, got: {conflict}"
        );
        // The rejected multi-device attempt must release the device it already
        // took, so a single-device acquisition of it succeeds again.
        let a_lease = acquire_released(root.path(), std::slice::from_ref(&a));
        let path = root.path().to_path_buf();
        assert!(
            std::thread::spawn(move || acquire_ids(&path, &[b]).is_err())
                .join()
                .unwrap()
        );
        drop(held);
        drop(a_lease);
        drop(acquire_released(root.path(), &[a, b]));
    }
    #[test]
    fn lease_subprocess() {
        let Some(root) = std::env::var_os("PI_N_TEST_DEVICE_LEASE_ROOT") else {
            return;
        };
        let root = PathBuf::from(root);
        let id = GpuId::parse(&std::env::var("PI_N_TEST_DEVICE_LEASE_ID").unwrap()).unwrap();
        let _lease = acquire_ids(&root, &[id]).unwrap();
        fs::write(root.join("ready"), "leased").unwrap();
        std::thread::sleep(std::time::Duration::from_secs(30));
    }

    #[test]
    fn device_leases_coordinate_native_processes_and_release_after_crash() {
        let root = tempfile::tempdir().unwrap();
        let id = GpuId(Uuid::new_v4());
        let mut child = Command::new(std::env::current_exe().unwrap())
            .args([
                "--exact",
                "environment_resources::tests::lease_subprocess",
                "--nocapture",
            ])
            .env("PI_N_TEST_DEVICE_LEASE_ROOT", root.path())
            .env("PI_N_TEST_DEVICE_LEASE_ID", id.to_string())
            .stdout(std::process::Stdio::null())
            .stderr(std::process::Stdio::inherit())
            .spawn()
            .unwrap();
        let ready = std::time::Instant::now();
        while !root.path().join("ready").exists()
            && ready.elapsed() < std::time::Duration::from_secs(10)
        {
            if child.try_wait().unwrap().is_some() {
                panic!("Lease subprocess exited before acquisition");
            }
            std::thread::sleep(std::time::Duration::from_millis(10));
        }
        let acquired = root.path().join("ready").exists();
        let busy = acquired
            && matches!(try_acquire_ids(root.path(), std::slice::from_ref(&id)), Ok(LeaseAttempt::Busy(key)) if key == id);
        child.kill().unwrap();
        child.wait().unwrap();
        assert!(
            acquired && busy,
            "Independent native process must hold the same exclusive lease"
        );
        drop(acquire_released(root.path(), &[id]));
    }

    #[cfg(windows)]
    fn native_memory_probe(program: &str, count: usize) -> Command {
        // `exit` can precede pipe drain. Await `close` and use exitCode so the
        // parent also flushes its asynchronous Windows stdout/stderr writes.
        const SUPERVISOR: &str = r#"const{spawn}=require('node:child_process'),{writeSync}=require('node:fs');
const program=process.argv[1],count=Number(process.argv[2]),probes=[];
let left=count,attempted=0,failed=false;
for(let i=0;i<count;i++){
  const child=spawn(process.execPath,['-e',program],{stdio:['ignore','pipe','pipe','ipc']});
  const probe={child,ready:false,attempted:false}; probes.push(probe);
  const finishAttempt=()=>{
    if(probe.attempted)return;
    probe.attempted=true;
    if(++attempted===count)for(const p of probes)if(p.ready&&p.child.connected)p.child.send('RELEASE');
  };
  child.stdout.pipe(process.stdout); child.stderr.pipe(process.stderr);
  child.once('message',message=>{
    if(message!=='ALLOCATED'){writeSync(2,'PROBE_PROTOCOL_FAILED\n');failed=true;child.kill();return}
    probe.ready=true; finishAttempt();
  });
  child.on('error',error=>{failed=true;writeSync(2,'PROBE_CHILD_ERROR '+error.message+'\n')});
  child.once('close',(code,signal)=>{
    if(code!==0){failed=true;writeSync(2,'DESCENDANT_FAILED code='+code+' signal='+signal+'\n')}
    finishAttempt();
    if(--left===0)process.exitCode=failed?19:0;
  });
}"#;
        let mut command = Command::new(crate::native::trusted_node().unwrap());
        command.args(["-e", SUPERVISOR, program, &count.to_string()]);
        command
    }

    #[cfg(windows)]
    #[test]
    fn windows_job_memory_probe_drains_child_failure_diagnostics() {
        let program = r#"process.stderr.write('EXPECTED_CHILD_FAILURE\n'.repeat(100)+'EXPECTED_DIAGNOSTICS_DRAINED\n',()=>process.exit(23))"#;
        let error =
            crate::environment::controlled_output(native_memory_probe(program, 1)).unwrap_err();
        assert_eq!(
            error.matches("EXPECTED_CHILD_FAILURE").count(),
            100,
            "{error}"
        );
        assert!(error.contains("EXPECTED_DIAGNOSTICS_DRAINED"), "{error}");
        assert!(error.contains("DESCENDANT_FAILED code=23"), "{error}");
        assert!(
            !error.contains("QUOTA_ALLOCATION_FAILED") && !error.contains("out of memory"),
            "An ordinary child failure is not quota evidence: {error}"
        );
    }

    #[cfg(windows)]
    #[test]
    fn windows_job_memory_limit_covers_combined_native_descendants() {
        // One descendant plus its parent fits the 384 MiB ceiling. Two 220 MiB
        // descendants must fail against the aggregate Job, not per-process RSS.
        // Keep every successful allocation alive until all siblings have tried;
        // a fixed sleep can release memory too early on an overloaded CI host.
        // Request one large allocation: filling the Job in 1 MiB increments can
        // starve V8's failure path and cause a silent STATUS_STACK_OVERFLOW.
        let program = r#"const{writeSync}=require('node:fs');let allocation;
const deadline=setTimeout(()=>{writeSync(2,'PROBE_RELEASE_TIMED_OUT\n');process.exit(24)},30000);
process.once('message',message=>{
  if(message!=='RELEASE'){writeSync(2,'PROBE_PROTOCOL_FAILED\n');process.exit(25)}
  writeSync(1,'READY '+(allocation.length/(1024*1024))+'\n'); clearTimeout(deadline); process.disconnect();
});
try{allocation=Buffer.alloc(220*1024*1024,1)}
catch(error){writeSync(2,'QUOTA_ALLOCATION_FAILED '+error+'\n');clearTimeout(deadline);process.exitCode=23;process.disconnect()}
if(allocation)process.send('ALLOCATED');"#;
        let output =
            crate::environment::controlled_output(native_memory_probe(program, 2)).unwrap();
        assert_eq!(
            String::from_utf8(output)
                .unwrap()
                .matches("READY 220")
                .count(),
            2
        );
        let resources = Resources {
            memory_bytes: Some(384 * 1024 * 1024),
            ..Default::default()
        };
        let single = with_execution_scope(Some(&resources), |_| {
            crate::environment::controlled_output(native_memory_probe(program, 1))
        })
        .expect("The same aggregate quota must admit one descendant");
        assert_eq!(
            String::from_utf8(single)
                .unwrap()
                .matches("READY 220")
                .count(),
            1
        );
        let result = with_execution_scope(Some(&resources), |_| {
            crate::environment::controlled_output(native_memory_probe(program, 2))
        });
        let error = result.unwrap_err();
        assert!(
            (error.contains("QUOTA_ALLOCATION_FAILED") || error.contains("out of memory"))
                && !error.contains("SyntaxError"),
            "Expected a descendant quota failure, got {error}"
        );
        // TLS must not leak a quota into subsequent writers or metadata probes.
        let mut command = Command::new(crate::native::trusted_node().unwrap());
        command.args([
            "-e",
            "const a=Buffer.alloc(450*1024*1024,1);console.log(a.length)",
        ]);
        assert!(crate::environment::controlled_output(command).is_ok());
    }

    #[cfg(windows)]
    #[test]
    fn windows_job_cpu_hard_cap_bounds_aggregate_native_descendant_work() {
        let cpus = std::thread::available_parallelism().unwrap().get() as u32;
        let script = r#"const{spawn}=require('node:child_process');
const work="const start=Date.now(),cpu=process.cpuUsage();let x=0;while(Date.now()-start<3000)x+=Math.sin(x+1);const used=process.cpuUsage(cpu);console.log(JSON.stringify({ms:(used.user+used.system)/1000,x}))";
Promise.all([0,1].map(()=>new Promise((resolve,reject)=>{let out='';const c=spawn(process.execPath,['-e',work],{stdio:['ignore','pipe','inherit']});c.stdout.on('data',v=>out+=v);c.on('exit',code=>code===0?resolve(JSON.parse(out)):reject(Error('child failed')))}))).then(v=>console.log(JSON.stringify(v)),e=>{console.error(e);process.exit(1)})"#;
        let run = |resources: Option<&Resources>| {
            let mut command = Command::new(crate::native::trusted_node().unwrap());
            command.args(["-e", script]);
            let output = with_execution_scope(resources, |_| {
                crate::environment::controlled_output(command)
            })
            .unwrap();
            let values: Vec<serde_json::Value> = serde_json::from_slice(&output).unwrap();
            values
                .iter()
                .map(|value| value["ms"].as_f64().unwrap())
                .sum::<f64>()
        };
        let unlimited = run(None);
        let resources = Resources {
            cpu_rate: Some((5000 / cpus).max(1)),
            ..Default::default()
        };
        let limited = run(Some(&resources));
        eprintln!("Native Job CPU proof: logical CPUs={cpus}, rate={}, descendant CPU ms: unlimited={unlimited:.0}, limited={limited:.0}", resources.cpu_rate.unwrap());
        assert!(
            limited < 3000.0 && limited < unlimited * 0.8,
            "Aggregate CPU hard cap did not constrain both descendants"
        );
    }

    #[test]
    fn strong_resource_requirements_are_validated_not_guessed() {
        assert!(Resources {
            cpu_rate: Some(0),
            ..Resources::default()
        }
        .validate()
        .is_err());
        assert!(Resources {
            memory_bytes: Some(1),
            ..Resources::default()
        }
        .validate()
        .is_err());
        assert!(Resources {
            result_timeout_seconds: Some(0),
            ..Resources::default()
        }
        .validate()
        .is_err());
        assert!(Resources {
            max_output_bytes: Some(1024),
            ..Resources::default()
        }
        .validate()
        .is_err());
        let executable = crate::native::trusted_node()
            .unwrap()
            .to_string_lossy()
            .into_owned();
        for ids in [vec![], vec!["0".into()], vec!["GPU-invalid".into()]] {
            assert!(Resources {
                device: Some(Device {
                    backend: "cuda".into(),
                    ids,
                    probe: executable.clone()
                }),
                ..Resources::default()
            }
            .validate()
            .is_err());
        }
    }
}
