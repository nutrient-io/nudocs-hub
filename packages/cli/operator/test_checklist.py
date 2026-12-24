"""Offline end-to-end checks. Only synthetic arguments and an isolated app server."""
import datetime, hashlib, json, os, subprocess, tempfile, unittest
from pathlib import Path
import checklist, fixture, runner
from test_schedule import executable

class ProgressTests(unittest.TestCase):
    def setUp(self):
        temp=tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.root=Path(temp.name).resolve()
        self.run_dir=self.root/'trial folder'
        self.run_dir.mkdir(mode=0o700)
        self.folder='folder000000'
        self.owner='fixture@example.test'
        self.app='nhub-'+'a'*24
        self.notes=self.run_dir/'checklist.json'
        self.log=self.root/'calls'
        executable(self.root/'codex','''#!/usr/bin/python3 -B
import json,os,sys
assert sys.argv[1:]==['app-server']
mode=os.environ.get('TEST_MODE')
for raw in sys.stdin:
    req=json.loads(raw)
    if 'id' not in req:continue
    data=req['params']
    result={'thread':dict(id='fake')}
    if req['method']=='mcpServerStatus/list':
        tools=['google_drive.'+k for k in ('fetch','upload_file','list_folder_page','get_file_metadata')]
        if mode=='missing-list':tools.remove('google_drive.list_folder_page')
        if data['serverName']=='artifact-hub':
            tools=['get','download','update','publish_inline','search']
            if mode=='no-publish':tools.remove('publish_inline')
        result=dict(data=[dict(tools=tools)])
    elif req['method']=='mcpServer/tool/call':
        target=data['tool']
        with open(os.environ['TRACE'],'a') as f:print(target,file=f)
        if target=='google_drive.get_file_metadata':
            result=dict(structuredContent=dict(id=data['arguments']['fileId'],shared=mode=='shared',
                drive_id=None,file_or_folder='folder',title='NuDocs Hub recovery',url='local-test',
                permissions=[dict(type='user',role='owner',emailAddress='fixture@example.test')],
                current_user_can_share=True))
        elif target=='google_drive.list_folder_page':
            assert data['arguments']==dict(url='local-test',page_size=1)
            result=dict(structuredContent=dict(files=[{}] if mode=='occupied' else []))
            if mode=='unauthorized':result=dict(isError=True,content=[dict(text='private-error')])
        elif target=='search':
            assert data['server']=='artifact-hub'
            assert data['arguments']['limit']==1 and data['arguments']['query'].startswith('nhub-readiness-')
            result=dict(structuredContent=dict(items=[]))
            if mode=='hub-denied':result=dict(isError=True,content=[dict(text='private-error')])
            if mode=='hub-malformed':result=dict(structuredContent={})
        else:raise RuntimeError('unexpected operation')
    print(json.dumps(dict(id=req['id'],result=result)),flush=True)
''')

    def invoke(self,*args,provider='fly',mode='ok',owner=None,success=True):
        proc=subprocess.run(['/usr/bin/python3','-B',Path(checklist.__file__).resolve(),
                '--provider',provider,'--run',self.run_dir,*args],
                cwd=self.root,env=dict(PATH=str(self.root)+':/usr/bin:/bin',HOME=str(self.root),
                TRACE=str(self.log),TEST_MODE=mode),text=True,input=(owner or self.owner)+'\n',
                capture_output=True,timeout=15)
        out=proc.stdout+proc.stderr
        self.assertEqual(proc.returncode,0 if success else 1,out)
        for sensitive in [self.folder,self.owner,'private-error',self.app]:
            self.assertNotIn(sensitive,out)
            if self.notes.exists():self.assertNotIn(sensitive,self.notes.read_text())
        return out

    def test_connector_failures_invalidate_prior_pass(self):
        for mode,what in [('shared','unshared'),('missing-list','incomplete'),
                          ('unauthorized','authorization'),('occupied','empty'),
                          ('hub-denied','read failed'),('hub-malformed','read failed'),
                          ('no-publish','tools incomplete')]:
            with self.subTest(mode=mode):
                self.invoke('--folder',self.folder)
                self.invoke('--mark','access')
                out=self.invoke('--folder',self.folder,mode=mode,success=False)
                self.assertIn(what,out)
                data=runner.read(self.notes)
                self.assertNotIn('access',data['marks'])
                self.assertNotIn('checked',data)
        self.assertIn('Wrong Drive owner',self.invoke('--folder',self.folder,owner='other@example.test',success=False))

    def test_reopen_and_staleness(self):
        self.assertIn('Next 01',self.invoke())
        self.assertIn('Connector reads',self.invoke('--folder',self.folder))
        self.assertEqual(self.log.read_text().splitlines(),['google_drive.get_file_metadata',
                         'google_drive.get_file_metadata','google_drive.list_folder_page','search'])
        self.assertIn('Next 02',self.invoke('--mark','access'))
        self.assertIn('Next 02',self.invoke())
        self.assertIn('different provider',self.invoke(provider='vercel',success=False))
        self.assertIn('First complete',self.invoke('--mark','local',success=False))
        data=runner.read(self.notes)
        data['checked']=(runner.now()-datetime.timedelta(hours=13)).isoformat()
        runner.record(self.notes,data)
        self.assertIn('Stale checks',self.invoke())
        self.assertIn('Stale checks',self.invoke('--mark','access',success=False))

    def test_invalid_folder_recheck_clears_readiness(self):
        self.invoke('--folder',self.folder)
        self.invoke('--mark','access')
        self.invoke('--folder','?',success=False)
        latest=self.invoke()
        self.assertIn('Next 01',latest)
        self.assertIn('latest recheck incomplete',latest)
        self.assertNotIn('access',runner.read(self.notes)['marks'])

    def seed(self):
        runner.record(self.run_dir/'fixture.json',dict(origin='https://'+self.app+'.fly.dev',
                      item='1'*26,thread='2'*26,complete=True,versions=['3'*26,'4'*26],hashes=fixture.HASHES))
        public=self.run_dir/'recipient'
        public.write_text('age1'+'a'*58+'\n')
        public.chmod(0o600)

    def test_saved_progress_through_cleanup(self):
        self.invoke('--folder',self.folder)
        self.invoke('--mark','access')
        self.seed()
        self.assertIn('--mark custody',self.invoke())
        self.assertIn('enroll.py',self.invoke('--mark','custody'))
        home=self.run_dir/'backups'/self.app
        home.parent.mkdir(mode=0o700)
        home.mkdir(mode=0o700)
        pins=dict(app=self.app,recipient=runner.digest(self.run_dir/'recipient'),
                  folder=checklist.fingerprint(self.folder+'\n'),owner=checklist.fingerprint(self.owner))
        runner.record(home/'pins.json',pins)
        self.assertIn('Next 06',self.invoke())
        self.invoke('--mark','scheduled',success=False)
        runner.record(home/'pending.json',{})
        self.assertIn('pending',self.invoke(success=False))
        (home/'pending.json').unlink()
        runner.record(home/'receipt-id','fixture')
        pins.update(register=runner.digest(home/'receipt-id'))
        runner.record(home/'pins.json',pins)
        runner.record(home/'status.json',dict(result='verified'))
        at=runner.now().isoformat()
        payload=b'fixture-ciphertext'
        runner.record(home/'latest.json',dict(app=self.app,folder=self.folder,created=at,verified=at,
            recoverable=True,sha256=hashlib.sha256(payload).hexdigest(),bytes=len(payload)))
        self.assertIn('Next 07',self.invoke('--mark','scheduled'))
        archive=self.run_dir/'scheduled.age'
        archive.write_bytes(payload)
        archive.chmod(0o600)
        self.assertIn('--mark recovered',self.invoke('--mark','local'))
        self.assertIn('--mark cleanup',self.invoke('--mark','recovered'))
        self.assertIn('finish local disposal',self.invoke('--mark','cleanup'))
        archive.write_bytes(b'wrong')
        self.assertIn('differs',self.invoke(success=False))

    def test_no_other_directory(self):
        self.invoke('--folder',self.folder)
        self.seed()
        self.assertIn('Wrong provider',self._mismatch())
        self.notes.chmod(0o644)
        self.assertIn('unsafe',self.invoke(success=False))

    def _mismatch(self):
        proof=runner.read(self.run_dir/'fixture.json')
        proof['origin']='https://'+self.app+'.vercel.app'
        runner.record(self.run_dir/'fixture.json',proof)
        return self.invoke(success=False)
