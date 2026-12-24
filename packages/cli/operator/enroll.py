"""Initialize a private, app-specific Mac backup runner from the verified package."""
import argparse, hashlib, os, re, shutil, subprocess, sys, tempfile
from pathlib import Path
from runner import Failure, need, digest, record, secure, read, provider_command, provider_env, run_provider
from drive import Drive

def folder_id(text):
    match=re.fullmatch(r'(?:https://drive\.google\.com/drive/(?:u/[0-9]+/)?folders/)?([A-Za-z0-9_-]{10,150})(?:\?[^#\s]*)?',text.strip())
    need(match,'Supply the folder ID or a direct Google Drive folder URL.')
    return match[1]

def node_directory():
    node=shutil.which('node')
    need(node and os.path.isabs(node),'Install Node 22 or 24 before enrollment.')
    env={k:v for k,v in os.environ.items() if k in ('HOME','PATH','ASDF_NODEJS_VERSION','ASDF_DATA_DIR','TMPDIR')}
    result=subprocess.run([node,'-p','process.execPath'],env=env,capture_output=True,timeout=15,text=True)
    binary=Path(result.stdout.strip())
    need(result.returncode==0 and binary.is_absolute() and binary.name=='node' and binary.is_file() and os.access(binary,os.X_OK),'Could not resolve the active Node executable.')
    need(os.pathsep not in str(binary.parent),'Use a Node installation without a colon in its path.')
    return str(binary.parent)

def resolve_tool(*names):
    for name in names:
        found=shutil.which(name)
        if found:break
    need(found and os.path.isabs(found),'Put a trusted '+names[0]+' executable on PATH before enrollment.')
    path=Path(found)
    if path.parent.name=='shims':
        # Resolve in the enrolling shell's project, before changing cwd. A
        # version manager shim can select a different binary in the runner.
        with path.open('rb') as f:header=f.read(2048)
        parts={part.lstrip('.') for part in (*path.parts,*path.resolve().parts)}
        manager=next((m for m in ('mise','asdf') if m in parts or m.encode() in header),None)
        command=shutil.which(manager) if manager else None
        need(command and os.path.isabs(command),'Put the real '+name+' directory ahead of the version manager shims.')
        env={k:v for k,v in os.environ.items() if k in ('HOME','PATH','TMPDIR','XDG_CONFIG_HOME','ASDF_DATA_DIR','ASDF_NODEJS_VERSION','MISE_DATA_DIR','MISE_NODE_VERSION')}
        result=subprocess.run([command,'which',name],capture_output=True,text=True,timeout=15,env=env)
        path=Path(result.stdout.strip())
        need(result.returncode==0 and path.parent.name!='shims','Could not resolve the active '+name+' executable.')
    need(path.is_absolute() and path.is_file() and os.access(path,os.X_OK),'Missing active '+name+' executable.')
    return str(path.resolve())

def codex_tools(node_dir=None):
    tools=dict(codex=resolve_tool('codex'))
    with open(tools['codex'],'rb') as f:launcher=f.readline(256)
    if launcher.startswith(b'#!') and b'node' in launcher:
        tools['codex_node']=str(Path(node_dir or node_directory())/'node')
    return tools

def pin_tools(root,pins,provider):
    tools=codex_tools(pins.get('node_dir'))
    tools['docker']=resolve_tool('docker')
    if provider=='fly':tools['flyctl']=resolve_tool('flyctl','fly')
    # nhub invokes Docker by name and searches for flyctl before fly. Bind
    # both aliases even on a Mac that only had fly at enrollment.
    directory=root/'tools'
    directory.mkdir(mode=0o700)
    for name in ('docker','flyctl','fly'):
        target=tools.get('flyctl' if name=='fly' else name)
        if target:(directory/name).symlink_to(target)
    pins['tools']=tools

def stage(root,app,org,folder,recipient,owner,provider='fly',state=None,vc=None,wrangler=None):
    source=Path(__file__).resolve().parent
    need(re.fullmatch('age1[a-z0-9]{58}',recipient),'Expected the public age recipient file, never the private key.')
    need(re.fullmatch(r'[^@\s]+@[^@\s]+\.[^@\s]+',owner),'Enter the Drive and receipt account email.')
    for file in [source/'runner.py',source/'drive.py',source/'receipt.py',source.parent/'bin/nhub']:
        need(file.is_file() and not file.is_symlink(),'Extract and verify the complete package before enrollment.')
        dst=root/file.name
        shutil.copyfile(file,dst)
        dst.chmod(0o700 if file.name=='nhub' else 0o600)
        need(digest(file)==digest(dst),'Installer copy mismatch.')
    (root/'recipient').write_text(recipient+'\n')
    (root/'drive-folder').write_text(folder+'\n')
    pins=dict(app=app,organization=org,owner=hashlib.sha256(owner.encode()).hexdigest(),
              cli=digest(root/'nhub'),recipient=digest(root/'recipient'),
              folder=digest(root/'drive-folder'),register='first-upload')
    if provider in ('vercel','cloudflare'):
        state=state or Path.home()/'Library/Application Support/artifact-hub'/provider
        secure(state)
        doc=state/(app+'.json')
        deployment=read(doc)
        if provider=='cloudflare':
            w=wrangler or os.environ.get('NHUB_WRANGLER_CLI') or shutil.which('wrangler')
            need(w and os.path.isabs(w) and re.fullmatch('[0-9a-f]{32}',deployment.get('AccountID','')),'Check Wrangler and the Cloudflare receipt.')
            need(deployment.get('Carrier',{}).get('App')==app,'Database project mismatch.')
            pins.update(account=deployment['AccountID'],wrangler_cli=str(w))
        pins.update(node_dir=node_directory())
        for var in ('XDG_CONFIG_HOME','ASDF_NODEJS_VERSION','ASDF_DATA_DIR'):
            if os.environ.get(var):pins[var]=os.environ[var]
        need(deployment.get('Stage')=='ready' and deployment.get('App')==app and deployment.get('Carrier',deployment).get('Scope')==org,'Select a ready deployment and its exact scope.')
        command=vc or os.environ.get('NHUB_VERCEL_CLI') or shutil.which('vercel')
        need(command and os.path.isabs(command),'Install the Vercel CLI and sign in.')
        for sub,file in [('state',doc),('vercel-runtime',source.parent/'bin/vercel-runtime/helper.cjs')]:
            (root/sub).mkdir(mode=0o700)
            need(file.is_file() and not file.is_symlink(),'Missing Vercel helper or deployment receipt.')
            shutil.copyfile(file,root/sub/file.name)
            (root/sub/file.name).chmod(0o600)
        pins.update(provider=provider,vercel_cli=str(command),deployment=digest(doc),helper=digest(root/'vercel-runtime/helper.cjs'))
    pin_tools(root,pins,provider)
    record(root/'pins.json',pins)
    drive=Drive(root,app,need)
    require={'google_drive.'+name for name in ('fetch','upload_file','get_file_metadata','list_folder_page')}
    need(require.issubset(drive.tools),'Connect Google Drive in Codex with file upload and download access.')
    hub=drive.available('artifact-hub')
    need({'publish_inline','update','download','get'}.issubset(hub),'Connect the independent artifact-hub MCP with read and publish access.')
    url=drive.meta(folder)['url']
    page=drive.call('list_folder_page',url=url,page_size=1)
    need(page['files']==[] and not page.get('next_page_token'),'Use a dedicated empty private folder.')
    result=run_provider(provider_command(root,pins,'status'),cwd=root,env=provider_env(pins,root),
                          stdin=subprocess.DEVNULL,capture_output=True,timeout=220)
    need(result.returncode==0,'Hub readiness failed. Check the provider login, Docker and the signed-in GitHub owner.')

def main():
    os.umask(0o077)
    parser=argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--app',required=True)
    parser.add_argument('--org','--scope',dest='org',required=True)
    parser.add_argument('--provider',choices=('fly','vercel','cloudflare'),default='fly')
    parser.add_argument('--state-dir',type=Path,help='private Vercel or Workers receipt directory')
    parser.add_argument('--wrangler-cli',type=Path,help='absolute path to signed-in Wrangler (Workers only)')
    parser.add_argument('--vercel-cli',type=Path,help='absolute path to the signed-in Vercel CLI')
    parser.add_argument('--fixture-record',type=Path,help='require the completed pilot fixture for this exact source')
    parser.add_argument('--recipient-file',type=Path,required=True,help='public recipient from nhub fly backup-key')
    parser.add_argument('--folder',required=True,help='empty private NuDocs Hub recovery Drive folder ID or URL')
    parser.add_argument('--base',type=Path,default=Path.home()/'Library/Application Support/NuDocs Hub/Backups')
    args=parser.parse_args()
    if args.wrangler_cli and args.provider!='cloudflare':parser.error('--wrangler-cli requires --provider cloudflare')
    need(re.fullmatch(r'nhub-[0-9a-f]{24}',args.app) and re.fullmatch(r'[a-z0-9][a-z0-9-]{0,62}',args.org),'Expected the generated app name and the provider team or organization slug.')
    if args.fixture_record:
        from fixture import validated,source
        proof=validated(args.fixture_record)
        app,domain=source(proof['origin'])
        expected={'fly':'fly.dev','vercel':'vercel.app'}.get(args.provider)
        if args.provider=='cloudflare':
            receipt=(args.state_dir or Path.home()/'Library/Application Support/artifact-hub/cloudflare')/(args.app+'.json')
            expected=read(receipt).get('Subdomain','')+'.workers.dev'
        need(app==args.app and domain==expected,'The fixture belongs to a different Hub. Stop before scheduling.')
    folder=folder_id(args.folder)
    need(args.recipient_file.is_file() and args.recipient_file.stat().st_size<128,'Missing or invalid public recipient file.')
    recipient=args.recipient_file.read_text().strip()
    base=args.base.expanduser().absolute()
    base.mkdir(parents=True,exist_ok=True,mode=0o700)
    secure(base)
    target=base/args.app
    need(not os.path.lexists(target),'This installation path already exists. Reuse its runner or choose a new private --base.')
    print('Google Drive and independent Artifact Hub account email (not a password): ',end='',flush=True)
    owner=sys.stdin.readline().strip().lower()
    with tempfile.TemporaryDirectory(dir=base,prefix='.enroll-') as td:
        temp=Path(td)
        stage(temp,args.app,args.org,folder,recipient,owner,args.provider,args.state_dir,args.vercel_cli,args.wrangler_cli)
        # Reserve an empty directory exclusively. Never replace a previous setup.
        target.mkdir(mode=0o700)
        for file in temp.iterdir():os.rename(file,target/file.name)
    print('\nEnrolled',target)
    print('No schedule was created. Enrollment cannot confirm access inside Codex Desktop.')
    print('Run the installed runner.py instructions for a task that checks Docker before export.')
    print('Use probe-instructions for a separate read-only test. A Terminal result does not test scheduled permissions.')

if __name__=='__main__':
    try:main()
    except Failure as e:sys.exit(str(e))
    except subprocess.TimeoutExpired:sys.exit('Readiness timed out. Check your provider login and retry enrollment.')
    except Exception as e:sys.exit('Enrollment failed ('+type(e).__name__+'). Check the package, file permissions and signed-in Codex connectors.')
