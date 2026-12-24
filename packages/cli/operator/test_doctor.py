"""Exercise the actual pre-enrollment connector probe without a live account."""
import json, subprocess, tempfile, unittest
from pathlib import Path
from test_schedule import executable

class DoctorTests(unittest.TestCase):
    def probe(self,missing=''):
        with tempfile.TemporaryDirectory() as td:
            root=Path(td).resolve()
            log=root/'calls'
            executable(root/'codex','''#!/usr/bin/python3 -B
import json,os,sys
assert sys.argv[1:]==['app-server']
for line in sys.stdin:
    req=json.loads(line)
    if req['method']=='initialized':continue
    assert req['method'] in ('initialize','thread/start','mcpServerStatus/list')
    result={'thread':{'id':'fixture'}}
    if req['method']=='mcpServerStatus/list':
        name=req['params']['serverName']
        with open(os.environ['LOG'],'a') as log:print(name,file=log)
        tools={'codex_apps':['google_drive.'+op for op in ('fetch','upload_file','get_file_metadata','list_folder_page')],
               'artifact-hub':['publish_inline','update','download','get']}[name]
        if os.environ['MISSING']=='upload_file' and name=='codex_apps':tools.remove('google_drive.upload_file')
        result={'data':[] if os.environ['MISSING']==name else [{'tools':tools}]}
    print(json.dumps(dict(id=req['id'],result=result)),flush=True)
''')
            env=dict(PATH=str(root)+':/usr/bin:/bin',HOME=str(root),MISSING=missing,LOG=str(log))
            result=subprocess.run(['/usr/bin/python3','-B',Path(__file__).resolve().with_name('doctor.py')],
                                  env=env,cwd=root,text=True,capture_output=True,timeout=10)
            self.assertEqual(result.returncode,0,result.stderr)
            data=json.loads(result.stdout)
            self.assertEqual(data['drive'],missing not in ('codex_apps','upload_file'))
            self.assertEqual(data['hub'],missing!='artifact-hub')
            self.assertEqual(log.read_text().splitlines(),['codex_apps','artifact-hub'])
            if missing=='upload_file':self.assertEqual(data['drive_error'],'missing-tools')
            elif missing:
                key='drive' if missing=='codex_apps' else 'hub'
                self.assertEqual(data[key+'_error'],'connector-unavailable')
            else:self.assertEqual(data,dict(drive=True,hub=True))

    def test_both_connectors_before_enrollment(self):self.probe()
    def test_missing_drive(self):self.probe('codex_apps')
    def test_missing_hub(self):self.probe('artifact-hub')
    def test_partial_drive(self):self.probe('upload_file')

    def test_installed_connection_still_requires_pins(self):
        from drive import Drive
        from unittest.mock import patch
        with tempfile.TemporaryDirectory() as td,patch('drive.subprocess.Popen') as popen:
            with self.assertRaises(FileNotFoundError):
                Drive.__new__(Drive).connect(Path(td))
            popen.assert_not_called()
