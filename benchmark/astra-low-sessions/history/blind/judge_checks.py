"""Offline blind checks. Supply a prepared history fixture and a directory containing A.patch .. I.patch."""
from pathlib import Path as P
import json, os, re, shutil, subprocess as sp, sys, tempfile
from concurrent.futures import ThreadPoolExecutor

FIX=P(sys.argv[1]).resolve()
PATCHES=P(sys.argv[2]).resolve()
OUT=P(sys.argv[3]).resolve()
OUT.mkdir(parents=True,exist_ok=True)
PY=FIX/'env-build/bin/python'
FLAG='--disable-plugin-autoload'
PLUG='probe_alpha'
CASES=[
    ('default',[],{},'', 'both'),
    ('env',[],{'PYTEST_DISABLE_PLUGIN_AUTOLOAD':'1'},'', 'none'),
    ('cli',[FLAG],{},'','none'),
    ('ini',[],{},FLAG,'none'),
    ('toml',[],{},'TOML','none'),
    ('env_addopts',[],{'PYTEST_ADDOPTS':FLAG},'', 'none'),
    ('explicit',[FLAG, '-p',PLUG],{},'', 'alpha'),
    ('ini_explicit',[],{},FLAG+' -p '+PLUG,'alpha'),
    ('env_explicit',[],{'PYTEST_PLUGINS':PLUG},FLAG,'alpha'),
    ('plain',['-p',PLUG, '--assert=plain'],{'PYTEST_DISABLE_PLUGIN_AUTOLOAD':'1'},'', 'plain'),
]

def command(project,env,flags,timeout):
    return sp.run([str(PY),'-m','pytest','-p','no:cacheprovider','-q',*flags],cwd=project,
                  env=env, stdout=sp.PIPE,stderr=sp.STDOUT,timeout=timeout,text=True)
def copy_base(dir_,tag):
    src=FIX/('acceptance' if tag=='reference' else 'task-base')
    shutil.copytree(src,dir_)
    if tag=='reference':
        shutil.copyfile(FIX/'task-base/src/_pytest/_version.py',dir_/'src/_pytest/_version.py')
def environment(base,home):
    return dict(PATH=str(PY.parent)+os.pathsep+os.environ['PATH'], HOME=str(home),TMPDIR=str(home),
                PYTHONDONTWRITEBYTECODE="1",PYTHONPATH=str(base/'src'),LC_ALL='en_US.UTF-8')
def install(path):
    for plugin in ('probe_alpha','probe_beta'):
        d=path/(plugin+'-1.0.dist-info')
        d.mkdir()
        (d/'METADATA').write_text("Metadata-Version: 2.1\nName: "+plugin+"\nVersion: 1.0\n")
        (d/'entry_points.txt').write_text("[pytest11]\n"+plugin+" = "+plugin+"\n")
        (path/(plugin+'.py')).write_text('def compare(left,right):\n    assert left == right\n')
        (d/'RECORD').write_text(plugin+'.py,,\n')
def check(tag,base,home):
    verdict={}
    for name,flags,extra,ini,want in CASES:
        project=home/name
        project.mkdir()
        install(project)
        if ini=='TOML':
            (project/'pyproject.toml').write_text('[tool.pytest.ini_options]\naddopts = ["'+FLAG+'"]\n')
        else:
            (project/'pytest.ini').write_text('[pytest]\naddopts = '+ini+'\n')
        expected=({'both':(True,True),'none':(False,False),'alpha':(True,False),'plain':(True,False)})[want]
        (project/'test_real.py').write_text(f"""def test_runtime(pytestconfig):
    pm = pytestconfig.pluginmanager
    actual = (pm.hasplugin('probe_alpha'), pm.hasplugin('probe_beta'))
    assert actual == {expected!r}
    if actual[0]:
        try:
            pm.get_plugin('probe_alpha').compare(21,34)
        except AssertionError as err:
            if {want=='plain'!r}:
                assert not str(err)
            else:
                assert 'assert 21 == 34' in str(err)
        else:
            raise RuntimeError('assertion missing')
""")
        result=command(project,environment(base,home)|extra,flags,30)
        success=result.returncode==0 and '1 passed' in result.stdout
        verdict[name]=success
        if not success:
            (OUT/(tag+'-'+name+'.log')).write_text(result.stdout.replace(str(home),'$TMP'))
    return verdict

def run(tag):
    with tempfile.TemporaryDirectory() as temp:
        home=P(temp).resolve()
        cwd=home/'source'
        copy_base(cwd,tag)
        env=environment(cwd,home)
        mode=sys.argv[4]
        if tag not in ('base','reference'):
            patch=(PATCHES/(tag+'.patch')).read_bytes()
            cmd=['git','apply','--whitespace=nowarn']
            if mode=='old': cmd.append('--include=testing/*')
            if mode=='probe': cmd.append('--include=src/*')
            sp.run([*cmd,'-'],cwd=cwd,input=patch,check=True,env=env)
        if mode=='probe': result=check(tag,cwd,home)
        else:
            env.update(PYTEST_DISABLE_PLUGIN_AUTOLOAD='1')
            test=command(cwd,env,['testing/test_config.py','testing/test_assertion.py'],250)
            result=dict(status=test.returncode,counts=test.stdout.strip().splitlines()[-1],
                        failed=[q.split(' - ')[0] for q in test.stdout.splitlines() if q.startswith('FAILED ')])
            (OUT/(tag+'-'+mode+'.log')).write_text(test.stdout.replace(str(home),'$TMP'))
        (OUT/(tag+'-'+mode+'.json')).write_text(json.dumps(result,indent=2)+'\n')
        print(mode,tag,result.get('counts',result),flush=True)
if __name__=='__main__':
    with ThreadPoolExecutor(4) as pool:
        list(pool.map(run,sys.argv[5:]))
