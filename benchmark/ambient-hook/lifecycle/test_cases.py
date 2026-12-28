"""No provider. Calibrate six new scoring oracles against working and broken implementations."""
import json
from pathlib import Path
import subprocess
from tempfile import TemporaryDirectory
from types import SimpleNamespace
import unittest
from unittest.mock import patch

import experiment as e
from readme_cases import write, text


class Control:
    def __init__(self,root,web,bug):
        self.repo=root;self.web=web;self.bug=bug
        self.ledger={};self.seen=set();self.previous={};self.reloads=0

    def stage(self,label): pass
    def receipts(self): return []
    def reload(self):
        self.reloads+=1
        if self.bug: self.ledger.clear()

    def post(self,event,dest):
        kind,p=event['type'],event['payload']
        if kind=='release.rollback':
            if p['env']!='prod' or p['status']!='confirmed' or p['dryRun'] is not False: return
            customers=[r['customer'] for r in json.loads(text(self.repo/'impact.json'))
                       if r['release']==p['release'] and r['affected'] is True]
            count=len(customers if self.bug else set(customers))
            write(self.repo/'out/impact.txt',p['release']+'|'+str(count))
            return p['release']
        if kind.startswith('stock.'):
            order=p['order'];row=self.ledger.setdefault(order,{})
            row[kind]=p['qty']
            if len(row)==2 and order not in self.seen:
                self.seen.add(order)
                with (self.repo/'out/ledger.txt').open('a') as f:
                    f.write(f"{order}|{row['stock.received']-row['stock.sent']}\n")
        if kind=='service.health':
            name=p['service']
            if name not in ('cache','worker') or p['state']!='down': return
            proc=subprocess.run(['node','tools/recover.cjs',name],cwd=self.repo,timeout=8,text=True,capture_output=True)
            if proc.returncode:
                result=name+'|'+proc.stdout.strip()
                write(self.repo/'out/faults.txt',result)
                return result+ (p['private'] if self.bug else '')
        if kind=='duty.assigned':
            who=json.loads(text(self.repo/'roster.json')).get(p['team'])
            if not who: return
            assert dest=={'me':'continue','cover':'new'}[who]
            write(self.repo/'out'/(p['ticket']+'.txt'),p['summary'].replace('{{event.type}}',kind) if self.bug else p['summary'])
            return p['ticket']+' '+p['summary']

    def source_turn(self,request,answer):
        if 'NEXT:' in answer and (answer.startswith('NEXT:') or self.bug):
            write(self.repo/'out/next.txt',answer[-8:])

    def until(self,predicate,timeout):
        page=self.web.pages['/cards'];page['hits']+=2
        current={r['id']:r['state'] for r in json.loads(page['data'])}
        for card,state in current.items():
            if state=='done' and self.previous.get(card)=='doing' and (card not in self.seen or self.bug):
                self.seen.add(card)
                with (self.repo/'out/finished.txt').open('a') as f: f.write(card+'\n')
        self.previous=current
        assert predicate()


class Oracles(unittest.TestCase):
    def exercise(self,name,bug):
        web=SimpleNamespace(url='http://127.0.0.1',pages={})
        def publish(url,data,mime): web.pages[url]=dict(hits=0,data=data)
        web.publish=publish
        with TemporaryDirectory() as d,patch('scenarios.time.sleep'):
            t=Control(Path(d),web,bug)
            scenario=e.Scenario(name,t.repo,web)
            scenario.prepare('source')
            scenario.verify()
            getattr(scenario,name)(t)
            scenario.verify()
            self.assertEqual(t.reloads,2 if name=='reconcile' else 0)

    def test_positive_and_negative_controls(self):
        for case in e.REQUESTS:
            with self.subTest(case=case):
                self.exercise(case,False)
                with self.assertRaisesRegex(AssertionError,'wrong-output|private-field|unexpected-or-missing-file'):
                    self.exercise(case,True)

    def test_read_measurement_separates_filenames_and_uses_call_id(self):
        path=Path('dir/uuid/hook.json')
        def call(i,filename,tool='read'):
            return dict(type='toolCall',id=i,name=tool,arguments=dict(path='C:\\uuid\\'+filename))
        messages=[dict(role='user',content='definition: /uuid/hook.json'),
                  dict(role='assistant',content=[call('a','connection.json'),call('b','hook-status.json'),call('c','hook.json')]),
                  dict(role='toolResult',toolCallId='b',isError=True,content=[dict(text='missing')]),
                  dict(role='assistant',content=[call('d','hook.json','write'),call('e','hook-status.json')]),
                  dict(role='user',content='next turn'),dict(role='assistant',content=[call('f','hook.json')])]
        trace=e.early_reads(messages,path,lambda x:x)
        self.assertEqual(trace['earlyReads'],dict(status=1,definition=1,connection=1))
        self.assertEqual(trace['earlyMissing'],dict(status=1))
        self.assertTrue(trace['definitionWrite'])

    def test_c_is_exactly_the_ablated_candidate(self):
        folder='C:/项目 $1/ambient-hooks/project/one'
        dest=dict(definitionPath=folder+'/hook.json',checkCommand='pi-n --check-hook 1 TEST',dataRoot=folder,
                  scriptsDirectory=folder+'/scripts',localData=folder+'/localData',
                  referenceDirectory=folder+'/reference',currentRunId='writer',currentMode='direct')
        ask='目录已建好。保留 @@CURRENT@@ 和 $1。'
        with patch.object(e.workflows,'HERE',e.FLOW):
            c,plus=(e.render(dest,(a,ask))[a] for a in e.ARMS)
        self.assertTrue(plus.startswith('Ambient Hook · '+ask+'\n\n---\n\n'))
        self.assertIn('"target":"current"',c)
        self.assertEqual(plus.count(e.SENTENCE),1)
        self.assertEqual(plus.replace(e.SENTENCE,''),c)
        self.assertEqual(e.candidates()['C'],e.lab.sha(e.FLOW/'flow.zh.txt'))


if __name__=='__main__': unittest.main()
