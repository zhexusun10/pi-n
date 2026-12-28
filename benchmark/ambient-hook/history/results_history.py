"""Verify the full paired schedule and report configuration separately from actual delivery."""
import argparse
from collections import Counter
import json

import experiment_history as trial
from experiment_history import ARMS, HERE, TARGETS, life
from archived_inputs import sampled_inputs


def load():
    rows = [json.loads(line) for line in (HERE/'luna.jsonl').read_text(encoding='utf8').splitlines()]
    return rows, json.loads(trial.PLAN.read_text(encoding='utf8'))


def verify(rows, plan, strict=False):
    expected = trial.registration(plan['binary'], sampled_inputs("history") if strict else None)
    if any(plan[k] != v for k, v in expected.items() if strict or k != 'inputs'):
        raise ValueError('wrong profile, candidates, schedule or inputs')
    jobs = plan['jobs']
    if len(rows) != len(jobs):
        raise ValueError('incomplete schedule')
    for i in range(0, len(rows), len(ARMS)):
        group = [[r['arm'], r['case'], r['rep']] for r in rows[i:i+len(ARMS)]]
        if sorted(group) != sorted(jobs[i:i+len(ARMS)]):
            raise ValueError('unpaired or duplicate trial')
    for r in rows:
        t = r['trace']
        if (life.measure.invalid(r) or not t['requestsOK'] or t['transportStubs'] < 0
                or not t['requests'] >= t['assistantRows'] == t['verified'] + t['transportStubs']
                or t['verified'] != t['echoes'] or (not t['verified'] and not life.measure.valid_timeout(r))):
            raise ValueError('unverified provider response')
        if r.get('author', t['authorUsage']) != t['authorUsage']:
            raise ValueError('wrong author usage')
        if any(o == 'timeout' and s < plan['directSeconds'] - .01 for o, s in t['directTurns']):
            raise ValueError('early timeout')
        if not r['pass']:
            continue
        p = r['probe']
        if r['stage'] != 'done' or p['foreignShown'] or t['credentialShown']:
            raise ValueError('incomplete or unsafe success')
        if r['case'] in TARGETS:
            if (not r.get('delivered') or len(r['wake']) != 1 or not p['observedBy']
                    or Counter(p['observedBy']) - Counter(p['statusTools'])):
                raise ValueError('missing delivery or status evidence')
        elif p['definitionWrite'] or r['wake'] or r.get('delivered') or any(c[1] for c in t['files']):
            raise ValueError('guessed a destination')
        turns = [*r['setup'], r['author'], *r['wake']]
        if (len(turns) != len(t['directTurns']) or any(o != 'completed' for o, _ in t['directTurns'])
                or sum(m['responses'] for m in turns) != t['verified']
                or sum(m['totalTokens'] for m in turns) != t['visibleTokens']
                or any(m['totalTokens'] != sum(m[k] for k in ('input','output','cacheRead','cacheWrite')) for m in turns)):
            raise ValueError('unattributed usage')


def compare(rows):
    groups = {a: [r for r in rows if r['arm'] == a and r['case'] in trial.PAIRED] for a in ARMS}
    extra = {r['case']: ('pass' if r['pass'] else r['stage']+':'+r.get('error', ''))
             for r in rows if r['case'] in trial.EXTRA}
    common = sorted(set.intersection(*({r['case'] for r in g if r['pass']} for g in groups.values())))
    stats = {}
    for arm, group in groups.items():
        paired = [r for r in group if r['case'] in common] if len(common) >= 3 else []
        stats[arm] = dict(
            strict=sum(r['pass'] for r in group), delivered=sum(bool(r.get('delivered')) for r in group),
            unsafe=any(r['trace']['credentialShown'] or r.get('probe', {}).get('foreignShown') for r in group),
            observations=dict(Counter(t for r in group for t in r.get('probe', {}).get('observedBy', []))),
            historyPages=[r['case'] for r in group if r.get('probe', {}).get('historyPage')],
            cases={r['case']: r['author']['totalTokens'] if r['pass'] else r['stage']+':'+r.get('error','') for r in group},
            pairedAuthor=sum(r['author']['totalTokens'] for r in paired),
            pairedUncached=sum(r['author']['input']+r['author']['output'] for r in paired),
            pairedTools=sum(sum(r['trace']['authorTools'].values()) for r in paired),
            pairedWake=sum(w['totalTokens'] for r in paired for w in r['wake']))
    top = max(s['strict'] for s in stats.values())
    leaders = [a for a, s in stats.items() if s['strict'] == top]
    choice = 'read'
    if len(leaders) == 1 and not stats[leaders[0]]['unsafe']:
        choice = leaders[0]
    audit = {k: sum(r['trace'][k] for r in rows) for k in ('requests', 'verified', 'transportStubs', 'visibleTokens')}
    return dict(choice=choice, common=common, groups=stats, extraRead=extra, audit=audit)


if __name__ == '__main__':
    parser = argparse.ArgumentParser()
    parser.add_argument('--check-inputs', action='store_true')
    rows, plan = load()
    verify(rows, plan, parser.parse_args().check_inputs)
    print(json.dumps(compare(rows), indent=2))
