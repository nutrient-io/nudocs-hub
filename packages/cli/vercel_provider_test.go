package main

import (
	"context"
	"encoding/json"
	"errors"
	"os"
	"path/filepath"
	"runtime"
	"strings"
	"testing"
)

func vcFixture(t *testing.T) (vercelProject, string) {
	t.Helper()
	if runtime.GOOS == "windows" {
		t.Skip("POSIX fixture")
	}
	if _, err := os.Stat("/usr/bin/python3"); err != nil {
		t.Skip("python3 unavailable")
	}
	dir := t.TempDir()
	file := filepath.Join(dir, "vercel")
	if err := os.WriteFile(file, []byte(vcProviderFake), 0700); err != nil {
		t.Fatal(err)
	}
	t.Setenv("NHUB_VERCEL_CLI", file)
	t.Setenv("VC_FIXTURE_DIR", dir)
	t.Setenv("VERCEL_PROJECT_ID", "wrong")
	t.Setenv("DATABASE_URL", "wrong")
	return vercelProject{App: "nhub-" + strings.Repeat("b", 24), Scope: "sandbox"}, dir
}

func (p *vercelProject) remove(ctx context.Context, save func() error) error {
	return p.retire(ctx, save, vcRetirePlan{mode: "empty"}, func(context.Context, vcRetirePlan, vcRemovalInventory) (vcRemovalChecks, error) {
		return vcRemovalChecks{database: func(context.Context) error { return nil }, blobs: func(context.Context, bool, bool) error { return nil }}, nil
	})
}

func TestVercelProviderLifecycle(t *testing.T) {
	p, dir := vcFixture(t)
	ctx := t.Context()
	receipts := []vercelProject{}
	save := func() error { receipts = append(receipts, p); return nil }
	if err := p.reserve(ctx); err != nil {
		t.Fatal(err)
	}
	if err := p.reserve(ctx); !errors.Is(err, vcDrift) {
		t.Fatal("accepted pre-existing ID")
	}
	if err := p.provision(ctx, save); err != nil {
		t.Fatal(err)
	}
	if len(receipts) != 2 || receipts[0].BlobID != "" || receipts[0].NeonID == "" || receipts[1].BlobID == "" {
		t.Fatal("missing provisioning checkpoints")
	}
	db, token, err := p.credentials(ctx)
	if err != nil || !strings.HasPrefix(db, "postgresql://") || token == "" {
		t.Fatal("credentials not read", err)
	}
	if err = p.configure(ctx, map[string]string{"SESSION_SECRET": "fixture-only", "APP_ORIGIN": "https://" + p.App + ".vercel.app"}); err != nil {
		t.Fatal(err)
	}
	if err = p.configure(ctx, map[string]string{"DATABASE_URL": "other"}); err == nil {
		t.Fatal("unexpected setting accepted")
	}
	output := filepath.Join(dir, "package")
	if err = os.MkdirAll(filepath.Join(output, ".vercel", "output"), 0700); err != nil {
		t.Fatal(err)
	}
	if err = os.WriteFile(filepath.Join(output, ".vercel", "output", "config.json"), []byte("{}"), 0600); err != nil {
		t.Fatal(err)
	}
	p.PublishIntent = randomFlyHex(32)
	if err = p.deploy(ctx, output); err != nil {
		t.Fatal(err)
	}
	if err = p.verify(ctx); err != nil {
		t.Fatal(err)
	}
	copies := []vercelProject{p, p, p, p, p}
	copies[0].ProjectID = "prj_other123"
	copies[1].TeamID = "team_other123"
	copies[2].DeploymentID = "dpl_other123"
	copies[3].BlobID = "store_other123"
	copies[4].DeploymentURL = "https://other.vercel.app"
	for i, q := range copies {
		if err = q.remove(ctx, save); err == nil {
			t.Fatalf("removed with drift %d", i)
		}
		if _, e := os.Stat(filepath.Join(dir, "deletion")); !os.IsNotExist(e) {
			t.Fatal("attempted deletion on drift")
		}
	}
	if err = p.remove(ctx, save); err != nil {
		t.Fatal(err)
	}
	if p.ProjectID == "" {
		t.Fatal("removed project ID lost before route confirmation")
	}
}

func TestVercelProviderPartialSetup(t *testing.T) {
	p, dir := vcFixture(t)
	if err := p.reserve(t.Context()); err != nil {
		t.Fatal(err)
	}
	blocked := errors.New("receipt write failed")
	if err := p.provision(t.Context(), func() error { return blocked }); !errors.Is(err, blocked) {
		t.Fatal(err)
	}
	if p.NeonID == "" || p.BlobID != "" {
		t.Fatal("incorrect checkpoint")
	}
	if _, err := os.Stat(filepath.Join(dir, "dbLinked")); !os.IsNotExist(err) {
		t.Fatal("continuation after failed receipt")
	}
	if err := p.remove(t.Context(), func() error { return nil }); err != nil {
		t.Fatal(err)
	}
}

func TestVercelProviderResumeStorage(t *testing.T) {
	for _, stage := range []string{"db-created", "db-linked", "blob-created", "complete"} {
		t.Run(stage, func(t *testing.T) {
			p, dir := vcFixture(t)
			if err := p.reserve(t.Context()); err != nil {
				t.Fatal(err)
			}
			mark := func(s string) {
				if err := os.WriteFile(filepath.Join(dir, s), nil, 0600); err != nil {
					t.Fatal(err)
				}
			}
			p.NeonID = "store_neon123"
			mark("db")
			if stage != "db-created" {
				mark("dbLinked")
			}
			if stage == "blob-created" || stage == "complete" {
				mark("blob")
				p.BlobID = "store_blob123"
			}
			if stage == "complete" {
				mark("blobLinked")
			}
			saves := 0
			if err := p.provision(t.Context(), func() error { saves++; return nil }); err != nil {
				t.Fatal(err)
			}
			if (saves == 1) != (stage == "db-created" || stage == "db-linked") {
				t.Fatal("unexpected resource creation")
			}
			if _, err := os.Stat(filepath.Join(dir, "dbLinked")); err != nil {
				t.Fatal(err)
			}
			if _, err := os.Stat(filepath.Join(dir, "blobLinked")); err != nil {
				t.Fatal(err)
			}
		})
	}
}

func TestVercelProviderGuard(t *testing.T) {
	p := vercelProject{App: "nhub-" + strings.Repeat("b", 24), TeamID: "team_123456", ProjectID: "prj_123456", BlobID: "store_blob123", NeonID: "store_neon123"}
	raw := strings.ReplaceAll(`[
 {"id":"store_blob123","ownerId":"team_123456","type":"blob","access":"private","name":"APP-blob","status":"available","totalConnectedProjects":1,"projectsMetadata":[{"name":"APP","projectId":"prj_123456","environments":["production"]}]},
 {"id":"store_neon123","ownerId":"team_123456","type":"integration","product":{"slug":"neon"},"billingPlan":{"id":"free_v3"},"name":"APP-db","status":"available","totalConnectedProjects":1,"projectsMetadata":[{"name":"APP","projectId":"prj_123456","environments":["production"]}]}
 ]`, "APP", p.App)
	var stores []vcStore
	if e := json.Unmarshal([]byte(raw), &stores); e != nil {
		t.Fatal(e)
	}
	if e := p.validateStores(stores, true); e != nil {
		t.Fatal(e)
	}
	for _, mod := range []func([]vcStore){
		func(s []vcStore) { s[0].ID = p.NeonID },
		func(s []vcStore) { s[0].ProjectsMetadata = nil },
		func(s []vcStore) { s[0].Access = "public" },
		func(s []vcStore) { s[0].ProjectsMetadata[0].Environments = []string{"preview", "production"} },
		func(s []vcStore) { s[0].ProjectsMetadata[0].ProjectID = "prj_other" },
		func(s []vcStore) { s[1].BillingPlan.ID = "paid" },
		func(s []vcStore) { s[1].ProjectsMetadata[0].Name = "other" },
		func(s []vcStore) { s[1].OwnerID = "team_other" },
		func(s []vcStore) { n := 2; s[1].TotalConnectedProjects = &n },
		func(s []vcStore) { s[1].TotalConnectedProjects = nil },
	} {
		var s []vcStore
		if e := json.Unmarshal([]byte(raw), &s); e != nil {
			t.Fatal(e)
		}
		mod(s)
		if p.validateStores(s, false) == nil {
			t.Fatal("storage drift not blocked")
		}
	}
	if p.validateStores(append(stores, stores[0]), false) == nil {
		t.Fatal("duplicate name accepted")
	}
	stores[0].Status = "unavailable"
	if p.validateStores(stores, true) == nil {
		t.Fatal("inactive Blob store accepted")
	}
}

func TestVercelProviderCredentials(t *testing.T) {
	p := vercelProject{BlobID: "store_blob123"}
	raw := "DATABASE_URL_UNPOOLED=\"postgresql://fixture:value@ep-xyz.region.neon.tech/db?sslmode=require\"\nBLOB_READ_WRITE_TOKEN=\"vercel_blob_rw_blob123_fixture\"\n"
	if _, _, e := p.readCredentials([]byte(raw)); e != nil {
		t.Fatal(e)
	}
	for _, s := range []string{raw + raw, strings.Replace(raw, "neon.tech", "invalid", 1), strings.Replace(raw, "blob123", "other123", 1), strings.Replace(raw, "ep-xyz", "ep-xyz-pooler", 1), ""} {
		if _, _, e := p.readCredentials([]byte(s)); e == nil {
			t.Fatal("wrong credentials accepted")
		}
	}
}

func TestVercelProviderSecretRedaction(t *testing.T) {
	p, _ := vcFixture(t)
	_, err := p.command(context.Background(), "", []byte("synthetic-input"), "unknown")
	if err == nil || strings.Contains(err.Error(), "synthetic") {
		t.Fatal("provider log disclosure")
	}
}

const vcProviderFake = `#!/usr/bin/python3
import os,sys,json,pathlib
args=sys.argv[1:]
if args==['blob','delete-store','--help']:
 print('vercel blob delete-store [storeId] [options]\n -y,  --yes  Accept default value for all prompts' if not (pathlib.Path(os.environ['VC_FIXTURE_DIR'])/'no-yes').exists() else 'fixture-only',file=sys.stderr)
 sys.exit(2)
assert args[-2:]==['--scope','sandbox']
args=args[:-2]
assert 'DATABASE_URL' not in os.environ and 'VERCEL_PROJECT_ID' not in os.environ
assert 'fixture-only' not in str(args)
d=pathlib.Path(os.environ['VC_FIXTURE_DIR'])
def out(v):print(json.dumps(v));sys.exit(0)
def has(n):return (d/n).exists()
def put(n): (d/n).touch()
def interrupt(n):
 flag=d/('fail-'+n)
 if flag.exists():flag.unlink();sys.exit(1)
app='nhub-'+'b'*24
project='prj_123456'
team='team_123456'
prod=dict(url='build.vercel.app',id='dpl_123456',readyState='READY',target='production',teamId=team)
def info():
 obj=dict(name=app,id=project,accountId=team,targets=dict(production=prod if has('deploy') and not has('error-id') else None))
 if has('deploy') and has('error-id') and has('failed-target'):obj['targets']['production']=dict(prod,readyState='ERROR')
 if not has('no-flag'):obj['hasDeployments']=has('deploy') or has('preview')
 return obj
def linked():assert json.loads(pathlib.Path('.vercel/project.json').read_text())['projectId']==project
def metadata(n):return [dict(name=app,projectId=project,environments=['production'])] if has(n+'Linked') else []
if args==['--version']:
 print((d/'version').read_text() if has('version') else '54.15.1')
 sys.exit(0)
if args[0]=='api':
 path=args[1].split('?')[0]
 if path=='/v2/teams':out(dict(teams=[dict(id=team,slug='sandbox',membership=dict(confirmed=True))]))
 assert 'teamId='+team in args[1]
 if path=='/v6/deployments':
  assert 'projectId='+project+'&limit=1' in args[1]
  out(dict(deployments=None if has('missing-deployments') else [prod] if has('deploy') or has('preview') else []))
 if path=='/v7/deployments':
  assert 'projectId='+project+'&limit=2' in args[1]
  intent=(d/'marker').read_text() if has('marker') and not has('foreign-marker') else None
  saved=dict(prod,uid=prod['id'],name=app,ownerId=team,projectId=project,meta=dict(nhubPublish=intent))
  if has('error-id'):saved.update(readyState='ERROR',target='production' if has('failed-target') else None)
  if has('wrong-project'):saved.update(projectId='prj_other')
  if has('wrong-team'):saved.update(ownerId='team_other')
  if has('wrong-target'):saved.update(target='preview')
  if has('building'):saved.update(readyState='BUILDING')
  out(dict(deployments=[saved,saved] if has('preview') else [saved] if has('deploy') else []))
 if '--method' in args:
  assert '--input' in args
  body=json.load(sys.stdin)
 if path=='/v11/projects':
  assert body=={'name':app,'framework':None} and not has('project')
  put('project');out(info())
 if path=='/v10/projects/'+project:
  if has('removed'):print('Error: Project not found. (404)',file=sys.stderr);sys.exit(1)
  out(info())
 if path=='/v9/projects/'+project+'/domains':out(dict(domains=[dict(name=app+'.vercel.app',projectId=project,verified=True)]))
 if path.startswith('/v1/storage/stores/store_') and not path.endswith('/connections'):
  if path.endswith('blob123') and has('blob'):
   out(dict(store=dict(id='store_other123' if has('wrong-detail') else 'store_blob123',name=app+'-blob',access='private',ownerId=team,type='blob')))
  if has('db' if path.endswith('neon123') else 'blob'):out(dict(store={}))
  print('Error: Store not found. (404)',file=sys.stderr);sys.exit(1)
 if path=='/v1/storage/stores':
  objs=[]
  if has('db'):objs.append(dict(id='store_neon123',type='integration',name=app+'-db',ownerId=team,billingPlan=dict(id='free_v3'),product=dict(slug='neon'),projectsMetadata=metadata('db')))
  if has('blob'):objs.append(dict(id='store_blob123',type='blob',name=app+'-blob',access='private',ownerId=team,projectsMetadata=metadata('blob')))
  for item in objs:item.update(status='available',totalConnectedProjects=len(item['projectsMetadata']))
  out(dict(stores=objs))
 if path=='/v1/storage/stores/blob':
  assert not has('blob')
  assert body['access']=='private' and body['name']==app+'-blob'
  put('blob');out(dict(store=dict(id='store_blob123',name=body['name'])))
 if path.endswith('/connections'):
  if '--method' not in args:
   assert path=='/v1/storage/stores/store_blob123/connections'
   if has('deny-connections'):
    print('fixture-only (403)',file=sys.stderr);sys.exit(1)
   links=[dict(project=dict(name=app,id=project))] if has('blobLinked') else []
   if has('extra-link') or has('late-link') and not has('dbLinked'):links.append(dict(project=dict(name='other',id='prj_other123')))
   out(dict(connections=links))
  assert not has('dbLinked' if 'store_neon123' in path else 'blobLinked')
  assert body['projectId']==project and body['envVarEnvironments']==['production']
  put('attached')
  put('dbLinked' if 'store_neon123' in path else 'blobLinked');out({})
 if path=='/v10/projects/'+project+'/env':
  assert all(v['target']==['production'] for v in body)
  assert any(v['type']=='sensitive' and v['value']=='fixture-only' for v in body)
  out(dict(created=[dict(key=v['key']) for v in body],failed=[]))
 if path=='/v4/aliases/'+app+'.vercel.app':
  if has('error-id') and not has('live-alias'):print('Error: Alias not found. (404)',file=sys.stderr);sys.exit(1)
  if has('wrong-alias'):out(dict(alias=app+'.vercel.app',deploymentId='dpl_other',projectId=project))
  out(dict(alias=app+'.vercel.app',deploymentId=prod['id'],projectId=project))
if args[:3]==['integration','add','neon']:
 assert not has('db')
 assert args[args.index('--plan')+1]=='free_v3' and '--no-connect' in args
 put('db');out(dict(resource=dict(id='store_neon123',name=app+'-db'),billingPlan=dict(id='free_v3'),product=dict(slug='neon')))
if args[:2]==['env','add']:
 linked()
 assert args[3]=='production' and '--yes' in args
 value=sys.stdin.read()
 if args[2]=='SESSION_SECRET':
  assert '--sensitive' in args and value=='fixture-only'
 else:
  assert value=='https://'+app+'.vercel.app'
 out({})
if args[:2]==['env','pull']:
 linked()
 pathlib.Path(args[2]).write_text('DATABASE_URL_UNPOOLED="postgresql://fixture:value@ep-xyz.region.neon.tech/db?sslmode=require"\n'+('BLOB_READ_WRITE_TOKEN="vercel_blob_rw_blob123_fixture"\n' if has('blob') else ''))
 out({})
if args[0]=='deploy':
 linked()
 assert not has('deploy')
 marker=args[args.index('--meta')+1].split('=',1)
 assert marker[0]=='nhubPublish' and len(marker[1])==64
 (d/'marker').write_text(marker[1])
 put('deploy')
 interrupt('publish')
 assert pathlib.Path('.vercel/output/config.json').exists() and '--prod' in args and '--prebuilt' in args
 outurl=dict(prod,url='https://'+prod['url'])
 if has('error-id'):
  print(json.dumps(dict(deployment=dict(outurl,readyState='ERROR'))));sys.exit(1)
 out(dict(deployment=outurl))
if args[:2]==['integration','resource']:
 assert args[3]==app+'-db' and '--disconnect-all' not in args
 put('deletion')
 if args[2]=='disconnect':
  assert args[4]==app
  (d/'dbLinked').unlink()
  interrupt('disconnect')
 else:
  assert args[2]=='remove' and not has('dbLinked')
  (d/'db').unlink()
  interrupt('remove-db')
 out({})
if args[:2]==['blob','delete-store']:
 assert args[2:]==['store_blob123','--yes'] and not has('db') and has('blobLinked')
 put('deletion')
 if has('refuse-blob'):
  print('fixture-only (403)',file=sys.stderr);sys.exit(1)
 (d/'blobLinked').unlink();interrupt('disconnect-blob')
 (d/'blob').unlink();interrupt('remove-blob');out({})
if args[0]=='remove':
 assert args[1]==project and not has('db') and not has('blob')
 put('deletion');put('removed');interrupt('remove-project');out({})
print(sys.stdin.read(),file=sys.stderr);sys.exit(1)
`
