#!/usr/bin/env python3
"""Run one clean pi-n Direct task through its native source engine over Pi RPC.

The caller supplies isolated HOME and PI_CODING_AGENT_DIR with its own login.
Pass a trusted disposable worktree without local instructions or plugins.
All output is private. events.jsonl and sessions may contain user/model data.
"""
import argparse
import json
import os
from pathlib import Path
import queue
import subprocess
import sys
import threading
import time


def main():
    ap = argparse.ArgumentParser(description=__doc__)
    for key in ('repo', 'cwd', 'output', 'prompt-file'):
        ap.add_argument('--' + key, type=Path, required=True)
    ap.add_argument('--model', default='gpt-6.3-astra', help='Pi model id. gpt-6.3 is shorthand for gpt-6.3-astra.')
    ap.add_argument('--provider', default='openai-codex')
    ap.add_argument('--thinking', default='low')
    ap.add_argument('--timeout', type=int, default=600, help='Whole task timeout in seconds.')
    args = ap.parse_args()
    if not os.getenv('PI_CODING_AGENT_DIR') or not os.getenv('HOME'):
        ap.error('Supply isolated HOME and PI_CODING_AGENT_DIR.')
    cwd, out, root = (x.resolve() for x in (args.cwd, args.output, args.repo))
    model = 'gpt-6.3-astra' if args.model == 'gpt-6.3' else args.model
    prompt = args.prompt_file.read_text(encoding='utf8')
    if not prompt.strip():
        ap.error('Empty prompt.')
    os.umask(0o077)
    out.mkdir(exist_ok=True, parents=True)
    sessions = out / 'sessions'
    sessions.mkdir()
    # engine/headless/pi-rpc.mjs workerEnvironment and engine/global-extensions.ts
    # map this source execution role to Direct, including its bundled extensions.
    env = {k: v for k, v in os.environ.items() if not k.startswith(('PI_N_', 'T3_ACP_MCP_'))}
    for name in ('PI_MODEL', 'PI_PROVIDER', 'PI_SESSION_FILE', 'PI_SESSION_ID',
                 'PI_THINKING', 'PI_REASONING_LEVEL', 'GIT_DIR', 'GIT_WORK_TREE',
                 'GIT_INDEX_FILE', 'GIT_COMMON_DIR', 'GIT_OBJECT_DIRECTORY', 'GIT_ALTERNATE_OBJECT_DIRECTORIES'):
        env.pop(name, None)
    env.update(PWD=str(cwd), PI_N_MODE='node', PI_N_AGENT_KIND='serial',
               PI_N_EXECUTION_KIND='source', PI_N_ORIGINAL_ROOT=str(cwd),
               PI_N_WORKSPACE_ROOT=str(cwd), PI_N_SOURCE_ALIAS=str(cwd))
    # Same RPC options as backend/src/engine/launch/command.rs for an approved project.
    cmd = ['node', str(root / 'engine/entrypoint.mjs'), '--mode', 'rpc',
           '--no-prompt-templates', '--no-themes', '--approve', '--session-dir',
           str(sessions), '--model', args.provider + '/' + model, '--thinking', args.thinking]
    meta = dict(role='direct', transport='rpc', calls=[], tool_executions=[], commands=[],
                system_tools=[], system_tool_changes=[], success=False)
    lines = queue.Queue()
    with (out / 'events.jsonl').open('xb') as log, (out / 'stderr.log').open('xb') as err:
        proc = subprocess.Popen(cmd, cwd=cwd, env=env, stdout=subprocess.PIPE,
                                stdin=subprocess.PIPE, stderr=err)
        def reader():
            for data in proc.stdout:
                lines.put(data)
            lines.put(None)
        threading.Thread(target=reader, daemon=True).start()
        def send(kind, **fields):
            request = dict(type=kind, id=kind, **fields)
            proc.stdin.write((json.dumps(request, ensure_ascii=False) + '\n').encode())
            proc.stdin.flush()
        deadline = time.monotonic() + args.timeout
        settled = pending = waking = sent = stat_sent = False
        active = set()
        final = {}
        try:
            send('get_state')
            send('get_commands')
            while True:
                try:
                    raw = lines.get(timeout=max(0, deadline - time.monotonic()))
                except queue.Empty:
                    raise TimeoutError('Timed out waiting for Direct.') from None
                if raw is None:
                    raise RuntimeError('Direct exited before session settlement. Check private stderr.log.')
                log.write(raw)
                log.flush()
                event = json.loads(raw)
                kind = event.get('type')
                msg = event.get('message', {})
                if kind == 'response':
                    if not event['success']:
                        raise RuntimeError('RPC command failed. Check private events.jsonl.')
                    name, data = event['command'], event.get('data', {})
                    if name == 'get_state':
                        actual = data['model']
                        meta.update(model=actual['id'], provider=actual['provider'], api=actual['api'],
                                    thinking=data['thinkingLevel'])
                        if (meta['provider'], meta['model'], meta['thinking']) != (args.provider, model, args.thinking):
                            raise RuntimeError('Direct picked an unexpected provider, model or thinking level.')
                    elif name == 'get_commands':
                        meta['commands'] = [c['name'] for c in data['commands']]
                    elif name == 'get_session_stats':
                        meta['stats'] = {key: data[key] for key in ('tokens', 'assistantMessages', 'toolCalls', 'toolResults')}
                        break
                    if 'model' in meta and meta['commands'] and not sent:
                        sent = True
                        send('prompt', message=prompt)
                elif kind == 'entry_appended':
                    entry = event.get('entry', {})
                    if entry.get('customType') == 'pi-n:code-mode':
                        meta['code_mode'] = entry['data']
                elif kind == 'message_end':
                    if msg.get('role') == 'system':
                        added = [t['name'] for t in msg.get('toolsAdded', [])]
                        removed = msg.get('toolsRemoved', [])
                        if added or removed:
                            meta['system_tool_changes'].append(dict(added=added, removed=removed))
                            active.difference_update(removed)
                            active.update(added)
                            meta['system_tools'] = sorted(active)
                    if msg.get('role') == 'assistant':
                        final = msg
                        meta['calls'].append({k: msg.get(k) for k in ('model', 'provider', 'stopReason', 'usage')})
                elif kind == 'tool_execution_start':
                    meta['tool_executions'].append(event.get('toolName'))
                elif kind == 'extension_error':
                    raise RuntimeError('Direct extension failed. See private events.jsonl.')
                # Mirror engine/headless/turn.mjs. A background job can trigger
                # another agent run after an earlier agent_settled.
                elif kind == 'agent_start':
                    settled = False
                    final = {}
                elif kind == 'agent_settled':
                    if event.get('aborted'):
                        raise RuntimeError('Direct was aborted.')
                    settled = True
                elif kind == 'pi_n_bash_jobs':
                    pending = bool(event.get('pending'))
                    waking = bool(event.get('waking'))
                    if event.get('failed') or event.get('storageFailed'):
                        raise RuntimeError('Direct background job delivery failed.')
                if settled and not pending and not waking and not stat_sent:
                    stat_sent = True
                    send('get_session_stats')
            if not final or final.get('stopReason') != 'stop':
                raise RuntimeError('Direct ended without a completed assistant reply. See private events.jsonl.')
            if any((c['provider'], c['model']) != (args.provider, model) for c in meta['calls']):
                raise RuntimeError('Unexpected model in assistant events.')
            text = '\n'.join(b['text'] for b in final['content'] if b['type'] == 'text')
            (out / 'final.txt').write_text(text, encoding='utf8')
            proc.stdin.close()
            if proc.wait(timeout=15):
                raise RuntimeError('Direct RPC exited with an error. See private stderr.log.')
            meta['success'] = True
        finally:
            if proc.poll() is None:
                proc.terminate()
                try:
                    proc.wait(timeout=5)
                except subprocess.TimeoutExpired:
                    proc.kill()
                    proc.wait()
            (out / 'meta.json').write_text(json.dumps(meta, indent=2) + '\n', encoding='utf8')


if __name__ == '__main__':
    main()
