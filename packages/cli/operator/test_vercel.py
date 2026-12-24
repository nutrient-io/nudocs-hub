from pathlib import Path
from unittest.mock import patch
import json,os,sys,tempfile,subprocess,unittest
from test_enroll import FakeDrive, installed_fixture
import enroll,runner

class ProviderTests(unittest.TestCase):
    def setUp(self):
        installed_fixture(self)
        tools=patch.object(enroll,'resolve_tool',return_value=str(Path(sys.executable).resolve()))
        tools.start()
        self.addCleanup(tools.stop)

    def test_dedicated_production_target(self):
        with tempfile.TemporaryDirectory() as folder:
            root=Path(folder).resolve()
            state=root/'state'
            state.mkdir(mode=0o700)
            app='nhub-'+'1'*24
            doc=state/(app+'.json')
            runner.record(doc,dict(App=app,Scope='sample',Stage='ready',ProjectID='prj_fixture',Admin='owner@example.test'))
            target=root/app
            target.mkdir(mode=0o700)
            with patch.object(enroll,'Drive',FakeDrive),patch.object(enroll,'run_provider',return_value=subprocess.CompletedProcess([],0)) as run:
                enroll.stage(target,app,'sample','testfolder012345','age1'+'b'*58,'user@example.test','vercel',state,sys.executable)
                args=run.call_args.args[0]
                self.assertEqual(args[1:3],['vercel','status'])
                self.assertIn('--scope',args)
                self.assertNotIn('--org',args)
                self.assertIn('--require-owner',args)
            pins=runner.read(target/'pins.json')
            cmd=runner.provider_command(target,pins,'backup')
            self.assertEqual(cmd[1:3],['vercel','backup'])
            self.assertEqual(cmd[cmd.index('--scope')+1],'sample')
            self.assertFalse((target/'identity').exists())
            self.assertEqual(runner.provider_env(pins,target)['NHUB_VERCEL_CLI'],sys.executable)
            with patch.dict(os.environ,{'PATH':'/unrelated'}):
                import shutil
                path=runner.provider_env(pins,target)['PATH']
                self.assertEqual(shutil.which('node',path=path),str(Path(pins['node_dir'])/'node'))
            (target/'state'/doc.name).write_text('{}')
            with self.assertRaises(runner.Failure):runner.provider_command(target,pins,'backup')
    def test_shim_cannot_be_required_at_backup_time(self):
        import shlex
        with tempfile.TemporaryDirectory() as td:
            shim=Path(td)/'node'
            actual=subprocess.check_output(['node','-p','process.execPath'],text=True).strip()
            shim.write_text('#!/bin/sh\n[ "$PWD" = '+shlex.quote(os.getcwd())+' ] || exit 74\nexec '+shlex.quote(actual)+' "$@"\n')
            shim.chmod(0o700)
            with patch.dict(os.environ,{'PATH':td+os.pathsep+os.environ['PATH']}):
                self.assertEqual(enroll.node_directory(),str(Path(actual).parent))
                env=runner.provider_env(dict(provider='vercel',node_dir=enroll.node_directory(),vercel_cli=sys.executable))
                self.assertEqual(subprocess.check_output(['node','-p','process.execPath'],cwd=td,env=env,text=True).strip(),actual)
    def test_timeout_allows_export_cleanup(self):
        with tempfile.TemporaryDirectory() as td:
            mark=Path(td)/'clean'
            script='import signal,time,sys,pathlib; signal.signal(signal.SIGTERM,lambda *_:(pathlib.Path(sys.argv[1]).touch(),sys.exit(1))); time.sleep(25)'
            with self.assertRaises(subprocess.TimeoutExpired):
                runner.run_provider([sys.executable,'-c',script,str(mark)],capture_output=True,timeout=1)
            self.assertTrue(mark.exists())

    def test_cloudflare_pins_account(self):
        with tempfile.TemporaryDirectory() as td:
            root=Path(td).resolve()
            state=root/'state'
            state.mkdir(mode=0o700)
            app='nhub-'+'1'*24
            runner.record(state/(app+'.json'),dict(App=app,AccountID='a'*32,Stage='ready',Carrier=dict(App=app,Scope='sample')))
            target=root/app
            target.mkdir(mode=0o700)
            with patch.object(enroll,'Drive',FakeDrive),patch.dict(os.environ,{'NHUB_WRANGLER_CLI':sys.executable}),patch.object(enroll,'run_provider',return_value=subprocess.CompletedProcess([],0)):
                enroll.stage(target,app,'sample','testfolder012345','age1'+'b'*58,'user@example.test','cloudflare',state,sys.executable)
            pins=runner.read(target/'pins.json')
            cmd=runner.provider_command(target,pins,'backup')
            self.assertEqual(cmd[1:3],['cloudflare','backup'])
            self.assertEqual(cmd[cmd.index('--account')+1],'a'*32)
            self.assertEqual(runner.provider_env(pins,target)['NHUB_WRANGLER_CLI'],sys.executable)
    def test_cloudflare_explicit_wrangler_path(self):
        with tempfile.TemporaryDirectory() as td:
            root=Path(td).resolve()
            state=root/'state'
            state.mkdir(mode=0o700)
            app='nhub-'+'2'*24
            runner.record(state/(app+'.json'),dict(App=app,AccountID='a'*32,Stage='ready',Carrier=dict(App=app,Scope='sample')))
            target=root/app
            target.mkdir(mode=0o700)
            with patch.object(enroll,'Drive',FakeDrive),patch.dict(os.environ,{'NHUB_WRANGLER_CLI':'/missing','NHUB_VERCEL_CLI':sys.executable}),patch.object(enroll,'run_provider',return_value=subprocess.CompletedProcess([],0)):
                enroll.stage(target,app,'sample','testfolder012345','age1'+'b'*58,'user@example.test','cloudflare',state,None,wrangler=Path(sys.executable))
            self.assertEqual(runner.read(target/'pins.json')['vercel_cli'],sys.executable)
            self.assertEqual(runner.provider_env(runner.read(target/'pins.json'),target)['NHUB_WRANGLER_CLI'],sys.executable)
    def test_reject_unrecognized_provider(self):
        with self.assertRaises(runner.Failure):
            runner.provider_command(Path('.'),dict(app='test',organization='test',provider='other'),'backup')
if __name__=='__main__':unittest.main()
