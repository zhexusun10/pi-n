"""No account or live service needed. Only the rendering test uses Node."""
from copy import deepcopy
from pathlib import Path
import unittest
from unittest.mock import patch

import factors as f
import score
import trials


class Design(unittest.TestCase):
    def test_direct_wait_not_receipt_or_listener_wait(self):
        import sidecar
        # Exercise the actual Backend.settled method with a simulated clock.
        def check(done_at):
            backend=sidecar.Backend(None,None)
            clock=[0.0]
            backend.api=lambda *args,**kwargs: {'phase':'completed' if clock[0]>=done_at else 'running'}
            def advance(_seconds): clock[0]+=1
            with patch.object(sidecar.time,'monotonic',lambda:clock[0]),patch.object(sidecar.time,'sleep',advance):
                return backend.settled('one')
        original=sidecar.until
        with patch.object(sidecar,'until',trials.timed_wait(original)):
            self.assertEqual(check(299),{'phase':'completed'})
            with self.assertRaises(TimeoutError): check(301)
            self.assertEqual(trials.timed_wait(lambda fn,n:n)(None,12),12)
            self.assertEqual(trials.timed_wait(lambda fn,n:n)(None,25),25)
        self.assertIs(sidecar.until,original)

    def test_single_edits_are_reversible_and_render_only_in_guide(self):
        folder='C:/项目甲/$1/ambient-hooks/alpha/one'
        dest=dict(definitionPath=folder+'/hook.json',checkCommand='pi-n --check-hook 1 TEST',dataRoot=folder,
                  scriptsDirectory=folder+'/scripts',localData=folder+'/localData',referenceDirectory=folder+'/reference',
                  currentRunId='bound',currentMode='direct')
        ask='保留 @@CURRENT@@。\n'+f.life.ANCHOR+'\n'+f.change('example')[0]
        with patch.object(f.life.workflows,'HERE',f.life.FLOW):
            prompts={a:f.render(dest,(a,ask))[a] for a in f.ARMS}
            self.assertEqual(prompts['C'],f.life.render(dest,('C',ask))['C'])
            self.assertEqual(prompts['life'],f.life.render(dest,('C+',ask))['C+'])
        prefix=f'Ambient Hook · {ask}\n\n---\n\n'
        for arm,prompt in prompts.items():
            self.assertTrue(prompt.startswith(prefix))
            self.assertIn('"target":"current"',prompt)
            if arm=='C': continue
            before,after=f.change(arm)
            self.assertEqual(prompts['C'][len(prefix):].replace(before,after,1),prompt[len(prefix):])
        self.assertIn(dest['referenceDirectory'],prompts['index'])
        self.assertNotIn('events.md',prompts['index'])
        self.assertEqual(len(set(prompts.values())),7)
        self.assertEqual(f.metadata()['candidates']['life'],f.life.candidates()['C+'])

    def test_only_valid_active_read_starts_tool_count(self):
        manifest=Path('hook-id/hook.json')
        def read(call_id,path):
            return dict(role='assistant',content=[dict(type='toolCall',id=call_id,name='read',arguments={'path':path})])
        def result(call_id,text,error=False):
            return dict(role='toolResult',toolCallId=call_id,content=[dict(text=text)],isError=error)
        messages=[dict(role='user',content=str(manifest)),read('1','hook-id/hook-status.json'),
                  result('1','ENOENT',True), read('2','hook-id/connection.json'),result('2','{"status":"active"}'),
                  read('3','hook-id/hook-status.json'),result('3','{"status": "active"}'),read('4','some-file'),
                  dict(role='user',content='wake'),read('5','something-else')]
        self.assertEqual(trials.after_receipt(messages,manifest),dict(receiptReads=2,literalReceiptReads=2,
                         receiptMissing=1,activeReads=1,toolsAfterActive=1))


class Archive(unittest.TestCase):
    def test_only_registered_complete_arms(self):
        plan=score.plan()
        for arm in f.ARMS:
            rows=score.load(arm)
            score.verify(arm,rows,plan)
            with self.assertRaisesRegex(ValueError,'samples'): score.verify(arm,rows[:-1]+rows[:1],plan)
            missing=deepcopy(rows);missing[0]['trace']['echoes']-=1
            with self.assertRaisesRegex(ValueError,'provider'): score.verify(arm,missing,plan)
        with self.assertRaisesRegex(ValueError,'samples'): score.verify('C',score.load('life'),plan)

    def test_shared_baseline_is_not_six_sets_of_measurements(self):
        report=score.report()
        self.assertEqual(len(report['groups']),7)
        self.assertEqual(len(report['vsC']),6)
        for arm,pair in report['vsC'].items():
            grids=[{r['case']:r for r in score.load(a) if r['pass']} for a in ('C',arm)]
            shared=set(grids[0])&set(grids[1])
            self.assertEqual(shared,set(pair['common']))
            for key,grid in zip(('baseline','variant'),grids):
                visible=sum(grid[k]['trace']['visibleTokens'] for k in shared)
                other=sum(m['totalTokens'] for k in shared for m in grid[k]['setup']+grid[k]['sources'])
                self.assertEqual(visible-other,pair[key]['total'])
            if len(grids[0])!=len(grids[1]):
                self.assertEqual(pair['choice'],'C' if len(grids[0])>len(grids[1]) else arm)
            elif len(shared)<3: self.assertEqual(pair['choice'],'C')
            else: self.assertEqual(pair['choice'],arm if pair['variant']['total']<pair['baseline']['total'] else 'C')


if __name__=='__main__': unittest.main()
