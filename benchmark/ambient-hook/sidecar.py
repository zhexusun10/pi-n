"""Isolated real Direct sessions. No provider fallback, user projects or live desktop DB."""
import contextlib
import json
import os
from pathlib import Path
import shutil
import subprocess
import sys
import tempfile
import time
import urllib.request

ROOT = Path(__file__).resolve().parents[2]
sys.path.insert(0, str(ROOT))
from benchmark.run import PiNClient
PROVIDER, MODEL, LEVEL = 'openai-codex', 'gpt-6-luna', 'max'
PROFILE = {'model': f'{PROVIDER}/{MODEL}', 'thinkingLevel': LEVEL}


def post(url, body, headers=None):
    req = urllib.request.Request(url, json.dumps(body, ensure_ascii=False).encode(),
                                 headers={'Content-Type': 'application/json', **(headers or {})})
    with urllib.request.urlopen(req, timeout=120) as response:
        return json.load(response)


def until(fn, seconds=240):
    start = time.monotonic()
    while time.monotonic() - start < seconds:
        result = fn()
        if result:
            return result
        time.sleep(.3)
    raise TimeoutError('timed out waiting for ' + fn.__name__)


class Backend:
    def __init__(self, base, client):
        self.base = base
        self.client = client

    def api(self, name, **body):
        return self.client.call(name, body, timeout=120)

    def save_profile(self, repo, profile):
        config = self.api('bootstrap', detail='metadata')['config']
        return self.api('save_config', config={**config, 'repository': str(repo), **profile})

    def hook_draft(self, repo, source_run_id):
        # An unbound draft omits the optional ID; null is not a Run identity.
        binding = {} if source_run_id is None else {"sourceRunId": source_run_id}
        return self.api('ambient_hook_draft', repository=str(repo), modelCatalog=True, **binding)

    def start(self, repo, goal):
        return self.api('plan_goal', goal=goal, config={'repository': str(repo), **PROFILE}, mode='serial')['runId']

    def settled(self, run):
        def terminal():
            state = self.api('snapshot', runId=run)
            if state['phase'] in ('needs_attention', 'paused', 'planning_failed', 'publication_failed'):
                raise RuntimeError('Direct failed: ' + str([n.get('error') for n in state['nodes'].values() if n.get('error')])[:400])
            return state if state['phase'] == 'completed' else None
        return until(terminal)

    def messages(self, state):
        # Continued Direct sessions may reuse the original execution directory.
        ids = {e['sessionId'] for e in state['executions']}
        rows = {}
        for f in (self.base/'data'/'sessions').glob('*/*.jsonl'):
            if not any(i in f.name for i in ids):
                continue
            for line in f.read_text(encoding='utf-8').splitlines():
                r = json.loads(line)
                msg = r.get('message', {})
                if msg.get('role') != 'assistant':
                    continue
                if (msg.get('provider'), msg.get('model'), msg.get('thinkingLevel')) != (PROVIDER, MODEL, LEVEL):
                    raise RuntimeError('observed model or thinking level differs from required profile')
                if msg.get('providerThinkingLevel') != LEVEL:
                    raise RuntimeError('observed provider reasoning effort differs from required profile')
                if msg.get('stopReason') in ('error', 'aborted') or not msg.get('responseId'):
                    raise RuntimeError('no valid provider response: ' + str(msg.get('errorMessage', ''))[:240])
                rows[msg['responseId']] = {k: msg['usage'][k] for k in ('input','output','cacheRead','cacheWrite','totalTokens')}
        if not rows:
            raise RuntimeError('no attributable provider usage records')
        return rows


@contextlib.contextmanager
def sidecar(*, credentials=True):
    with tempfile.TemporaryDirectory(prefix='pin-hook-bench-', ignore_cleanup_errors=True) as temp, tempfile.TemporaryDirectory(prefix='pin-provider-') as provider_dir:
        base = Path(temp)
        agent = Path(provider_dir)
        # Only the requested provider; never copy credentials to reports or the fixture project.
        if credentials:  # Model-free filesystem/transport controls need no account.
            source = Path(os.getenv('AMBIENT_BENCH_AUTH', str(Path.home()/'.pi/agent/auth.json')))
            with open(agent/'auth.json', 'x', opener=lambda p, f: os.open(p, f, 0o600)) as out:
                json.dump({PROVIDER: json.loads(source.read_text(encoding='utf-8'))[PROVIDER]}, out)
        env = {k:v for k,v in os.environ.items() if not k.startswith(('PI_', 'AMBIENT_BENCH_'))}
        for role in ('NODE_AGENT', 'PLANNER', 'MERGER'):
            env[role+'_MODEL'] = PROFILE['model']
            env[role+'_THINKING'] = LEVEL
        env.update(PI_N_DATA_DIR=str(base/'data'), PI_N_PORT='0', PI_CODING_AGENT_DIR=str(agent),
                   PI_N_INSTALLATION_ROOT=str(ROOT), PI_N_NODE_PATH=shutil.which('node'))
        exe = os.getenv('AMBIENT_BENCH_BINARY') or ROOT/'backend/target/debug'/('pi-n.exe' if os.name=='nt' else 'pi-n')
        with (base/'backend.log').open('w', encoding='utf-8') as log:
            child = subprocess.Popen([exe, '--ready-protocol', '--stdin-shutdown'], env=env, cwd=ROOT,
                                     stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=log, text=True, encoding='utf-8')
            try:
                ready = json.loads(child.stdout.readline())
                assert ready['type'] == 'pi_n_ready'
                yield Backend(base, PiNClient(ready['port'], exe))
            finally:
                child.stdin.close()
                try:
                    child.wait(timeout=20)
                except subprocess.TimeoutExpired:
                    child.kill(); child.wait()
                child.stdout.close()
                (agent/'auth.json').unlink(missing_ok=True)


if __name__ == '__main__':
    with sidecar() as b:
        repo = b.base/'project'; repo.mkdir()
        catalog = b.api('provider_auth', version=1, operation='catalog')['models']
        if not any(m['provider'] == PROVIDER and m['id'] == MODEL and m['available'] and LEVEL in m['thinkingLevels'] for m in catalog):
            raise RuntimeError('Required model unavailable; refusing to substitute')
        run = b.start(repo, '只回复 OK。')
        usage = b.messages(b.settled(run))
        draft = b.hook_draft(repo, run)
        assert draft['currentRunId'] == run and all(Path(draft[k]).exists() for k in ('localData','sourceLogPath','modelCatalogPath'))
        print(json.dumps({'preflight': list(usage.values()), 'verified': PROFILE, 'draft':sorted(draft)}))
