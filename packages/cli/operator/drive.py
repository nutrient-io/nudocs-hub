"""Use the installed Google Drive connector. A local, ephemeral MCP connection only.
No model turns. Never log request URLs, local download paths, provider errors or tokens.
"""
import atexit,hashlib,itertools,json,os,signal,subprocess,urllib.parse,urllib.request,shutil
from pathlib import Path

class Drive:
    def __init__(self,root,app,need):
        self.root,self.app,self.need=root,app,need
        self.folder=(root/'drive-folder').read_text().strip()
        self.connect(root)
        self.parent()
    def connect(self,root):
        pins=json.loads((root/'pins.json').read_text())
        self.start_server(root,pins)
        self.tools=self.available('codex_apps')
    def start_server(self,root,pins):
        need=self.need
        env=dict(os.environ)
        if 'tools' in pins:
            program=Path(pins['tools'].get('codex',''))
            need(program.is_absolute() and program.is_file() and program.resolve()==program and os.access(program,os.X_OK),
                 'Restore the enrolled Codex CLI or re-enroll.')
            if 'codex_node' in pins['tools']:
                node=Path(pins['tools']['codex_node'])
                need(node.is_absolute() and node.name=='node' and os.pathsep not in str(node) and node.is_file() and os.access(node,os.X_OK),
                     'Restore the enrolled Node version or re-enroll.')
                env['PATH']=str(node.parent)+os.pathsep+env.get('PATH',os.defpath)
        else:  # Receipt access for installations predating executable pins.
            need(not os.path.lexists(root/'tools'),'Missing enrolled CLI paths. Restore the installation.')
            program=shutil.which('codex')
            need(program and os.path.isabs(program),'Install Codex CLI and put it on PATH.')
        self.proc=subprocess.Popen([program,'app-server'],stdin=subprocess.PIPE,stdout=subprocess.PIPE,stderr=subprocess.DEVNULL,text=True,cwd=root,env=env)
        atexit.register(self.close)
        self.ids=itertools.count(1)
        self.rpc("initialize",dict(clientInfo=dict(name="nhub_vault",version="1"),capabilities={"experimentalApi":True}))
        self.rpc("initialized",{},True)
        self.tid=self.rpc('thread/start',dict(cwd=str(root),ephemeral=True))['thread']['id']
    def available(self,server):
        servers=self.rpc('mcpServerStatus/list',dict(threadId=self.tid,serverName=server))['data']
        self.need(len(servers)==1 and servers[0].get('tools'),server+' unavailable in Codex. Check sign-in and connector settings.')
        return servers[0]['tools']
    def close(self):
        self.proc.stdin.close()
        try:self.proc.wait(4)
        except subprocess.TimeoutExpired:self.proc.terminate();self.proc.wait(5)
    def rpc(self,method,params,notify=False):
        def expired(*args):raise TimeoutError("Drive connector timed out")
        before=signal.signal(signal.SIGALRM,expired)
        signal.alarm(60)
        try:return self._request(method,params,notify)
        finally:
            signal.alarm(0)
            signal.signal(signal.SIGALRM,before)
    def _request(self,method,params,notify=False):
        i=next(self.ids)
        self.proc.stdin.write(json.dumps(dict(method=method,params=params,**({} if notify else {'id':i})))+'\n');self.proc.stdin.flush()
        if notify:return
        for line in self.proc.stdout:
            v=json.loads(line)
            if 'method' in v and 'id' in v:raise RuntimeError('interactive approval required')
            if v.get('id')==i and 'method' not in v:return v['result']
        raise RuntimeError("connection closed")
    def call(self,name,**args):
        tool='google_drive.'+name
        self.need(tool in self.tools,"missing Drive tool")
        v=self.rpc('mcpServer/tool/call',dict(threadId=self.tid,server='codex_apps',tool=tool,arguments=args))
        self.need(not v.get('isError'),"Drive "+name+" failed")
        return v['structuredContent']
    def meta(self,id):
        d=self.call("get_file_metadata",fileId=id,fields="id,name,size,sha256Checksum,webViewLink,parents,shared,mimeType,driveId,ownedByMe,permissions(type,role,emailAddress),capabilities(canShare)")
        self.need(d['id']==id and d['shared'] is False and d['drive_id'] is None and
           [(p['type'],p['role']) for p in d['permissions']]==[('user','owner')],"destination must be private to one owner")
        email=d['permissions'][0]['emailAddress'].strip().lower()
        pin=json.loads((self.root/'pins.json').read_text())['owner']
        self.need(email and hashlib.sha256(email.encode()).hexdigest()==pin and d["current_user_can_share"] is True,"wrong owner")
        return d
    def parent(self):
        f=self.meta(self.folder)
        self.need(f["file_or_folder"]=="folder" and f["title"]=="NuDocs Hub recovery","unexpected folder")
    def existing(self,r):
        # Drive search can miss a just-uploaded object. Enumerate all direct
        # children, including empty intermediate pages, before a retry.
        url=self.meta(self.folder)['url']
        tokens=set()
        args=dict(url=url,page_size=100)
        matches=[]
        for _ in range(100):
            page=self.call('list_folder_page',**args)
            matches.extend(f['id'] for f in page['files'] if f['title']==r['name'])
            self.need(len(matches)<=1,'duplicate backup, inspect remote folder')
            token=page.get('next_page_token')
            if not token:break
            self.need(token not in tokens,'repeated folder page')
            tokens.add(token)
            args['page_token']=token
        else:raise RuntimeError('folder scan exceeded limit')
        if 'id' in r:self.need(matches==[r['id']],'remote file missing or changed')
        if matches:
            self.check(dict(r,id=matches[0]))
            return matches[0]
        return None
    def check(self,r):
        self.parent()
        self.need(r["folder"]==self.folder and r["app"]==self.app,"wrong installation or folder")
        d=self.meta(r['id'])
        self.need(d["parent_ids"]==[self.folder] and d["title"]==r["name"] and int(d["size"])==r['bytes'] and d.get("sha256_checksum")==r["sha256"],"remote checksum or metadata mismatch")
        return d
    def fetch(self,r,out):
        d=self.check(r)
        v=self.call("fetch",url=d["url"],download_raw_file=True,include_base64=False)
        self.need(v.get("id")==r["id"] and v.get("file_size_bytes")==r["bytes"],"wrong object")
        ref=v.get("file_uri") or {}
        u=urllib.parse.urlsplit(ref.get('download_url',""))
        self.need(u.scheme=='https' and u.hostname and u.hostname.endswith('.oaiusercontent.com') and u.port in (None,443) and not u.username and not u.password,"untrusted download authority")
        class NoRedirect(urllib.request.HTTPRedirectHandler):
            def redirect_request(self,*args):return None
        op=urllib.request.build_opener(NoRedirect)
        h=hashlib.sha256()
        with out.open("xb") as dst:
            try:
                with op.open(u.geturl(),timeout=60) as f:
                    for b in iter(lambda:f.read(1024*1024),b''):
                        self.need(dst.tell()+len(b)<=r['bytes'],"excess download length")
                        h.update(b);dst.write(b)
                self.need(dst.tell()==r["bytes"] and h.hexdigest()==r["sha256"],"restored bytes changed")
            except BaseException:
                out.unlink();raise
        self.check(r)

if __name__=='__main__':
    print('Drive adapter. Run operator/enroll.py --help to set up backups or the installed runner.py --help for operations.')
