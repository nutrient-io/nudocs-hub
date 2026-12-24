"""Keep local pilot progress. This journal never authorizes an operation."""
import argparse, datetime, fcntl, hashlib, json, os, re, secrets, sys, tempfile
from pathlib import Path
from drive import Drive
from enroll import codex_tools, folder_id
from fixture import validated, source
from runner import Failure, digest, need, now, read, record, secure

# No credentials, email, report content, file paths or provider identifiers.
STEPS={
    'access':'01  Confirm doctor passed, GitHub owner, cost approval, scope and key custodian.',
    'custody':'05  Retrieve the key independently and check its public recipient.',
    'scheduled':'06  Confirm the actual scheduled run, receipt and task removal.',
    'local':'07  Verify the fresh download against the independent receipt and run the local restore.',
    'recovered':'08–09  Recover on a separate hostname and verify both versions, comment and access.',
    'cleanup':'10–13  Revoke test access, verify final backups, retire each callback first and check inventory.',
}
def fingerprint(s):
    return hashlib.sha256(s.encode()).hexdigest()

def probe(folder,owner):
    need(re.fullmatch(r'[^@\s]+@[^@\s]+\.[^@\s]+',owner),'Enter the common Drive and independent receipt account email.')
    # Use the installed adapter's sole-owner and My Drive checks. The scratch
    # directory holds only temporary pins and the folder ID, never a key.
    with tempfile.TemporaryDirectory() as td:
        root=Path(td)
        record(root/'pins.json',dict(owner=fingerprint(owner),tools=codex_tools()))
        (root/'drive-folder').write_text(folder+'\n')
        try:
            drive=Drive(root,'preflight',need)
        except Failure as e:
            if str(e)=='wrong owner':raise Failure('Wrong Drive owner. Check the signed-in account and work email.') from None
            if str(e) in ('unexpected folder','destination must be private to one owner'):
                raise Failure('Select an unshared My Drive folder named NuDocs Hub recovery with one owner.') from None
            if str(e)=='missing Drive tool' or 'unavailable in Codex' in str(e):
                raise Failure('Drive tools missing. Connect Google Drive in Codex and check in a new session.') from None
            raise Failure('Drive metadata unavailable. Check the folder and authorization with the owner.') from None
        except Exception:
            raise Failure('Codex or Drive unavailable. Check Codex login and Drive authorization in a fresh session.') from None
        required={'google_drive.'+name for name in ('fetch','upload_file','get_file_metadata','list_folder_page')}
        need(required.issubset(drive.tools),'Drive tools incomplete. Check plugin version and connection in a fresh session.')
        try:
            page=drive.call('list_folder_page',url=drive.meta(folder)['url'],page_size=1)
            empty=page['files']==[] and not page.get('next_page_token')
        except Exception:
            raise Failure('Drive listing failed despite available tools. Check authorization and folder access.') from None
        need(empty,'Choose a new empty private folder before provisioning. Never clear an existing folder.')
        print('Drive passed. Owner-only folder metadata and empty listing verified.')
        try:tools=drive.available('artifact-hub')
        except Exception:raise Failure('Independent artifact-hub unavailable. Check its connection in the Codex CLI.') from None
        need({'search','publish_inline','update','get','download'}.issubset(tools),
             'Independent artifact-hub tools incomplete. Check the approved service in the Codex CLI.')
        # Look up a random label so no existing receipt or customer document
        # needs to be opened. No writes or permission changes.
        try:
            response=drive.rpc('mcpServer/tool/call',dict(threadId=drive.tid,server='artifact-hub',
                tool='search',arguments=dict(query='nhub-readiness-'+secrets.token_hex(16),limit=1)))
            if response.get('isError'):raise ValueError()
            result=response.get('structuredContent')
            if result is None:result=json.loads(response['content'][0]['text'])
            if not isinstance(result.get('items'),list):raise ValueError()
        except Exception:
            raise Failure('Independent Hub read failed. Check Codex CLI sign-in and the approved receipt service.') from None
        print('Independent Hub responded to a read-only search. Confirm the service and work account manually.')
        print('Upload, receipt ownership and write access still require the real scheduled transfer.')

def elapsed(stamp):
    parsed=datetime.datetime.fromisoformat(stamp)
    need(parsed.isoformat()==stamp,'Check the saved timestamp format.')
    return (now()-parsed).total_seconds()

def check_notes(state,provider):
    need(state['provider']==provider,'This checklist belongs to a different provider.')
    marks=state['marks']
    need(isinstance(marks,dict) and set(marks)==set(list(STEPS)[:len(marks)]),
         'Checklist steps are out of order. Inspect the original notes.')
    for stamp in marks.values():need(elapsed(stamp)>=0,'Check the system clock.')
    if state.get('checked'):need(elapsed(state['checked'])>=0,'Check the system clock.')

def binding(state,key,value):
    # A journal may document one run only. Do not silently adopt replaced evidence.
    need(state.get(key,value)==value,'Evidence changed. Inspect the original run with the coordinator.')
    state[key]=value

def facts(root,state):
    provider=state['provider']
    result=[]
    path=root/'fixture.json'
    if not os.path.lexists(path):
        need('fixture' not in state,'Fixture disappeared. Inspect the original run before proceeding.')
        return result
    proof=validated(path)
    app,domain=source(proof['origin'])
    actual={'fly.dev':'fly','vercel.app':'vercel'}.get(domain,'cloudflare')
    need(actual==provider,'Wrong provider for this fixture.')
    binding(state,'fixture',digest(path))
    result.append('fixture')
    public=root/'recipient'
    if os.path.lexists(public):
        secure(public)
        need(public.is_file() and public.stat().st_size<128 and re.fullmatch('age1[a-z0-9]{58}',public.read_text().strip()),
             'Expected the public recipient file.')
        binding(state,'recipient',digest(public))
        result.append('recipient')
    elif 'recipient' in state:raise Failure('The public recipient disappeared. Preserve the original key and inspect the trial.')
    backups=root/'backups'
    if os.path.lexists(backups):secure(backups)
    home=backups/app
    if not os.path.lexists(home):
        need('enrolled' not in state,'The original enrollment is missing. Inspect the runner before proceeding.')
        return result
    secure(home)
    pins=read(home/'pins.json')
    need(pins.get('app')==app and pins.get('provider','fly')==provider and 'recipient' in result and
         pins.get('recipient')==state['recipient'] and state.get('folder') and pins.get('folder')==state['folder'] and
         state.get('owner') and pins.get('owner')==state['owner'],'Enrollment differs from this checklist. Inspect the original setup.')
    binding(state,'enrolled',fingerprint(pins['app']))
    result.append('enrolled')
    if os.path.lexists(home/'pending.json'):
        raise Failure('Upload pending. Preserve the archive and check status before retrying the same job.')
    latest=read(home/'latest.json')
    if not latest:
        need('archive' not in state,'The original backup record is missing. Inspect the verified receipt.')
        return result
    receipt=home/'receipt-id'
    secure(receipt)
    need(latest['app']==app and latest['recoverable'] is True and latest['bytes']>0 and
         fingerprint(latest['folder']+'\n')==pins['folder'] and
         read(home/'status.json').get('result') in ('verified','healthy') and
         digest(receipt)==pins['register'] and 0<=elapsed(latest['verified'])<=elapsed(latest['created']) and
         datetime.datetime.fromisoformat(latest['created'])>=datetime.datetime.fromisoformat(state['checked']) and
         re.fullmatch('[0-9a-f]{64}',latest['sha256']),'Check runner status, independent receipt and readback.')
    binding(state,'archive',latest['sha256'])
    result.append('verified')
    archive=root/'scheduled.age'
    if os.path.lexists(archive):
        secure(archive)
        need(archive.is_file() and archive.stat().st_size==latest['bytes'] and digest(archive)==latest['sha256'],
             'Downloaded archive differs from local history. Stop and verify the independent receipt.')
        result.append('downloaded')
    if elapsed(latest['created'])>=30*3600:
        if 'local' not in state['marks']:raise Failure('Backup is over 30 hours old. Stop and check status and custody with the coordinator.')
        print('Historical evidence only. This backup is over 30 hours old. Recheck status and custody.')
    return result

def next_step(state,observed):
    marks=state['marks']
    if not state.get('checked'):return 'folder','01  Run with --folder for a private destination and receipt service check.'
    if 'fixture' not in observed and elapsed(state['checked'])>=12*3600:
        return 'folder','01  Stale checks. If no provisioning started, repeat doctor and --folder. Otherwise inspect the existing deployment first.'
    if 'access' not in marks:return 'access',STEPS['access']
    if 'fixture' not in observed:
        return 'fixture','02–04  Inspect any existing deployment first. Confirm browser and separate CLI access, then verify the fixture. Never repeat a partial seed.'
    if 'recipient' not in observed:return 'recipient','05  Locate the public recipient. Generate keys only for a new trial.'
    if 'custody' not in marks:return 'custody',STEPS['custody']
    if 'enrolled' not in observed:return 'enrolled','05  Check the original enrollment before running enroll.py.'
    if 'verified' not in observed:return 'verified','06  Inspect Scheduled and runner status first. Use one local task with the printed preflight and backup instructions.'
    if 'scheduled' not in marks:return 'scheduled',STEPS['scheduled']
    if 'downloaded' not in observed:return 'downloaded','07  Fetch a fresh scheduled.age and compare with the independent receipt.'
    for key in ('local','recovered','cleanup'):
        if key not in marks:return key,STEPS[key]
    return 'done','Retain the required audit evidence, finish local disposal and submit redacted results.'

def main():
    os.umask(0o077)
    parser=argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--run',type=Path,required=True,help='absolute private trial directory')
    parser.add_argument('--provider',choices=('fly','vercel','cloudflare'),required=True)
    group=parser.add_mutually_exclusive_group()
    group.add_argument('--folder',help='check a new private Drive destination before provisioning')
    group.add_argument('--mark',choices=tuple(STEPS),help='record your own completed check, in order')
    args=parser.parse_args()
    root=args.run
    need(root.is_absolute() and root.is_dir(),'Use the existing absolute private run directory.')
    secure(root)
    path=root/'checklist.json'
    with os.fdopen(os.open(root/'checklist.lock',os.O_CREAT|os.O_RDWR|os.O_NOFOLLOW,0o600),'r+') as lock:
        secure(root/'checklist.lock')
        try:fcntl.flock(lock,fcntl.LOCK_EX|fcntl.LOCK_NB)
        except BlockingIOError:raise Failure('Another checklist check is in progress.') from None
        state=read(path) if os.path.lexists(path) else dict(provider=args.provider,marks={})
        check_notes(state,args.provider)
        if args.folder:
            need('custody' not in state['marks'] and not os.path.lexists(root/'backups'),
                 'After key retrieval, retain the original evidence. Use runner status and check after enrollment.')
            # A failed or interrupted recheck must not leave an old green result.
            if 'checked' in state:state['previous']=state.pop('checked')
            state['marks'].pop('access',None)
            record(path,state)
            folder=folder_id(args.folder)
            print('Drive and independent Hub work email (never a password): ',end='',flush=True)
            owner=sys.stdin.readline().strip().lower()
            probe(folder,owner)
            state.update(checked=now().isoformat(),owner=fingerprint(owner),folder=fingerprint(folder+'\n'))
            record(path,state)
        observed=facts(root,state)
        record(path,state)
        key,action=next_step(state,observed)
        if args.mark:
            need(args.mark==key,'First complete the displayed step. '+action)
            state['marks'][key]=now().isoformat()
            record(path,state)
            key,action=next_step(state,observed)
        print('Local progress for',args.provider,'• operator marks are reminders only')
        print('Connector reads',state.get('checked','pending'))
        if not state.get('checked') and state.get('previous'):
            print('Last successful connector check',datetime.datetime.fromisoformat(state['previous']).isoformat(),
                  '• latest recheck incomplete')
        for label in STEPS:
            print(label,state['marks'].get(label,'pending'))
        print('Local evidence',', '.join(observed) or 'none')
        print('Next',action)
        if key in STEPS:print('Only after verifying this step, repeat with --mark '+key+'.')
        print('Recheck live access after account or tool changes. Follow the guide before any provider action.')

if __name__=='__main__':
    try:main()
    except Failure as e:sys.exit(str(e))
    except Exception as e:sys.exit('Checklist unavailable ('+type(e).__name__+'). Check private files and connector access.')
