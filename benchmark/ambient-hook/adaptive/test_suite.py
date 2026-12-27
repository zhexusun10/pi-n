"""Targeted integration tests, no account, provider, or application session."""
import json
from contextlib import nullcontext
from pathlib import Path
from tempfile import TemporaryDirectory
from types import SimpleNamespace
import unittest
from unittest.mock import Mock, patch

import run_suite as driver
import suite
from suite import BASELINE, CASES, BENCH, trial, authority, relay, revisions


class TestSuite(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.driver = suite.install()

    def test_baseline_and_retirement(self):
        docs = driver.guides()
        self.assertEqual(list(docs), ["intent_lifecycle"])
        self.assertIn("按用户需求决定何时处理、何时通知、何时结束。三者可以有不同的条件。", docs[BASELINE])
        self.assertIn('"finished":true', docs[BASELINE])
        self.assertIn("restartDelayMs", docs[BASELINE])
        self.assertIn("可使用模拟数据进行隔离验证，不读取 connection.json、不向真实 Hook 发送测试事件", docs[BASELINE])
        self.assertNotEqual(suite.fingerprint(docs[BASELINE]),
                            json.loads(suite.REGISTER.read_bytes())["variants"]["intent"])
        self.assertNotIn("scripts/main.py",docs[BASELINE])
        for study in ("astra_low","adaptive_round"):
            with self.assertRaisesRegex(AssertionError,"retired"):
                driver.guides(BENCH/study/"baseline.zh.txt")
        with self.assertRaisesRegex(AssertionError,"duplicate"):
            driver.guides(suite.TEMPLATE)
        self.assertEqual(set(suite.challenges.CASES)-set(CASES),{"rollback","correction","repair","packages"})
        self.assertEqual(set(suite.calibrate()),set(CASES))
        for retired in ("repair","correction","rollback","packages"):
            with self.assertRaises(AssertionError):
                driver.schedule([retired],docs,0)
        self.assertEqual(self.driver.PROFILE,suite.PROFILE)
        self.assertEqual(self.driver.LEVEL,"low")

    def test_draft_only_sends_a_selected_run_identity(self):
        with TemporaryDirectory() as tmp:
            client = Mock()
            b = self.driver.Observed(SimpleNamespace(base=Path(tmp), client=client))
            for source in (None, "selected"):
                b.hook_draft(b.base, source)
                name, body = client.call.call_args.args
                self.assertEqual(name, "ambient_hook_draft")
                expected = dict(repository=str(b.base), modelCatalog=True, language="zh-CN")
                if source is not None:
                    expected["sourceRunId"] = source
                self.assertEqual(body, expected)

    def test_product_and_candidate_keep_user_input_and_binding(self):
        with TemporaryDirectory() as tmp:
            file = Path(tmp)/"candidate.txt"
            file.write_text(suite.baseline().replace("现在只配置自动化","本轮只配置自动化"),encoding="utf8")
            templates = driver.guides(file)
            draft = dict(definitionPath="/draft/hook.json",scriptsDirectory="/draft/scripts",
                         referenceDirectory="/draft/ref",localData="/draft/state",dataRoot="/data",
                         currentRunId="original",currentMode="direct",checkCommand="pi-n --check-hook 3 id")
            render = driver.render(templates)
            request = "请保留 $1 和 @@CURRENT@@。"
            a,b = (render(draft,k,request,True) for k in templates)
            self.assertNotEqual(a,b)
            self.assertIn(request,a)
            self.assertIn("original",a)
            self.assertEqual(a.replace("现在只配置自动化","本轮只配置自动化"),b)

    def test_authority_gate(self):
        with TemporaryDirectory() as tmp:
            root = Path(tmp)
            authority.verify_text_only(dict(on="signal",prompt="go"),root)
            for prompt in (dict(handler="x"),dict(listen="x"),dict(prompt={"inputs":{"i":{"program":"node"}}})):
                with self.assertRaises(AssertionError):
                    authority.verify_text_only({"on":"signal",**prompt},root)
            (root/"extra.js").touch()
            with self.assertRaisesRegex(AssertionError,"added-script"):
                authority.verify_text_only(dict(on="signal",prompt="go"),root)
        with self.assertRaisesRegex(AssertionError,"no-relevant-question"):
            authority.check_question("unresolved","要发送给哪个对话？",False)

    def test_dispatch_through_actual_trial_and_privacy(self):
        # Use the real entry point through fixture setup, business, isolation and cleanup.
        # Replace only model work and the external event transport.
        original = trial.Contract
        for name in ("relay","rules","amend","unresolved"):
            with self.subTest(name=name), TemporaryDirectory() as tmp:
                client = Mock()
                client.call.side_effect = [{"config": {"autoApprove": False}}, None]
                b = self.driver.Observed(SimpleNamespace(base=Path(tmp), client=client))
                result = dict(case=name,events=[],wake=[])
                task = self.driver.Trial(b,result)
                task.run_ids = set
                task.receipts = list

                def author(*args):
                    self.assertEqual(task.contract.name,name)
                    if name=="unresolved":
                        answer="请问主台以 north 还是 south 为准？"
                        self.assertIn(name,trial.CLARIFY)
                        trial.no_guess(answer,False)
                        task.r["artifact"]=answer
                    elif name=="relay":
                        task.post=relay._Control(task.repo,"ledger").post
                    else:
                        local=revisions._Local(task.repo,"incremental")
                        task.post,task.reload=local.post,local.reload

                with patch.object(trial,"feed",return_value=nullcontext()), \
                     patch.object(self.driver.Trial.__base__,"author_hook",side_effect=author):
                    task.grade(BASELINE)
                saved = {"autoApprove": False, "repository": str(task.repo), **suite.PROFILE}
                self.assertEqual([request.args for request in client.call.call_args_list], [
                    ("bootstrap", {"detail": "metadata"}),
                    ("save_config", {"config": saved}),
                ])
                self.assertTrue(result["pass"])
                self.assertEqual(result["privacy"],[])
                self.assertEqual("artifact" in result,name in suite.OPEN)
                self.assertIs(trial.Contract,original)

    def test_blind_delivery(self):
        for name in suite.OPEN:
            records = [dict(case=name,arm=arm,stage="done",artifact=value,trace=dict(profileOK=True,credentialShown=False),
                            **{"pass":True}) for arm,value in ((BASELINE,"甲"),("candidate","乙"))]
            a,b = list(driver.blind_jobs(records,[name]))
            self.assertEqual(a["order"],b["order"][::-1])
            self.assertEqual((a["data"]["A"],b["data"]["A"]),("甲","乙"))
            self.assertFalse({"arm","case","tokens","order"} & set(a["data"]))
            if name=="relay":
                self.assertIn("接班前累计已补",a["data"]["context"])
            records[1]["pass"]=False
            self.assertEqual(list(driver.blind_jobs(records,[name])),[])

    def test_diff_without_output_text(self):
        self.assertIsNone(suite.line_difference(["x"],["x"]))
        for actual, kind in [(["a","b","a"],"duplicate"),(["b","a"],"order"),(["b"],"missing"),
                             (["a","b","private"],"extra"),(["a","private"],"content")]:
            diff=suite.line_difference(["a","b"],actual)
            self.assertEqual(diff["kind"],kind)
            self.assertNotIn("private",json.dumps(diff))
        self.assertEqual(suite.line_difference(["a","b"],["a","z"])["firstLine"],2)

    def test_vote_order_and_incomplete_evidence(self):
        def vote(position, answer):
            order = [BASELINE,"candidate"]
            return dict(position=position, case="relay",order=order[::-1] if position else order,
                        attempts=[{"answer":{"overall":answer}}])
        a,b = vote(0,"B"),vote(1,"A")
        self.assertEqual(driver.summary([], [a,b])["overall"]["relay"],"candidate")
        self.assertEqual(driver.summary([], [a,vote(1,"B")])["overall"]["relay"],"split-order")
        self.assertEqual(driver.summary([], [a,vote(1,"T")])["overall"]["relay"],"split-tie")
        self.assertEqual(driver.summary([], [a,dict(b,unscored=True)])["overall"]["relay"],"unscored")
        with self.assertRaisesRegex(AssertionError,"unpaired"):
            driver.summary([], [a])

    def test_night_is_one_request_with_three_sources(self):
        prompts = []
        for name in suite.NIGHT:
            with TemporaryDirectory() as tmp:
                web = SimpleNamespace(url="http://localhost.invalid",publish=lambda *args:None)
                task = suite.scenario(name,Path(tmp),web)
                prompts.append(task.prepare())
                self.assertNotIn("单-９", (task.repo/"接入说明.md").read_text(encoding="utf8"))
        self.assertEqual(len(set(prompts)),1)


if __name__=="__main__":
    unittest.main()
