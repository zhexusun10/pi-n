"""Non-scoring diagnostic. Keep the CLI flag recognized but drop its effect."""
from judge_checks import P, FIX, PATCHES, OUT, copy_base, environment, command, sp, tempfile, json
from concurrent.futures import ThreadPoolExecutor
import re

def run_mutant(tag):
    with tempfile.TemporaryDirectory() as td:
        home=P(td).resolve()
        project=home/'project'
        copy_base(project,tag)
        env=environment(project,home)
        sp.run(['git','apply','--whitespace=nowarn','-'],input=(PATCHES/(tag+'.patch')).read_bytes(),
               env=env,cwd=project,check=True)
        target=project/'src/_pytest/config/__init__.py'
        source=target.read_text()
        expr='self.known_args_namespace.disable_plugin_autoload'
        assert source.count(expr)==1
        tests=['testing/test_config.py','testing/test_assertion.py','-k',
               'disable_plugin_autoload or disable_autoload or installed_plugin_rewrite or explicit_plugin_rewrite']
        r=command(project,env,tests,90)
        assert r.returncode==0, r.stdout[-500:]
        target.write_text(source.replace(expr,'False'))
        r2=command(project,env,tests,90)
        assert r2.returncode in (0,1),r2.stdout[-300:]
        result={'original':r.stdout.strip().splitlines()[-1],'mutant':r2.stdout.strip().splitlines()[-1],
                'detected':r2.returncode==1,
                'tests':[k.split(' - ')[0] for k in r2.stdout.splitlines() if k.startswith('FAILED ')]}
        (OUT/(tag+'-mutant.json')).write_text(json.dumps(result,indent=2)+'\n')
        print(tag,result['detected'],result['mutant'],flush=True)

with ThreadPoolExecutor(4) as e:
    list(e.map(run_mutant,'ABCDEFGHI'))
