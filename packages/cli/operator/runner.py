"""Encrypted, operator-owned Mac backup. Invoke with the trusted installation directory."""
import datetime,fcntl,hashlib,json,os,re,secrets,subprocess,sys,tempfile,shlex
from pathlib import Path
from drive import Drive
from receipt import capture
class Failure(Exception):pass
def need(ok,msg):
    if not ok:raise Failure(msg)
def secure(p):
    s=p.lstat()
    need(s.st_uid==os.getuid() and s.st_mode&0o077==0 and not p.is_symlink(),"unsafe owner or permissions")
def now():return datetime.datetime.now(datetime.timezone.utc)
def digest(path):
    h=hashlib.sha256()
    with path.open('rb') as f:
        for b in iter(lambda:f.read(1024*1024),b''):h.update(b)
    return h.hexdigest()
def record(path,obj):
    with tempfile.NamedTemporaryFile(dir=path.parent,mode="w",delete=False) as f:
        json.dump(obj,f,indent=2);f.flush();os.fsync(f.fileno())
    os.replace(f.name,path)
def read(path):
    if not path.exists():return {}
    secure(path)
    return json.loads(path.read_text())
def provider_command(root,pins,action):
    app=pins['app']
    org=pins['organization']
    if pins.get('provider','fly')=='fly':
        return [root/'nhub','fly',action,'--app',app,'--org',org]+(['--check','--require-owner','--require-headroom'] if action=='status' else [])
    need(pins.get('provider') in ('vercel','cloudflare'),'unknown backup provider')
    state=root/'state'
    secure(state)
    doc=state/(app+'.json')
    helper=root/'vercel-runtime/helper.cjs'
    for path in (helper,doc):secure(path)
    need(digest(doc)==pins['deployment'] and digest(helper)==pins['helper'],'deployment receipt or Vercel helper changed')
    account=['--account',pins['account']] if pins['provider']=='cloudflare' else []
    return [root/'nhub',pins['provider'],action,'--app',app,'--scope',org,'--state-dir',state]+account+(['--check','--require-owner'] if action=='status' else [])

def provider_env(pins,root=None):
    env=dict(os.environ)
    if pins.get('provider')=='cloudflare':
        w=Path(pins['wrangler_cli'])
        need(w.is_absolute() and w.is_file() and os.access(w,os.X_OK),'Restore the signed-in Wrangler CLI.')
        env['NHUB_WRANGLER_CLI']=str(w)
    if pins.get('provider') in ('vercel','cloudflare'):
        for var in ('XDG_CONFIG_HOME','ASDF_NODEJS_VERSION','ASDF_DATA_DIR'):
            if pins.get(var):env[var]=pins[var]
        if pins.get('node_dir'):
            node=Path(pins['node_dir'])/'node'
            need(node.is_absolute() and node.is_file() and os.access(node,os.X_OK),'Pinned Node is missing. Restore that Node version or re-enroll.')
            env['PATH']=str(node.parent)+os.pathsep+env.get('PATH','')
        command=Path(pins['vercel_cli'])
        need(command.is_absolute() and command.is_file() and os.access(command,os.X_OK),'Vercel CLI is missing. Restore the signed-in installation.')
        env['NHUB_VERCEL_CLI']=str(command)
    if 'tools' in pins:
        directory=root/'tools'
        secure(directory)
        need(directory.is_dir() and directory.is_absolute() and os.pathsep not in str(directory),'Invalid private tool directory.')
        names=('docker','flyctl','fly') if pins.get('provider','fly')=='fly' else ('docker',)
        for name in names:
            target=Path(pins['tools'].get('flyctl' if name=='fly' else name,''))
            link=directory/name
            need(target.is_absolute() and target.is_file() and os.access(target,os.X_OK)
                 and link.is_symlink() and link.resolve()==target,
                 'Restore the enrolled '+name+' executable or re-enroll.')
        env['PATH']=str(directory)+os.pathsep+env.get('PATH',os.defpath)
    elif root is not None:
        need(not os.path.lexists(root/'tools'),'Missing enrolled CLI paths. Restore the installation.')
    return env

def run_provider(cmd,*,timeout,capture_output,**kwargs):
    if cmd[1]=='fly':return subprocess.run(cmd,capture_output=capture_output,timeout=timeout,**kwargs)
    # Let the CLI remove temporary provider exports before forced termination.
    with subprocess.Popen(cmd,stdout=subprocess.PIPE,stderr=subprocess.PIPE,**kwargs) as proc:
        try:
            out,err=proc.communicate(timeout=timeout)
        except subprocess.TimeoutExpired:
            proc.terminate()
            try:proc.communicate(timeout=15)
            except subprocess.TimeoutExpired:
                proc.kill()
                proc.communicate(timeout=5)
            raise
        return subprocess.CompletedProcess(cmd,proc.returncode,out,err)

def preflight(root,pins):
    # No export, telemetry, receipt, lock, container, provider request or key access.
    # Match the Go restore operation's local context and endpoint selection.
    env=provider_env(pins,root)
    env['HUB_AUTO_UPDATE']='0'
    provider_command(root,pins,'status')  # validate installed provider assets only
    need('tools' in pins and 'docker' in pins['tools'],'Re-enroll with the pinned Docker executable.')
    def run(command,reason):
        try:
            r=subprocess.run(command,env=env,cwd=root,capture_output=True,
                             stdin=subprocess.DEVNULL,timeout=20)
        except (OSError,subprocess.TimeoutExpired):raise Failure(reason) from None
        need(r.returncode==0 and r.stdout.strip(),reason)
        return r.stdout.decode('utf-8','replace').strip()
    run([root/'nhub','--version'],'The task cannot launch the enrolled CLI. Check package approval and access.')
    # Use the same verified alias as the CLI. Some launchers, including
    # OrbStack's docker-tools, dispatch based on the invoked filename.
    docker=root/'tools'/'docker'
    reason=('Docker is unavailable to this task. Check the local daemon and task access with the operator. '
            'A Terminal check alone is insufficient. Keep the sandbox and permissions unchanged.')
    host=env.get('DOCKER_HOST')
    if not host or env.get('DOCKER_CONTEXT'):
        host=run([docker,'context','inspect','--format','{{.Endpoints.docker.Host}}'],reason)
    need(host.startswith('unix:///') and not any(c in host for c in '\n\r\0'),
         'Use a local Docker context with a Unix socket.')
    run([docker,'--host',host,'info','--format','{{.ServerVersion}}'],reason)
    print('The enrolled CLI and local Docker daemon responded in this process. No backup was created.')

def instructions(root,folder,probe=False):
    need(re.fullmatch(r'[A-Za-z0-9_-]{10,150}',folder) and not any(c in str(root) for c in '\n\r\0'),'invalid installation')
    command='/usr/bin/python3 -B '+shlex.quote(str(root/'runner.py'))
    if probe:
        print(f"""Check access in this local scheduled task only. Run {command} preflight.
Report the exit status and short result only. Do not run other commands, modify permissions, access keys, upload files or create a schedule.""")
        return
    print(f"""Back up only the private test Hub {root.name}. First run {command} preflight in this local task.
On any error stop and report the failure. Do not change permissions or switch execution contexts.
Only after a successful preflight, run {command} prepare.
If prepare reports a current verified backup, run {command} status and stop.
Otherwise require one JSON record for folder {folder}. Accept only its encrypted .age file directly under {root}, with a filename beginning {root.name}-.
Confirm that the destination is private to its sole owner. If existing_id is null, use the native Google Drive upload_file tool exactly once with that absolute file path, unchanged filename, application/octet-stream and parent_folder_id {folder}. If existing_id is present, reuse it without uploading. If the field is missing or the result is ambiguous, stop.
Run {command} finish with that exact Drive file ID as its final argument, then {command} status. Report any failure, and keep pending files for retry. Never read or send recovery keys, upload other files, grant access, delete remote data, alter settings or create a schedule.""")

def transfer(drive,root,pins,pending,action):
    name=pending['name']
    file=root/name
    secure(file)
    need(file.is_file() and file.stat().st_size==pending['bytes'] and digest(file)==pending['sha256']
         and pending['folder']==drive.folder and pending['app']==drive.app,"queued archive changed")
    with file.open('rb') as src:need(src.readline(64)==b"age-encryption.org/v1\n","not an age archive")
    existing=drive.existing(pending)
    if action=='prepare':
        print(json.dumps(dict(file=str(file),folder=drive.folder,sha256=pending['sha256'],existing_id=existing)))
        return
    # The native Drive connector resolves local files. Direct app-server
    # calls do not attach them. Never discard a pending export on failure.
    need(existing,"Upload the queued .age file to the verified folder first. Run instructions for the Codex workflow.")
    if len(sys.argv)==3:need(existing==sys.argv[2],"expected the exact uploaded file ID")
    need(existing and re.fullmatch(r'[A-Za-z0-9_-]{10,150}',existing),"invalid remote ID")
    pending['id']=existing
    drive.existing(pending)
    with tempfile.TemporaryDirectory(dir=root) as td:
        drive.fetch(pending,Path(td)/"check.age")
    if 'verified' not in pending:
        pending["verified"]=now().isoformat()
        record(root/"pending.json",pending)
    first=pins.get('register')=='first-upload'
    register=root/'receipt-id'
    url=capture(drive,root,pending,create=first and not register.exists())
    if first:
        secure(register)
        pins['register']=digest(register)
        record(root/'pins.json',pins)
    record(root/'receipts'/(name+'.json'),pending)
    record(root/'latest.json',pending)
    (root/'pending.json').unlink()
    file.unlink()
    record(root/'status.json',dict(at=now().isoformat(),result='verified'))
    print("Private upload and full download verified",pending['bytes'],"bytes")
    print("Independent receipt",url)
    need(pending.get("recoverable",False),"export saved but owner or recovery readiness failed. Check status before retrying.")
    need(0<=(now()-datetime.datetime.fromisoformat(pending['created'])).total_seconds()<30*3600,"completed old pending upload, prepare another backup")

def main():
    os.umask(0o077)
    root=Path(__file__).resolve().parent
    app=root.name
    need(re.fullmatch("nhub-[0-9a-f]{24}",app),"unexpected installation")
    secure(root)
    need((root/'pins.json').is_file(),"Not enrolled. Use operator/enroll.py from the extracted package.")
    for name in ("recipient","nhub","drive.py","runner.py","drive-folder","pins.json","receipt.py"):secure(root/name)
    if (root/'receipt-id').exists():secure(root/'receipt-id')
    action=sys.argv[1] if len(sys.argv)>1 else ''
    need(action in ("instructions","probe-instructions","preflight","prepare","finish","fetch","status","check","fresh"),"use instructions, probe-instructions, preflight, status, check, fetch FILE, prepare, fresh or finish [ID]")
    need(len(sys.argv) in ((2,3) if action=='finish' else (3,) if action=='fetch' else (2,)),'unexpected or missing arguments')
    pins=read(root/'pins.json')
    folder=(root/'drive-folder').read_text().strip()
    def check_config():
        need(pins['app']==app and pins['cli']==digest(root/'nhub') and pins['recipient']==digest(root/'recipient') and pins['folder']==digest(root/'drive-folder'),"unexpected CLI or backup configuration")
        if pins['register']!='first-upload':
            need(pins['register']==digest(root/'receipt-id'),"receipt register changed")
    if action in ('check','fetch','status','instructions','probe-instructions','preflight'):check_config()
    if action=='preflight':return preflight(root,pins)
    if action in ('instructions','probe-instructions'):return instructions(root,folder,action=='probe-instructions')
    rec=root/'receipts';rec.mkdir(exist_ok=True);secure(rec)
    if action=="status":
        latest=read(root/"latest.json")
        age=(now()-datetime.datetime.fromisoformat(latest['created'])).total_seconds() if latest else None
        last=read(root/"status.json")
        print(json.dumps(dict(age_seconds=int(age) if age is not None else None,last=last,
                             export_started=latest.get("created"),download_verified=latest.get("verified"),
                             encrypted_bytes=latest.get("bytes"))))
        need(age is not None and 0<=age<30*3600 and latest.get("recoverable") is True and
             last.get("result") in ("verified","healthy"),"missing, ineligible, failed or stale backup");return
    with (root/"job.lock").open("a") as lock:
        try:fcntl.flock(lock,fcntl.LOCK_EX|fcntl.LOCK_NB)
        except BlockingIOError:raise Failure("Another backup operation is running. Wait for it to finish before retrying.") from None
        latest=read(root/'latest.json')
        age=(now()-datetime.datetime.fromisoformat(latest['created'])).total_seconds() if latest else None
        if action in ('check','fetch'):
            need(latest,"missing receipt")
            if action=="fetch":
                dest=Path(sys.argv[2])
                need(dest.is_absolute() and not dest.exists(),'expected fresh absolute output path')
                Drive(root,app,need).fetch(latest,dest)
            else:Drive(root,app,need).check(latest)
            print('Verified private remote archive against independent receipt.');return
        phase="preflight"
        try:
            check_config()
            if pins['register']=='first-upload':
                need(not latest and not (root/'receipt-id').is_symlink(),"invalid first receipt state")
            if action=="prepare" and age is not None and 0<=age<20*3600 and latest.get("recoverable") is True and not (root/'pending.json').exists():
                phase="freshness"
                try:Drive(root,app,need).check(latest)
                except Exception:pass  # Queue locally before retrying remote verification.
                else:
                    record(root/'status.json',dict(at=now().isoformat(),result='healthy',due=False));print('Current cloud backup verified.');return
            if action=="fresh":action="prepare"
            pending={}
            if (root/'pending.json').exists():
                try:
                    pending=read(root/'pending.json')
                    f=pending['name']
                    need(re.fullmatch(app+r'-[0-9]{8}T[0-9]{6}Z-[a-f0-9]{20}[.]age',f),"invalid pending name")
                    secure(root/f)
                    need((root/f).is_file() and digest(root/f)==pending['sha256'] and 0<=(now()-datetime.datetime.fromisoformat(pending['created'])).total_seconds()<24*3600,"expired or changed")
                except (Failure,KeyError,ValueError,OSError):
                    if action!="prepare":raise
                    os.rename(root/'pending.json',root/("quarantine-"+secrets.token_hex(12)+".json"))
                    pending={}
            if pending:
                phase="pending remote preflight"
                drive=Drive(root,app,need)
                name=pending["name"]
                need(re.fullmatch(app+r'-[0-9]{8}T[0-9]{6}Z-[a-f0-9]{20}[.]age',name),'bad filename')
                return transfer(drive,root,pins,pending,action)
            need(action=="prepare","no pending backup")
            with tempfile.TemporaryDirectory(dir=root) as td:
                td=Path(td)
                recipient=(root/'recipient').read_text().strip()
                need(re.fullmatch("age1[a-z0-9]{58}",recipient),"invalid encryption recipient")
                phase="export"
                try:
                    ready=run_provider(provider_command(root,pins,'status'),cwd=root,env=provider_env(pins,root),stdin=subprocess.DEVNULL,capture_output=True,timeout=220).returncode==0
                except subprocess.TimeoutExpired:
                    ready=False
                archive=td/"new.age"
                created=now()
                cmd=provider_command(root,pins,'backup')+['--recipient',recipient,'--out',archive]
                result=run_provider(cmd,cwd=root,env=provider_env(pins,root),stdin=subprocess.DEVNULL,capture_output=True,timeout=910)
                need(result.returncode==0,"encrypted export failed")
                ready=ready and b'owner eligibility unconfirmed' not in result.stderr
                with archive.open('rb') as f:need(f.readline(64)==b"age-encryption.org/v1\n","not an age archive")
                name=app+'-'+created.strftime("%Y%m%dT%H%M%SZ")+'-'+secrets.token_hex(10)+'.age'
                phase="queue"
                sha=digest(archive)
                record(root/'pending.json',dict(app=app,folder=folder,name=name,sha256=sha,bytes=archive.stat().st_size,created=created.isoformat(),recoverable=ready))
                os.link(archive,root/name)
                record(root/'status.json',dict(at=now().isoformat(),result='awaiting upload' if ready else 'failed',phase='upload' if ready else 'readiness'))
                phase="queued remote preflight"
                drive=Drive(root,app,need)
                need(drive.folder==folder,"folder changed")
                return transfer(drive,root,pins,read(root/'pending.json'),action)
        except Exception as e:
            record(root/'status.json',dict(at=now().isoformat(),result='failed',phase=phase))
            raise
if __name__=="__main__":
    if sys.argv[1:] in ([],['--help'],['-h']):
        print('First use operator/enroll.py. Installed runner.py commands: instructions | probe-instructions | preflight | status | check | fetch NEW_PATH | prepare | fresh | finish [FILE_ID]')
        sys.exit(0)
    try:main()
    except Failure as e: print(str(e),file=sys.stderr);sys.exit(1)
    except Exception as e:print("Operator failure",type(e).__name__,file=sys.stderr);sys.exit(1)
