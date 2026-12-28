"""Offline verification and the pre-registered release decision."""
import argparse
from collections import Counter
import json

import final_run as f
import run
import score
from archived_inputs import sampled_inputs

EXPECTED = {**f.life.DESTINATIONS, 'packages':[], 'pickup':['selected']}


def load():
    rows=[json.loads(line) for line in (f.HERE/'luna.jsonl').read_text(encoding='utf8').splitlines()]
    return rows,json.loads(f.PLAN.read_text(encoding='utf8'))


def verify(rows,plan,strict=False):
    expected=f.registration(sampled_inputs("final") if strict else None)
    if any(plan.get(k)!=v for k,v in expected.items() if k!='inputs' or strict):
        raise ValueError('wrong inputs, profile or schedule')
    jobs=plan['jobs']
    if len(rows)!=len(jobs): raise ValueError('incomplete schedule')
    for i in range(0,len(rows),2):
        observed=[[r['arm'],r['case'],r['rep']] for r in rows[i:i+2]]
        if sorted(observed)!=sorted(jobs[i:i+2]): raise ValueError('unpaired or duplicate trial')
    for r in rows:
        t=r['trace']
        if (f.life.measure.invalid(r) or not t['requestsOK'] or not t['requests'] or
                not t['requests']>=t['verified']==t['assistantRows']==t['echoes'] or
                (not t['verified'] and not f.life.measure.valid_timeout(r))):
            raise ValueError('unverified provider response')
        if any(s=='timeout' and sec<299.99 for s,sec in t['directTurns']): raise ValueError('early timeout')
        if 'author' in r and t['authorUsage']!=r['author']: raise ValueError('wrong author usage')
        if Counter(t.get('earlyMissing',{}))-Counter(t.get('earlyReads',{})): raise ValueError('missing without read')
        if not r['pass']: continue
        case=r['case']
        if (r['stage']!='done' or t['credentialShown'] or r['timeline'][-1][0]!='done' or
                r.get('reloads',0)!=(2 if case=='reconcile' else 0) or
                len(r['sources'])!=(3 if case=='handover' else 0) or
                [w['destination'] for w in r['wake']]!=EXPECTED[case] or
                [d for d,status in r['events'] if status=='submitted']!=EXPECTED[case]):
            raise ValueError('incomplete success or wrong destination')
        if case=='pickup' and not (r.get('authorSeparated') and r['entry']=='separate' and len(r['setup'])==1):
            raise ValueError('unverified separation of author and recipient')
        if case in ('board',*f.NEW) and not r['shape']['listeners']: raise ValueError('missing listener')
        turns=[*r['setup'],r['author'],*r['sources'],*r['wake']]
        if (len(turns)!=len(t['directTurns']) or any(s!='completed' for s,_ in t['directTurns']) or
                sum(x['responses'] for x in turns)!=t['verified'] or sum(x['totalTokens'] for x in turns)!=t['visibleTokens'] or
                any(x['totalTokens']!=sum(x[k] for k in ('input','output','cacheRead','cacheWrite')) for x in turns)):
            raise ValueError('unattributed usage')


def compare(rows):
    base,other=f.ARMS
    groups={a:[r for r in rows if r['arm']==a] for a in f.ARMS}
    summary={a:score.summarize(group) for a,group in groups.items()}
    shared=[case for case in f.CASES if all(any(r['case']==case and r['pass'] for r in g) for g in groups.values())]
    paired={a:score.cost([r for r in g if r['case'] in shared]) for a,g in groups.items()}
    if summary[base]['passed']!=summary[other]['passed']:
        choice=max(f.ARMS,key=lambda a:summary[a]['passed']);reason='coverage'
    elif len(shared)>=3 and paired[base]['total']!=paired[other]['total']:
        choice=min(f.ARMS,key=lambda a:paired[a]['total']);reason='pairedTotal'
    else: choice,reason=base,'keep-baseline'
    return dict(choice=choice,reason=reason,common=shared,paired=paired,groups=summary)


if __name__=='__main__':
    parser=argparse.ArgumentParser()
    parser.add_argument('--check-inputs',action='store_true')
    rows,plan=load()
    verify(rows,plan,parser.parse_args().check_inputs)
    print(json.dumps(compare(rows),indent=2))
