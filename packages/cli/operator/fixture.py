"""Create or verify the two-version FDE fixture. Only seed writes to the Hub."""
from pathlib import Path
import argparse,hashlib,json,os,re,subprocess as sp,sys
from runner import Failure,need,record,read,secure

ROOT=Path(__file__).resolve().parents[1]
COMMENT="Please include the trial count."
HASHES=['7fd2acf951dcf9a7ded45404c5ae49aa3ac61134bfa4f067a0ca91eae2e7dc5e','779dc33db032b640df1b660bf20ff6d6c2c265e34d57453229e4b70e182d23d8']
def proper_id(s):
    return isinstance(s,str) and re.fullmatch('[0-7][0-9A-HJKMNP-TV-Z]{25}',s)
def source(origin):
    hit=re.fullmatch(r'https://(nhub-[a-f0-9]{24})\.(fly\.dev|vercel\.app|[a-z0-9](?:[a-z0-9-]{0,9}[a-z0-9])?\.workers\.dev)',origin)
    need(hit,'Use the exact generated HTTPS origin, without a path.')
    return hit.groups()
def validated(path):
    d=read(path)
    need(d.get('complete') is True and proper_id(d.get('item')) and proper_id(d.get('thread')) and
         len(d.get('versions',[]))==2 and all(proper_id(x) for x in d['versions']) and len(set(d['versions']))==2 and
         d.get('hashes')==HASHES,'Fixture incomplete. Stop before scheduling and inspect the private report.')
    source(d['origin'])
    return d
def run(action,home,origin,path):
    app,domain=source(origin)
    need(home.is_absolute() and path.is_absolute(),'Use absolute working paths.')
    secure(home)
    secure(path.parent)
    if action=='seed':
        need(not os.path.lexists(path),'This fixture already has a record. Do not publish another copy.')
    else:
        saved=validated(path)
        src,original_domain=source(saved['origin'])
        need(domain==original_domain and ((action=='check' and app==src) or (action=='verify' and app!=src)),'Expected the original provider and the correct source or replacement hostname.')
    env={k:v for k,v in os.environ.items() if k in ('PATH','TMPDIR','LANG','USER')}
    env.update(HOME=str(home),HUB_URL=origin,HUB_AUTO_UPDATE='0')
    def cli(*args):
        r=sp.run([ROOT/'bin/nhub',*args],env=env,capture_output=True,stdin=sp.DEVNULL,timeout=90)
        need(r.returncode==0,'Fixture '+args[0]+' failed. Confirm whoami and inspect any partial private item before continuing.')
        return r.stdout
    def inspect(item):
        raw=json.loads(cli('get',item,'--json'))
        i=raw.get('item',raw)
        need(i['id']==item and i['data_class']=='confidential' and i['link']['mode']=='restricted','Unexpected item or access level.')
        return i
    need(origin.encode() in cli('whoami'),'Check the exact client hostname before continuing.')
    files=[ROOT/'fixtures'/('v'+str(i)+'.html') for i in (1,2)]
    need(all(f.is_file() and not f.is_symlink() and hashlib.sha256(f.read_bytes()).hexdigest()==h for f,h in zip(files,HASHES)),'Fixture input differs from the original kit.')
    if action=='seed':
        with path.open('x') as f:json.dump(dict(origin=origin,complete=False),f)
        published=json.loads(cli('publish',files[0],'--title','Private recovery check','--data-class','confidential','--json'))
        item=published['item']['id']
        need(proper_id(item),'Invalid published item ID.')
        record(path,dict(origin=origin,item=item,complete=False))
        i=inspect(item)
        first=i['current_version_id']
        need(proper_id(first) and i['current_version_number']==1,'Expected a new item with one version.')
        cli('comment',item,'--version',first,'--body',COMMENT)
        cli('update',item,files[1],'--base-version',first)
    else:
        item=saved['item']
        first=saved['versions'][0]
    i=inspect(item)
    last=i['current_version_id']
    need(i['current_version_number']==2 and proper_id(last) and first!=last,'Missing second version. Stop before scheduling.')
    threads=json.loads(cli('comments',item,'--json'))['threads']
    need(len(threads)==1 and proper_id(threads[0]['id']) and threads[0]['version_number']==1 and
         [c['body'] for c in threads[0]['comments'] if not c.get('deleted')]==[COMMENT],'Missing or changed comment on the first version.')
    for ver,fp in zip([first,last],files):
        need(cli('download',item,'--version',ver,'-o','-')==fp.read_bytes(),'Downloaded version differs from the original.')
    proof=dict(origin=origin if action=='seed' else saved['origin'],item=item,versions=[first,last],thread=threads[0]['id'],hashes=HASHES,complete=True)
    if action=='seed':record(path,proof)
    else:need(saved==proof,'Version or thread IDs changed.')
    print('Verified two versions byte for byte, comment on v1 and confidential restricted access.')
    print(origin+'/i/'+item)
if __name__=='__main__':
    os.umask(0o077)
    parser=argparse.ArgumentParser(description=__doc__)
    parser.add_argument('action',choices=('seed','check','verify'))
    parser.add_argument('--home',type=Path,required=True)
    parser.add_argument('--origin',required=True)
    parser.add_argument('--record',type=Path,required=True)
    args=parser.parse_args()
    try:run(args.action,args.home,args.origin,args.record)
    except Failure as e:sys.exit(str(e))
    except Exception:sys.exit('Fixture check incomplete. Inspect the private run and item before proceeding.')
