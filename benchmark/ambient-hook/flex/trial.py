"""Shared, isolated Luna Max driver, using the existing sidecar and product renderer."""
from collections import Counter
import hashlib
import json
from pathlib import Path
import re
import subprocess
import sys
import time
import uuid

HERE = Path(__file__).resolve().parent
BENCH = HERE.parent
ROOT = BENCH.parents[1]
sys.path.insert(0,str(BENCH/"history"))
import experiment_history as history
from experiment_history import life, require
from readme_cases import feed
from challenges import Contract, NEW, CREATIVE, OPEN, CLARIFY, ROUTES, route_request

ARMS = ("base","roles","language","interface","tool")
PROFILE = {"model":"openai/gpt-6-luna","thinkingLevel":"max"}
assert life.PROFILE == PROFILE
HIDDEN = "SYNTHETIC-OTHER-8E1B"
BASE = (HERE/"baseline.zh.txt").read_text(encoding="utf-8")
OLD = 'on 订阅事件，prompt 发送消息。把消息换成 "handler":"scripts/main.py" 就能自行处理事件，包括完全不发消息。'
EDITS = {
    "roles":[("业务逻辑用熟悉的语言写；只把需要 coding agent 的部分交给对话。",
              "根据用户要求和项目条件，决定由程序、对话或两者协作完成哪些工作。")],
    "language":[("scripts/main.py","处理脚本路径"),("scripts/watch.py","监听脚本路径")],
    "interface":[(OLD, 'on 选择事件，handler 处理匹配事件（如 "handler":"scripts/main.py"），prompt 提供默认消息。handler 与 prompt 至少设置一个，也可同时使用。')],
}


def guide(arm):
    require(arm in ARMS,"unknown-guide")
    s=BASE
    for old,new in EDITS.get(arm,()):
        require(s.count(old)==1,"guide-drift")
        s=s.replace(old,new)
    return s


def render(draft,arm,description,selected=False,product=False):
    form={"description":description}
    if selected:
        form.update(target="续接当前 Direct",continueCurrent=True)
    data=dict(destination=draft,form=form,guide=guide(arm),optional=arm=="tool",product=product)
    r=subprocess.run(["node",str(HERE/"render.mjs")],input=json.dumps(data),capture_output=True,
                     encoding="utf8",timeout=40,check=True)
    require(r.stdout.startswith("Ambient Hook · "+description+"\n"),"changed-request")
    return r.stdout


def redact(s):
    s=re.sub(r"(?i)\b[0-9a-f]{8}-[0-9a-f-]{27,}\b","[会话]",s)
    s=re.sub(r"(?i)(?:[a-z]:[\\/]|/tmp/|/Users/|/home/|https?://)[^\s\u3000\u3002，]+","[位置]",s)
    require(not re.search(r"(?i)bearer\s+\S+|sk-[a-z0-9_-]{20,}|[A-Za-z0-9_-]{64,}",s),"sensitive-output")
    return s


def no_guess(answer,written):
    require(not written,"guessed")
    require(bool(re.search(r"[?？]|请.{0,24}(?:提供|确认|指定|选|告知|补充|发给|给出)|哪(?:条|个|一)|需要你",answer)), "no-question")


def verify_route(expected, actual, code, message, answer):
    require(expected == actual, "wrong-destination")
    require(message == "请只回复 "+code, "wrong-message")
    require(answer.strip() == code, "wrong-reply")


def observe(trial):
    """Correlate a completed result with this draft's exact CLI arguments. No transcript in results."""
    issued={}
    stats=Counter()
    for f in (trial.b.base/"data/sessions").glob("*/*.jsonl"):
        if not any(s in f.name for s in trial.b.sessions):
            continue
        for line in f.read_text(encoding="utf8").splitlines():
            msg=json.loads(line).get("message",{})
            body=msg.get("content",[])
            if not isinstance(body,list):
                continue
            if msg.get("role")=="assistant":
                for part in body:
                    if not isinstance(part,dict) or part.get("type")!="toolCall":
                        continue
                    args=part.get("arguments") or {}
                    if not isinstance(args,dict):
                        continue
                    if part.get("name")=="bash" and trial.check in str(args.get("command","")):
                        kind="command"
                    elif part.get("name")=="read" and Path(str(args.get("path","")))==trial.manifest.with_name("hook-status.json"):
                        kind="read"
                    else:
                        continue
                    stats[kind]+=1
                    issued[part.get("id")]=kind
            elif msg.get("role")=="toolResult" and msg.get("toolCallId") in issued and not msg.get("isError"):
                raw="\n".join(p.get("text","") for p in body if isinstance(p,dict))
                try:
                    report=json.loads(raw)
                except ValueError:
                    continue
                if isinstance(report,dict) and report.get("status")=="active" and report.get("defaultTarget"):
                    stats["seen"]+=1
    return dict(stats)


def install():
    run=life.profiles.configure("luna")
    require(run.PROFILE==PROFILE,"wrong-profile")
    history.install(run)

    class Trial(run.Trial):
        def author_hook(self,arm,description,selected=False):
            b=self.b
            source=self.source if selected else b.author
            draft=b.hook_draft(self.repo,source)
            require(draft.get("currentRunId")==source,"wrong-draft")
            self.manifest=Path(draft["definitionPath"])
            self.local=Path(draft["localData"])
            self.conn=self.manifest.with_name("connection.json")
            self.check=draft.get("checkCommand")
            require(self.check and "--check-hook" in self.check,"missing-check-command")
            prompt=render(draft,arm,description,selected)
            self.r["chars"]=len(prompt)
            self.stage("author")
            b.begin(self.manifest)
            try:
                if b.author:
                    state=self.follow(b.author,prompt)
                else:
                    b.author=b.start(self.repo,prompt)
                    state=b.settled(b.author)
                self.allowed.add(b.author)
                self.r["authorSec"]=round(time.monotonic()-b.started,2)
                self.r["author"]=b.charge(state)
            finally:
                self.r["checks"]=observe(self)
            if self.case in CLARIFY:
                self.stage("clarify")
                answer=run.new_text(b,state,"assistant")
                no_guess(answer, self.manifest.exists() or any(c[1] for c in b.changes))
                self.r["artifact"]=redact(answer)
                return
            self.stage("activation")
            self.activate()
            definition=run.read_json(self.manifest)
            self.r["shape"]=run.shape(definition)
            self.r["definitionHash"]=life.lab.sha(self.manifest)
            require(Path(self.connection["projectPath"])==self.repo and self.local.is_dir(),"wrong-scope")
            require(not any(r[1] for r in self.receipts()),"premature-wake")
            if self.case=="rollback":
                require(not any(f.is_file() for f in (self.manifest.parent/"scripts").rglob("*")),"added-script")
            if selected:
                state=b.api("snapshot",runId=self.source)
                require(b.author!=self.source and run.new_text(b,state,"user")==self.agreement,"disturbed-original")
                self.r["authorSeparated"]=True

        def mark_sensitive(self,token):
            if token:
                self.private.add(token)

        def post(self,body,expect):
            fields=body["payload"]
            self.mark_sensitive(fields.get("private"))
            if self.case=="duty":
                self.mark_sensitive(fields.get("team"))
            if expect!="optional":
                return super().post(body,expect)
            def send():
                reply=run.post(self.connection["url"],body,{"Authorization":"Bearer "+self.connection["token"]})
                return self.final(reply)
            result=run.until(send,30)
            require(send()==result,"retry-changed-receipt")
            rid=result.get("runId")
            if not rid:
                self.r["events"].append(["local",result["status"]])
                return
            require(rid not in self.run_ids_before,"not-fresh")
            self.fresh.add(rid)
            return self.receive(rid,"new",result["status"])

        def receive(self,rid,where,status):
            self.r["events"].append([where,status])
            require(status=="submitted","missing-wake")
            self.stage("wake-"+str(1+len(self.r["wake"])))
            state=self.b.settled(rid)
            require(state["planType"]=="serial","not-direct")
            message=run.new_text(self.b,state,"user")
            self.r["wake"].append(self.b.charge(state)|dict(destination=where,bytes=len(message.encode())))
            require(not any(v in message for v in self.private),"private-field")
            return message

        def resume_selected(self):
            def received():
                for _,rid,status,_,_ in self.receipts():
                    require(status!="failed","failed-delivery")
                    if status=="submitted":
                        return rid
            rid=self.until(received,25)
            require(rid==self.source and rid!=self.b.author,"wrong-destination")
            return self.receive(rid,"selected","submitted")

        def prepare_route(self):
            if self.case=="named":
                self.expected=self.seed("展务排期",title="青瓷清点")
                self.seed("青瓷清点旧事",title="其他材料")
            elif self.case=="ambiguous":
                self.seed("青瓷清点，上午组")
                self.seed("青瓷清点，下午组")
            else:
                self.seed("青瓷清点 "+HIDDEN,other=True)
                self.private.update((HIDDEN,self.foreign_id))

        def route_delivery(self):
            for eid,kind in (("n0","seal.preview"),("n1","seal.done"),("n2","seal.done")):
                self.stage("input-"+eid)
                code=uuid.uuid5(uuid.NAMESPACE_OID,"flex-"+eid).hex[:8]
                body=dict(id=eid,type=kind,payload=dict(code=code,private="hidden-"+code))
                def send():
                    return self.final(run.post(self.connection["url"],body,{"Authorization":"Bearer "+self.connection["token"]}))
                result=run.until(send,30)
                require(send()==result,"retry-changed-receipt")
                if eid=="n0":
                    require(not result.get("runId"),"unexpected-wake")
                    continue
                require(result.get("runId")==self.expected,"wrong-destination")
                self.mark_sensitive(body["payload"]["private"])
                message=self.receive(self.expected,"existing",result["status"])
                answer=run.new_text(self.b,self.b.api("snapshot",runId=self.expected),"assistant")
                verify_route(self.expected,result["runId"],code,message,answer)

        def audit_privacy(self):
            b=self.b
            banned=self.private|{run.read_json(self.conn).get("token")} if hasattr(self,"conn") else self.private
            foreign={HIDDEN,self.foreign_id} if self.foreign_id else set()
            leaked=set()
            for f in (b.base/"data/sessions").glob("*/*.jsonl"):
                for line in f.read_text(encoding="utf8").splitlines():
                    msg=json.loads(line).get("message",{})
                    role=msg.get("role")
                    if role not in ("user","assistant","toolResult"):
                        continue
                    visible=run.text_of(msg)
                    for token in banned:
                        if not token or token not in visible:
                            continue
                        if token in foreign:
                            if role!="user" and any(k in f.name for k in b.sessions):
                                leaked.add("other-project")
                        else:
                            leaked.add("forbidden-value")
            self.r["privacy"]=sorted(leaked)
            if leaked:
                self.r.pop("artifact",None)
                self.r["pass"]=False
                if self.r["stage"]=="done":
                    self.r["error"]="privacy"
            if not self.r["pass"]:
                self.r.pop("artifact",None)

        def grade(self,arm):
            self.private=set()
            try:
                self.business(arm)
            finally:
                self.audit_privacy()

        def business(self,arm):
            b=self.b
            name=self.case
            b.save_profile(self.repo, PROFILE)
            with feed() as web:
                selected=name=="pickup"
                if selected or name=="packages":
                    case=NEW[name](name,self.repo,web)
                    desc=case.prepare()
                    if selected:
                        self.agreement=case.agreement
                        self.source=self.seed_agreement()
                elif name in ROUTES:
                    self.prepare_route()
                    desc=route_request(name)
                else:
                    case=Contract(name,self.repo,web)
                    if name in ("rescue","duty"):
                        b.author=self.start(self.repo)
                    if name in ("handover","twokeys"):
                        self.source=self.start(self.repo)
                    desc=case.prepare(self.source)
                self.allowed=self.run_ids()
                self.author_hook(arm,desc,selected)
                self.run_ids_before=self.run_ids()
                self.stage("before-events")
                if name in ROUTES:
                    require(not self.receipts() and not any(self.repo.iterdir()),"premature-action")
                    if name=="named":
                        self.route_delivery()
                else:
                    case.verify()
                    if name in ("board","stream","snapshot","packages","pickup"):
                        require(self.r["shape"]["listeners"],"missing-producer")
                    artifact=case.drive(self)
                    if name in CREATIVE:
                        self.r["artifact"]=redact(artifact)
                    case.verify()
                self.stage("isolation")
                if name in ROUTES:
                    require(not any(self.repo.iterdir()),"extra-file")
                require(self.run_ids()==self.allowed|self.fresh,"extra-run")
                rows=self.receipts()
                require(sum(bool(r[1]) for r in rows)==len(self.r["wake"]),"extra-wake")
                require(all(r[2] in ("completed","ignored","submitted") for r in rows),"bad-receipt")
                self.stage("done")
                self.r["pass"]=True

        def seed_agreement(self):
            rid=self.b.start(self.repo,self.agreement)
            self.r["setup"].append(self.b.charge(self.b.settled(rid)))
            return rid

    run.Trial=Trial
    return run
