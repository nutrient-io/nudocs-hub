import contextlib,datetime,io,os,subprocess,sys,tempfile,unittest
from pathlib import Path
from unittest.mock import patch
import runner
from drive import Drive

class MockDrive:
    def __init__(self,root,app,need): self.folder='fixture';self.app=app
    def existing(self,r):return None
    def check(self,r):
        if r.get('missing'):raise runner.Failure("missing")
    def fetch(self,r,out):self.check(r)
class Tests(unittest.TestCase):
    def setUp(self):
        self.temp=tempfile.TemporaryDirectory()
        self.addCleanup(self.temp.cleanup)
        self.h=Path(self.temp.name)/("nhub-"+"f"*24); self.h.mkdir(mode=0o700)
        for n in ['runner.py','receipt.py','drive.py','receipt-id','drive-folder','nhub','recipient']:
            p=self.h/n;p.write_text('age1'+'a'*58 if n=='recipient' else 'fixture');p.chmod(0o600)
        runner.record(self.h/'pins.json',dict(app=self.h.name,cli=runner.digest(self.h/'nhub'),recipient=runner.digest(self.h/'recipient'),folder=runner.digest(self.h/'drive-folder'),register=runner.digest(self.h/'receipt-id'),organization='test'))
    def runPrep(self,drive=MockDrive,timeout=False,warning=b''):
        def fake(args,**kw):
            if timeout and 'status' in args:raise subprocess.TimeoutExpired('status',170)
            if 'backup' in args:
                Path(args[args.index('--out')+1]).write_bytes(b"age-encryption.org/v1\nfixture")
            return subprocess.CompletedProcess([],0,stderr=warning)
        with patch.object(runner,'__file__',str(self.h/'runner.py')),patch.object(runner,'Drive',drive),patch.object(runner.subprocess,'run',fake),patch.object(sys,'argv',['runner','prepare']),contextlib.redirect_stdout(io.StringIO()):
            runner.main()
        return runner.read(self.h/'pending.json')
    def test_status_separates_readback_from_freshness_check(self):
        import json
        at=runner.now()
        created=(at-datetime.timedelta(hours=2)).isoformat()
        verified=(at-datetime.timedelta(hours=1)).isoformat()
        runner.record(self.h/'latest.json',dict(created=created,verified=verified,bytes=100,recoverable=True))
        runner.record(self.h/'status.json',dict(at=at.isoformat(),result='healthy',due=False))
        with patch.object(runner,'__file__',str(self.h/'runner.py')),patch.object(sys,'argv',['runner','status']),contextlib.redirect_stdout(io.StringIO()) as out:
            runner.main()
        status=json.loads(out.getvalue())
        self.assertEqual(status.get('export_started'),created)
        self.assertEqual(status.get('download_verified'),verified)
        self.assertEqual(status.get('encrypted_bytes'),100)
        self.assertEqual(status['last']['result'],'healthy')
    def test_drive_unavailable(self):
        def offline(*args):raise runner.Failure('offline')
        with self.assertRaises(runner.Failure):self.runPrep(offline)
        pending=runner.read(self.h/'pending.json')
        self.assertTrue(pending)
        self.assertTrue((self.h/pending['name']).is_file())
        self.assertEqual(runner.read(self.h/'status.json')['result'],'failed')
        self.assertEqual(self.runPrep(),pending)
    def test_owner_warning(self):
        self.assertFalse(self.runPrep(warning=b'Warning: owner eligibility unconfirmed')['recoverable'])
    def test_readiness_catchup(self):
        runner.record(self.h/'latest.json',dict(created=runner.now().isoformat(),recoverable=False))
        self.assertTrue(self.runPrep()['recoverable'])
    def test_status_timeout(self):
        self.assertFalse(self.runPrep(timeout=True)['recoverable'])
        self.assertEqual(runner.read(self.h/'status.json')['result'],'failed')
    def test_interrupted_queue(self):
        with patch.object(runner.os,'link',side_effect=OSError('unavailable')):
            with self.assertRaises(OSError):self.runPrep()
        self.assertTrue((self.h/'pending.json').exists())
        self.assertTrue(self.runPrep()['name'])
    def test_retry_and_quarantine(self):
        first=self.runPrep()
        self.assertEqual(self.runPrep(),first)
        (self.h/first['name']).unlink()
        second=self.runPrep();self.assertNotEqual(second['name'],first['name'])
        second['created']=(runner.now()-datetime.timedelta(days=2)).isoformat()
        runner.record(self.h/'pending.json',second)
        self.assertNotEqual(self.runPrep()['name'],second['name'])
        self.assertEqual(len(list(self.h.glob("quarantine-*"))),2)
    def test_remote_missing_and_catchup(self):
        fresh=dict(created=runner.now().isoformat(),recoverable=True)
        runner.record(self.h/'latest.json',fresh);self.assertEqual(self.runPrep(),{})
        runner.record(self.h/'latest.json',dict(fresh,missing=True));self.assertIn('sha256',self.runPrep())
    def test_fail_closed_on_pin_drift(self):
        (self.h/'recipient').write_text("wrong")
        with self.assertRaises(runner.Failure):self.runPrep()
        self.assertEqual(runner.read(self.h/'status.json')['result'],'failed')
    def test_listing(self):
        d=object.__new__(Drive)
        d.folder='folder'
        d.need=runner.need
        d.meta=lambda _:dict(url='private')
        seen=[]
        d.check=lambda r:seen.append(r['id'])
        f=dict(title='x.age',id='right')
        empty=dict(files=[],next_page_token='more')
        r=dict(name='x.age')
        with patch.object(d,'call',side_effect=[empty,dict(files=[f])]):
            self.assertEqual(d.existing(r),'right')
            self.assertEqual(seen,['right'])
        for pages in ([empty,empty],[dict(files=[f,f])],[dict(files=[])]):
            with patch.object(d,'call',side_effect=pages),self.assertRaises(runner.Failure):
                d.existing(dict(r,id='right'))
    def test_deadline(self):
        def stall(*a):import time;time.sleep(2)
        d=object.__new__(Drive)
        with patch.object(d,'_request',stall),patch('drive.signal.alarm',wraps=__import__('signal').alarm) as alarm:
            alarm.side_effect=lambda n:alarm._mock_wraps(min(n,1))
            with self.assertRaises(TimeoutError):d.rpc('never',{})
if __name__=='__main__':unittest.main()
