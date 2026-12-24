"""Offline process tests for the installed runner. No real provider binaries."""
import json, os, subprocess, tempfile, unittest
from pathlib import Path
from unittest.mock import patch
import enroll, receipt, runner
from test_enroll import FakeDrive

def executable(path,script):
    path.parent.mkdir(parents=True,exist_ok=True)
    path.write_text(script)
    path.chmod(0o700)

def fake_tools(folder):
    for name in ('docker','codex','fly'):
        executable(folder/name,'#!/bin/sh\nexit 0\n')
    return {'PATH':str(folder)+':/usr/bin:/bin'}

class ScheduleTests(unittest.TestCase):
    def setUp(self):
        self.temp=tempfile.TemporaryDirectory()
        self.addCleanup(self.temp.cleanup)
        base=Path(self.temp.name).resolve()
        self.home=base/('nhub-'+'d'*24)
        self.bin=base/'trusted tools'
        self.bad=base/'wrong'
        self.log=base/'log'
        self.env=dict(fake_tools(self.bin),HOME=str(base),TRACE=str(self.log))
        for name in ('docker','fly','flyctl','codex','node'):
            executable(self.bad/name,'#!/bin/sh\necho wrong >> "$TRACE"\nexit 71\n')
        for name in ('docker','fly'):
            executable(self.bin/name,'#!/bin/sh\necho '+name+' >> "$TRACE"\n')
        # A Node launcher stands in for npm Codex. Only the local JSON-RPC
        # handshake and empty folder are needed to exercise prepare.
        executable(self.bin/'node','''#!/bin/sh
if [ "$1" = -p ]; then echo "$0"; exit; fi
exec /usr/bin/python3 -B "$@"
''')
        executable(self.bin/'codex','''#!/usr/bin/env node
import json,os,sys
with open(os.environ['TRACE'],'a') as log:print('codex',file=log)
for line in sys.stdin:
    req=json.loads(line)
    if 'id' not in req:continue
    meta=dict(id='folder123456',shared=False,drive_id=None,permissions=[dict(type='user',role='owner',emailAddress='test@example.org')],current_user_can_share=True,file_or_folder='folder',title='NuDocs Hub recovery',url='fixture')
    result={'thread':{'id':'fixture'},'data':[{'tools':['google_drive.get_file_metadata','google_drive.list_folder_page']}],'structuredContent':dict(meta,files=[])}
    params=req.get('params',{})
    if params.get('server')=='artifact-hub':
        assert params['tool'] in ('get','download')
        item=dict(id='fixture',title='NuDocs Hub backup receipts',owner=dict(email='test@example.org'),link=dict(mode='restricted'),data_class='confidential',current_version_id='one')
        result['structuredContent']=dict(item=item,expected_general_access=dict(link_role=None,organisation_role=None),html=open('fixture.html').read())
    print(json.dumps(dict(id=req['id'],result=result)),flush=True)
''')
        for name in ('runner.py','drive.py','receipt.py'):
            src=Path(enroll.__file__).parent/name
            dst=base/'pilot/operator'/name
            dst.parent.mkdir(parents=True,exist_ok=True)
            dst.write_bytes(src.read_bytes())
        executable(base/'pilot/bin/nhub','''#!/bin/sh
set -e
if [ "$1" = --version ]; then echo "hub 0.1.5"; exit; fi
docker info
if command -v flyctl >/dev/null; then flyctl status; else fly status; fi
if [ "$2" = backup ]; then
    for out do :; done
    echo age-encryption.org/v1 > "$out"
fi
''')
        self.source=base/'pilot/operator/enroll.py'

    def stage(self):
        staging=self.home.parent/'.enroll'
        staging.mkdir(mode=0o700)
        with patch.dict(os.environ,self.env,clear=True),patch.object(enroll,'__file__',str(self.source)),patch.object(enroll,'Drive',FakeDrive):
            enroll.stage(staging,self.home.name,'example','folder123456','age1'+'a'*58,'test@example.org')
        staging.rename(self.home)
        self.assertEqual(self.log.read_text().splitlines(),['docker','fly'])
        self.log.write_text('')

    def prepare(self,path,success=True):
        result=subprocess.run(['/usr/bin/python3','-B',self.home/'runner.py','prepare'],cwd=self.home,
                              env=dict(self.env,PATH=path),capture_output=True,text=True,timeout=15)
        self.assertNotIn('wrong',self.log.read_text())
        if success:
            self.assertEqual(result.returncode,0,result.stderr)
            self.assertEqual(json.loads(result.stdout)['folder'],'folder123456')
            self.assertEqual(self.log.read_text().splitlines(),['docker','fly','docker','fly','codex'])
        else:self.assertNotEqual(result.returncode,0)

    def test_minimal_path(self):
        self.stage()
        self.prepare('/usr/bin:/bin')

    def invoke(self,action,**overrides):
        return subprocess.run(['/usr/bin/python3','-B',self.home/'runner.py',action],cwd=self.home,
                              env=dict(dict(self.env,PATH=str(self.bad)+':/usr/bin:/bin'),**overrides),
                              capture_output=True,text=True,timeout=15)

    def test_task_checks_local_docker_before_export(self):
        self.stage()
        prompt=self.invoke('instructions')
        self.assertEqual(prompt.returncode,0)
        self.assertIn(' preflight',prompt.stdout)
        self.assertLess(prompt.stdout.index(' preflight'),prompt.stdout.index(' prepare'))
        only=self.invoke('probe-instructions')
        self.assertEqual(only.returncode,0)
        self.assertIn(' preflight',only.stdout)
        self.assertNotIn(' prepare',only.stdout)

    def test_task_denial_writes_nothing_and_redacts(self):
        self.stage()
        executable(self.bin/'docker','#!/bin/sh\necho sensitive-fixture >&2; exit 1\n')
        before={p.name for p in self.home.iterdir()}
        r=self.invoke('preflight',DOCKER_HOST='unix:///tmp/test.sock')
        self.assertEqual(r.returncode,1)
        self.assertIn("Docker",r.stderr)
        self.assertNotIn("sensitive-fixture",r.stdout+r.stderr)
        self.assertEqual(before,{p.name for p in self.home.iterdir()})
        self.assertEqual(self.log.read_text(),'')

    def test_preserves_docker_launcher_name(self):
        # OrbStack dispatches on argv[0]. The canonical target cannot
        # serve Docker commands when invoked under its own basename.
        target=self.bin/'docker-tools'
        (self.bin/'docker').rename(target)
        (self.bin/'docker').symlink_to(target)
        self.stage()
        executable(target,'''#!/bin/sh
test "${0##*/}" = docker || exit 127
case "$1 $2" in
  "context inspect") echo unix:///private/tmp/example.sock;;
  "--host unix:///private/tmp/example.sock") test "$3" = info && echo 29.0.0;;
  *) exit 44;;
esac
''')
        result=self.invoke('preflight')
        self.assertEqual(result.returncode,0,result.stderr)
        self.assertEqual(self.log.read_text(),'')
        alias=self.home/'tools/docker'
        alias.unlink()
        alias.symlink_to(self.bad/'docker')
        self.assertNotEqual(self.invoke('preflight').returncode,0)
        self.assertEqual(self.log.read_text(),'')

    def test_task_success_checks_pinned_executables_and_refuses_remote(self):
        self.stage()
        executable(self.bin/'docker','''#!/bin/sh
case "$1 $2" in
  "context inspect") echo unix:///private/tmp/example.sock;;
  "--host unix:///private/tmp/example.sock") test "$3" = info && echo 28.0.2;;
  *) exit 44;;
esac
''')
        before={p.name for p in self.home.iterdir()}
        r=self.invoke('preflight')
        self.assertEqual(r.returncode,0,r.stderr)
        self.assertIn('Docker',r.stdout)
        self.assertEqual(self.invoke('preflight',DOCKER_HOST='tcp://127.0.0.1:1234').returncode,1)
        self.assertEqual(before,{p.name for p in self.home.iterdir()})
        self.assertEqual(self.log.read_text(),'')

    def test_shadowed_tools(self):
        self.stage()
        self.prepare(str(self.bad)+':/usr/bin:/bin')

    def test_receipt_readback_without_provider_tools(self):
        self.stage()
        data=dict(app=self.home.name,folder='folder123456',name='test.age',created='now',verified='now',bytes=1,sha256='a'*64)
        (self.home/'fixture.html').write_text(receipt.render(self.home,data))
        identity=self.home/'receipt-id'
        identity.write_text('fixture')
        identity.chmod(0o600)
        pins=runner.read(self.home/'pins.json')
        runner.record(self.home/'pins.json',dict(pins,register=runner.digest(identity)))
        runner.record(self.home/'latest.json',data)
        (self.bin/'docker').unlink()
        result=subprocess.run(['/usr/bin/python3','-B',self.home/'receipt.py','--home',self.home],
                              env=dict(self.env,PATH=str(self.bad)+':/usr/bin:/bin'),capture_output=True,text=True,timeout=15)
        self.assertEqual(result.returncode,0,result.stderr)
        self.assertEqual(result.stdout.strip(),data['sha256'])
        self.assertEqual(self.log.read_text().splitlines(),['codex'])

    def test_manager_shim_only_at_enrollment(self):
        shims=self.home.parent/'.asdf/shims'
        executable(shims/'codex','#!/bin/sh\nexit 73\n')
        self.env.update(PATH=str(shims)+':'+self.env['PATH'])
        executable(self.bin/'asdf','#!/bin/sh\n[ "$1" = which ] && echo "$HOME/trusted tools/$2"\n')
        self.stage()
        self.prepare('/usr/bin:/bin')

    def test_missing_codex_does_not_use_another_account(self):
        self.stage()
        (self.bin/'codex').unlink()
        self.prepare(str(self.bad)+':/usr/bin:/bin',False)
        self.assertTrue((self.home/'pending.json').is_file())

    def test_missing_enrolled_tool_never_falls_back(self):
        self.stage()
        (self.bin/'fly').unlink()
        self.prepare(str(self.bad)+':/usr/bin:/bin',False)

    def test_missing_pins_do_not_enable_legacy_fallback(self):
        self.stage()
        pins=runner.read(self.home/'pins.json')
        del pins['tools']
        runner.record(self.home/'pins.json',pins)
        self.prepare(str(self.bad)+':/usr/bin:/bin',False)
