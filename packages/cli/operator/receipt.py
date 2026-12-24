"""Store only provenance, never credentials or the archive, in a separate private register."""
import html,json,re,hashlib
from pathlib import Path
def render(root,r):
    rows=[]
    for key,label in [('app','Original app'),('created','Export started'),('verified','Readback verified'),('name','Archive file'),('bytes','Encrypted bytes'),('sha256','Trusted SHA-256')]:
        rows.append("<dt>"+label+"</dt><dd>"+html.escape(str(r[key]))+"</dd>")
    return ('<!doctype html><html lang="en"><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">'
    '<title>NuDocs Hub backup receipts</title><style>body{margin:8vh auto;width:min(90%,760px);font:17px/1.55 system-ui;color:#16342d}small,dt{color:#11674e;font-weight:650;font-size:13px}dt{padding-top:15px;border-top:1px solid #cbdad5}dd{margin:4px 0 14px;overflow-wrap:anywhere;font:16px/1.45 monospace}h1{font-size:clamp(28px,6vw,48px);letter-spacing:-.04em;line-height:1.1}</style>'
    '<small>NUDOCS HUB &nbsp; / &nbsp; RECOVERY</small><h1>Independent backup receipt</h1>'
    '<p>Verify the encrypted file against this digest before any restore. Earlier receipts are in the version history. A matching digest establishes file identity. Recovery still requires the separate private identity.</p><dl>'
    +''.join(rows)+'</dl></html>')
def capture(drive,root,r,create=False,verify_only=False):
    need=drive.need
    need(r['app']==drive.app and r['folder']==drive.folder and re.fullmatch(r'[a-f0-9]{64}',r['sha256']),"unexpected provenance")
    def call(operation,**args):
        v=drive.rpc("mcpServer/tool/call",dict(threadId=drive.tid,server='artifact-hub',tool=operation,arguments=args))
        need(not v.get('isError'),'private receipt unavailable')
        return v['structuredContent'] if v.get("structuredContent") is not None else json.loads(v['content'][0]['text'])
    def private(identifier):
        item=call("get",item_id=identifier)['item']
        owner=item['owner']['email'].strip().lower()
        need(owner and hashlib.sha256(owner.encode()).hexdigest()==json.loads((root/'pins.json').read_text())['owner'],"receipt owner differs from Drive owner")
        access=call('get',item_id=identifier,general_access_only=True)['expected_general_access']
        need(item["id"]==identifier and item["title"]=="NuDocs Hub backup receipts" and item["link"]["mode"]=="restricted" and item["data_class"]=="confidential" and access=={"link_role":None,"organisation_role":None},"receipt access changed")
        return item
    body=render(root,r)
    path=root/"receipt-id"
    if verify_only:
        need(not create,'cannot create a register during read-only verification')
        identifier=path.read_text().strip()
        current=private(identifier)
        saved=call('download',item_id=identifier,version_id=current['current_version_id'])['html']
        need(saved==body,'independent receipt differs from the local record. Stop and inspect version history.')
        return r['sha256']
    if create:
        need(not path.exists(),"already enrolled")
        result=call("publish_inline",kind="html",title="NuDocs Hub backup receipts",data_class="confidential",html=body)
        identifier=result["item"]["id"]
        with path.open("x") as f:f.write(identifier)
    else:
        identifier=path.read_text().strip()
        current=private(identifier)
        version=current["current_version_id"]
        prev=call("download",item_id=identifier,version_id=version)["html"]
        need('<dd>'+r['app']+'</dd>' in prev,"receipt belongs to a different deployment")
        if prev!=body:
            call('update',item_id=identifier,base_version=version,html=body,message="Verified encrypted backup "+r["created"])
    current=private(identifier)
    need(call("download",item_id=identifier,version_id=current["current_version_id"])["html"]==body,"receipt readback failed")
    return current['url']

if __name__=='__main__':
    import argparse,sys
    from runner import Failure,need,secure,read,digest
    from drive import Drive
    cli=argparse.ArgumentParser(description='Read the independently stored digest after verifying the private receipt and local record. No updates.')
    cli.add_argument('--home',required=True,type=Path,help='absolute directory of the enrolled runner')
    root=cli.parse_args().home
    try:
        need(root.is_absolute(),'Use the absolute installation directory.')
        secure(root)
        for name in ('drive-folder','receipt-id','latest.json','pins.json'):secure(root/name)
        pins=read(root/'pins.json')
        need(pins['app']==root.name and pins['register']==digest(root/'receipt-id') and pins['folder']==digest(root/'drive-folder'),'wrong application or receipt configuration')
        drive=Drive(root,root.name,need)
        print(capture(drive,root,read(root/'latest.json'),verify_only=True))
    except Failure as e:sys.exit(str(e))
    except Exception as e:sys.exit('Receipt unavailable ('+type(e).__name__+'). Check enrollment and connector access.')
