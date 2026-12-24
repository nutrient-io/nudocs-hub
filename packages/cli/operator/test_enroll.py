import contextlib, hashlib, io, json, os, subprocess, sys, tempfile, unittest
from pathlib import Path
from unittest.mock import patch
import enroll, runner, receipt

def installed_fixture(case):
    """Model the exported layout, without requiring a release binary in git."""
    import shutil
    tmp=tempfile.TemporaryDirectory()
    case.addCleanup(tmp.cleanup)
    base=Path(tmp.name).resolve()
    source=base/'operator'
    source.mkdir()
    for name in ('enroll.py','drive.py','receipt.py','runner.py'):
        shutil.copyfile(Path(__file__).with_name(name),source/name)
    (base/'bin/vercel-runtime').mkdir(parents=True)
    (base/'bin/vercel-runtime/helper.cjs').write_text('throw Error("test helper must not execute")')
    (base/'bin/nhub').write_text('#!/bin/sh\nexit 1\n')
    loc=patch.object(enroll,'__file__',str(source/'enroll.py'))
    loc.start()
    case.addCleanup(loc.stop)

class FakeDrive:
    tools={'google_drive.'+name for name in ('fetch','upload_file','get_file_metadata','list_folder_page')}
    def __init__(self,root,app,need):
        self.app,self.root,self.need=app,root,need
        self.folder=(root/'drive-folder').read_text().strip()
        self.remote='fixture_file_0123'
        self.page=[]
    def available(self,name):return {'publish_inline','get','update','download'}
    def parent(self):pass
    def meta(self,folder):return {'url':'https://drive.google.com/drive/folders/'+folder}
    def existing(self,r):return self.remote
    def call(self,tool,**kw):
        if tool=='list_folder_page':return dict(files=self.page)
        raise AssertionError('Unexpected write via app server')
    def fetch(self,r,out):out.write_bytes(b'test ciphertext')

class EnrollTests(unittest.TestCase):
    def setUp(self):
        installed_fixture(self)
        self.temp=tempfile.TemporaryDirectory()
        self.addCleanup(self.temp.cleanup)
        self.app='nhub-'+'e'*24
        self.root=Path(self.temp.name).resolve()/self.app
        self.root.mkdir(mode=0o700)
        self.folder='owner_folder_12345'
        self.owner='tester@example.org'
        self.drive=FakeDrive.__new__(FakeDrive)
        (self.root/'drive-folder').write_text(self.folder)
        FakeDrive.__init__(self.drive,self.root,self.app,runner.need)
        self.drive.page=[]
    def stage(self):
        with patch.object(enroll,'Drive',return_value=self.drive),patch.object(enroll,'resolve_tool',return_value=str(Path(sys.executable).resolve())),patch.object(enroll.subprocess,'run',return_value=subprocess.CompletedProcess([],0)):
            enroll.stage(self.root,self.app,'example',self.folder,'age1'+'a'*58,self.owner)
        self.pins=runner.read(self.root/'pins.json')
    def queue(self,payload=b'age-encryption.org/v1\nfixture'):
        f=self.root/(self.app+'-20261221T000000Z-'+'b'*20+'.age')
        f.write_bytes(payload)
        r=dict(app=self.app,name=f.name,bytes=len(payload),folder=self.folder,sha256=runner.digest(f),created=runner.now().isoformat(),recoverable=True)
        runner.record(self.root/'pending.json',r)
        return f
    def call(self,*args):
        with patch.object(runner,'__file__',str(self.root/'runner.py')),patch.object(runner,'Drive',return_value=self.drive),patch.object(sys,'argv',['runner','finish',*args]),contextlib.redirect_stdout(io.StringIO()):
            runner.main()
    def create(self,d,root,r,create=False):
        self.assertTrue(create)
        self.assertIn('verified',r)
        (root/'receipt-id').write_text('fixture')
        return 'private'
    def test_first_transfer(self):
        self.stage()
        self.assertEqual(self.pins['owner'],hashlib.sha256(self.owner.encode()).hexdigest())
        self.assertFalse((self.root/'receipt-id').exists())
        f=self.queue()
        with patch.object(runner,'capture',side_effect=self.create):self.call()
        self.assertFalse(f.exists())
        self.assertTrue(runner.read(self.root/'latest.json')['recoverable'])
        self.assertEqual(runner.read(self.root/'pins.json')['register'],runner.digest(self.root/'receipt-id'))
    def test_retry_remote_without_duplicate(self):
        self.stage()
        f=self.queue()
        with patch.object(runner,'capture',side_effect=runner.Failure('unavailable')),self.assertRaises(runner.Failure):self.call()
        self.assertTrue(f.exists())
        with patch.object(runner,'capture',side_effect=self.create):self.call()
        self.assertFalse(f.exists())
    def test_failed_download_never_enrolls(self):
        self.stage()
        f=self.queue()
        with patch.object(self.drive,'fetch',side_effect=runner.Failure('changed')),patch.object(runner,'capture') as cap,self.assertRaises(runner.Failure):self.call()
        cap.assert_not_called()
        self.assertTrue(f.exists())
        self.assertFalse((self.root/'latest.json').exists())
    def test_empty_folder_required(self):
        self.drive.page=['other']
        with self.assertRaises(runner.Failure):self.stage()
    def test_missing_register_service(self):
        with patch.object(self.drive,'available',return_value={}),self.assertRaises(runner.Failure):self.stage()
    def test_refuse_plaintext(self):
        self.stage()
        self.queue(b'plain')
        with self.assertRaises(runner.Failure):self.call()
        self.assertFalse((self.root/'latest.json').exists())
    def test_wrong_id_or_no_upload(self):
        self.stage()
        f=self.queue()
        with self.assertRaises(runner.Failure):self.call('other_fixture_id')
        self.drive.remote=None
        with self.assertRaises(runner.Failure):self.call()
        self.assertTrue(f.exists())
    def test_instructions_scoped(self):
        self.stage()
        with contextlib.redirect_stdout(io.StringIO()) as out:
            runner.instructions(self.root,self.folder)
        self.assertIn(self.app,out.getvalue())
        self.assertIn(self.folder,out.getvalue())
        self.assertNotIn(self.owner,out.getvalue())
    def test_independent_receipt_read_only(self):
        self.stage()
        self.queue()
        pending=runner.read(self.root/'pending.json')
        pending['verified']=pending['created']
        (self.root/'receipt-id').write_text('independent')
        body=receipt.render(self.root,pending)
        record=dict(id='independent',owner={'email':self.owner},title='NuDocs Hub backup receipts',
                    link={'mode':'restricted'},data_class='confidential',current_version_id='one')
        response=dict(expected_general_access=dict(link_role=None,organisation_role=None))
        def rpc(method,params):
            self.assertEqual(method,'mcpServer/tool/call')
            self.assertIn(params['tool'],('download','get'))
            result={'html':body} if params['tool']=='download' else response if params['arguments'].get('general_access_only') else {'item':record}
            return dict(structuredContent=result)
        self.drive.rpc=rpc
        self.drive.tid='fixture'
        verify=lambda:receipt.capture(self.drive,self.root,pending,verify_only=True)
        self.assertEqual(verify(),pending['sha256'])
        body+='changed'
        with self.assertRaises(runner.Failure):verify()
        body=receipt.render(self.root,pending)
        record['owner']['email']='other@example.org'
        with self.assertRaises(runner.Failure):verify()
        record['owner']['email']=self.owner
        response['expected_general_access']['organisation_role']='viewer'
        with self.assertRaises(runner.Failure):verify()
    def test_invalid_folder_url(self):
        with self.assertRaises(runner.Failure):enroll.folder_id('https://invalid.example/folders/'+self.folder)
        self.assertEqual(enroll.folder_id('https://drive.google.com/drive/u/2/folders/'+self.folder+'?usp=sharing'),self.folder)
    def test_refuse_private_input(self):
        with self.assertRaises(runner.Failure):enroll.stage(self.root,self.app,'example',self.folder,'private',self.owner)
        self.assertFalse((self.root/'recipient').exists())

if __name__=='__main__':unittest.main()
