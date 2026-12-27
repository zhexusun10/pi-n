"""Passive, bounded traces. Persist categories and counts, never transcripts,
model reasoning, project paths, command text, event values or connection secrets.
"""
from collections import Counter
import json
import os
from pathlib import Path
from time import monotonic

from sidecar import Backend, LEVEL, MODEL, PROVIDER


def read_json(file):
    try:
        value = json.loads(file.read_text(encoding='utf-8-sig'))
        return value if isinstance(value, dict) else {}
    except (OSError, ValueError):
        return {}


def totals(messages):
    return {k:sum(m[k] for m in messages.values()) for k in ('input','output','cacheRead','cacheWrite','totalTokens')} | {'responses':len(messages)}


def text_of(msg):
    content = msg.get('content', [])
    if isinstance(content, str): return content
    return '\n'.join(p.get('text','') for p in content if p.get('type') == 'text')


def classify_error(text):
    s = str(text).lower()
    for pattern, label in [('os error 33','locked'),('enoent','missing'),('cannot find','missing'),
            ('not found','missing'),('no such file','missing'),('timed out','timeout'),('permission','permission'),
            ('syntaxerror','syntax'),('invalid handler','handler-json'),('expected one handler','handler-json'),
            ('script failed','exit'),('unavailable','unavailable'),('missing hook field','field'),
            ('unknown hook placeholder','placeholder'),('unknown field','schema'),('invalid hook.json','manifest'),
            ('rate limit','rate-limit'),('usage limit','quota'),('429','rate-limit'),('401','auth')]:
        if pattern in s: return label
    return 'other'


def tool_tag(part, manifest):
    name = part.get('name')
    tool = name if name in ('read','write','edit','bash','grep','find','ls') else 'other'
    args = part.get('arguments') or {}
    if not isinstance(args,dict): return tool
    path = str(args.get('path','')).replace('\\','/').casefold()
    cmd = str(args.get('command','')).replace('\\','/').casefold()
    s = path+' '+cmd
    if path.endswith('hook.json'):
        target = 'exact' if path==manifest.as_posix().casefold() else 'other'
        return tool+':manifest-'+target
    if 'connection.json' in s or 'status.json' in s: return tool+':status'
    if 'models.jsonl' in s: return tool+':catalog'
    if 'private.seed' in s: return tool+':seed'
    if '/outputs/' in s: return tool+':output'
    if '/sessions/' in s: return tool+':log'
    if tool=='bash' and 'hook.json' in s and any(t in s for t in ('writefile','write_text',' >','set-content')): return 'bash:manifest'
    if tool in ('find','ls') or (tool=='bash' and any(t in cmd for t in (
            'find ', 'rg --files', 'get-childitem', 'rglob(', 'readdirsync', 'sqlite', 'ls -','pwd','cygpath','realpath'))): return tool+':discovery'
    if tool=='bash' and any(t in cmd for t in ('--check','node -c','py_compile','node --test')): return 'bash:check'
    if tool=='bash' and 'hook.json' in s: return 'bash:manifest-io'
    if path.endswith(('.cjs','.js','.mjs','.py','.sh','.ps1')): return tool+':script'
    return tool


def listify(x): return x if isinstance(x,list) else [] if x is None else [x]


def shape(d):
    target = d.get('target')
    return {'fields':sorted(set(d)&{'on','project','name','handler','prompt','target','listen'}),
            'selectors':len(listify(d.get('on'))), 'filters':sum(isinstance(x,dict) for x in listify(d.get('on'))),
            'listeners':len(listify(d.get('listen'))), 'inputs':len(d['prompt'].get('inputs',{})) if isinstance(d.get('prompt'),dict) else 0,
            'target':('object' if isinstance(target,dict) else 'current' if target=='current' else 'id' if target else 'default'),
            'program':('command' if isinstance(d.get('handler'),dict) else 'script' if d.get('handler') else 'none')}


class Observed(Backend):
    def __init__(self, b):
        super().__init__(b.base, b.client)
        self.started = None
        self.changes = []
        self.sessions = set()
        self.charged = set()
        self.author = None

    def begin(self, manifest):
        self.manifest = manifest
        self.alias = Path(self.base.anchor)/'tmp'/self.base.name/manifest.relative_to(self.base) if os.name=='nt' else None
        self.started = monotonic()
        self.tick()

    def tick(self):
        if not self.started: return
        conn = read_json(self.manifest.with_name('connection.json'))
        status = conn.get('status')
        if status not in ('active','invalid','degraded'): status = 'absent'
        flags = [self.manifest.is_file(),status,bool(self.alias and self.alias.is_file())]
        if status=='invalid': flags.append(classify_error(conn.get('error')))
        if not self.changes or self.changes[-1][1:]!=flags:
            if len(self.changes)<40: self.changes.append([round(monotonic()-self.started,2),*flags])

    def api(self, name, **body):
        self.tick()
        value = super().api(name, **body)
        if self.author and isinstance(value,dict) and value.get('runId')==self.author:
            self.sessions.update(e['sessionId'] for e in value.get('executions',[]) if e.get('sessionId'))
        return value

    def charge(self, state):
        messages = self.messages(state)
        delta = {k:v for k,v in messages.items() if k not in self.charged}
        if not delta: raise RuntimeError('no new provider responses')
        self.charged.update(delta)
        return totals(delta)

    def audit(self):
        self.tick()
        tags, errors, order, usage = Counter(), Counter(), [], {}
        verified = True
        profile_count = 0
        leaked = False
        token = read_json(self.manifest.with_name('connection.json')).get('token') if self.started else None
        wake_tools = Counter()
        for f in (self.base/'data/sessions').glob('*/*.jsonl'):
            try: lines = f.read_text(encoding='utf8').splitlines()
            except OSError: continue
            author = any(s in f.name for s in self.sessions)
            writing = False
            for line in lines:
                try: row = json.loads(line)
                except ValueError: continue
                if self.author and row.get('piNRunId')==self.author: author=True
                msg = row.get('message',{})
                role = msg.get('role')
                if role=='user':
                    writing = author and self.started and self.manifest.parent.name in text_of(msg) and 'hook.json' in text_of(msg)
                    continue
                if role=='assistant':
                    profile_count += 1
                    verified &= (msg.get('provider'),msg.get('model'),msg.get('thinkingLevel'),msg.get('providerThinkingLevel'))==(PROVIDER,MODEL,LEVEL,LEVEL)
                    if not self.started: continue
                    rid = msg.get('responseId')
                    if writing and rid and msg.get('usage'):
                        if rid in usage: continue
                        usage[rid]=msg['usage']
                    for part in msg.get('content',[]):
                        if not isinstance(part,dict) or part.get('type')!='toolCall': continue
                        tag = tool_tag(part,self.manifest)
                        if not writing:
                            wake_tools[tag]+=1
                            continue
                        tags[tag]+=1
                        if len(order)<48: order.append(tag)
                if writing and role in ('assistant','toolResult'):
                    if token and token in text_of(msg): leaked=True
                    if role=='toolResult' and msg.get('isError'):
                        category = classify_error(text_of(msg))
                        errors[category]+=1
                        if len(order)<48: order.append('error:'+category)
        return {'profileOK':verified and profile_count>0,'assistantRows':profile_count,'files':self.changes,
                'authorUsage':totals(usage),'authorOrder':order,'authorTools':dict(tags),'errors':dict(errors),
                'nonAuthorTools':dict(wake_tools),'credentialShown':leaked}
