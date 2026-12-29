"""Supplementary diagnostic only. Test a pytest11 entry point whose import name differs."""
import json
from concurrent.futures import ThreadPoolExecutor
from judge_checks import FIX, PATCHES, OUT, P, environment, copy_base, command, install, sp, tempfile

def run_alias(tag):
    with tempfile.TemporaryDirectory() as temp:
        home=P(temp).resolve()
        cwd=home/'source'
        copy_base(cwd,tag)
        env=environment(cwd,home)
        if tag not in ('base','reference'):
            sp.run(['git','apply','--whitespace=nowarn','--include=src/*','-'],cwd=cwd,
                   input=(PATCHES/(tag+'.patch')).read_bytes(),check=True,env=env)
        project=home/'example'
        project.mkdir()
        install(project)
        (project/'probe_alpha-1.0.dist-info/entry_points.txt').write_text('[pytest11]\nalias_a = probe_alpha\n')
        (project/'test_alias.py').write_text("""def test_alias(pytestconfig):
    pm = pytestconfig.pluginmanager
    assert pm.hasplugin('alias_a')
    assert not pm.hasplugin('probe_beta')
    try:
        pm.get_plugin('alias_a').compare(21,34)
    except AssertionError as exc:
        print('LOADED', 'REWRITTEN' if 'assert 21 == 34' in str(exc) else 'PLAIN')
    else:
        raise RuntimeError('assertion missing')
""")
        result={}
        for mode in ('flag','env','padded','no_record'):
            if tag=='base' and mode!='env':continue
            argv=['-s','-p','alias_a']
            if mode=='padded':
                argv[-1]='  alias_a  '
            if mode=='no_record':
                (project/'probe_alpha-1.0.dist-info/RECORD').unlink()
            env2=env.copy()
            if mode=='env':env2['PYTEST_DISABLE_PLUGIN_AUTOLOAD']='1'
            else:argv.insert(0,'--disable-plugin-autoload')
            check=command(project,env2,argv,30)
            assert check.returncode==0 and '1 passed' in check.stdout and 'LOADED' in check.stdout,check.stdout
            result[mode]='rewritten' if 'LOADED REWRITTEN' in check.stdout else 'plain'
        return tag,result
with ThreadPoolExecutor(3) as pool:
    data=dict(pool.map(run_alias,['base','reference',*list('ABCDEFGHI')]))
(OUT/'alias-extra.json').write_text(json.dumps(data,indent=2)+'\n')
print(data)
