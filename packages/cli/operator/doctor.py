"""List connector capabilities without opening, creating or sharing files."""
from pathlib import Path
import json,tempfile
from drive import Drive
from enroll import codex_tools

def require(ok,reason):
    if not ok:raise RuntimeError(reason)

def check():
    result={'drive':False,'hub':False}
    with tempfile.TemporaryDirectory() as folder:
        # Pre-enrollment probes have no installed runner or pins. Resolve the
        # active CLI before starting the ephemeral server in an empty folder.
        probe=Drive.__new__(Drive)
        probe.need=require
        try:
            tools=codex_tools()
        except Exception:
            return dict(result,error='codex-resolution')
        try:
            probe.start_server(Path(folder),dict(tools=tools))
        except Exception:
            return dict(result,error='codex-app-server')
        checks=[
            ('drive','codex_apps',{'google_drive.'+name for name in ('fetch','upload_file','get_file_metadata','list_folder_page')}),
            ('hub','artifact-hub',{'publish_inline','update','download','get'}),
        ]
        for key,server,required in checks:
            try:
                result[key]=required.issubset(probe.available(server))
                if not result[key]:result[key+'_error']='missing-tools'
            except Exception:
                result[key+'_error']='connector-unavailable'
    return result
if __name__=='__main__':print(json.dumps(check()))
