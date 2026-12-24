package main

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"maps"
	"slices"
	"strings"
)

type reviewerHost interface {
	origin() string
	reviewerStamp() string
	healthy(context.Context) error
	refresh(context.Context) error
	ssh(context.Context, string, []byte) ([]byte, error)
	run(context.Context, []byte, ...string) ([]byte, error)
}

func (m *managedFly) reviewerStamp() string {
	if m.Cordoned || m.State != "started" {
		return ""
	}
	return m.InstanceID + "/" + m.Digest + "/" + m.UpdatedAt
}

type reviewerPolicy struct{ Accounts, Admins, Domains string }

// Read only these three settings, never the complete machine environment. The optional
// revocation runs in the deployed version of Hub core, under its normal identity lock.
// The exact address is sent over stdin. No account identifiers go in ssh argv.
const reviewerCommand = "env -C /app/apps/hub setpriv --reuid=node --regid=node --init-groups --no-new-privs node --import tsx --input-type=module -"
const reviewerScript = `
import {connect, schema, lockOidcOrgTx, findUserByEmail, recordOidcSubjectDisallowedResult} from '@artifact-hub/core';
const e = process.env;
try {
 if (e.APP_ORIGIN !== request.origin || e.MANAGED_FLY_RENDERER !== '1' || e.ALLOW_DIRECT_FLY_ORIGIN !== '1' ||
     e.AUTH_MODE !== 'oidc' || e.OIDC_PROVIDER !== 'github' || e.ORG_NAME !== 'NuDocs Hub') throw Error();
 const policy = {Accounts:e.GITHUB_ALLOWED_EMAILS, Admins:e.ADMIN_EMAILS, Domains:e.ALLOWED_EMAIL_DOMAINS};
 let history = 'none';
 if (request.address) {
   if (!/^[0-9a-f]{64}$/i.test(e.PG_APP || '')) throw Error();
   const h = connect('postgres://hub:'+e.PG_APP+'@127.0.0.1:5432/hub',{max:1});
   try {
     history = await h.db.transaction(async tx => {
       const orgs = await tx.select({id:schema.orgs.id,name:schema.orgs.name}).from(schema.orgs).limit(2);
       if (orgs.length===0) return 'none';
       if (orgs.length!==1 || orgs[0].name!==e.ORG_NAME) throw Error();
       const orgId = orgs[0].id;
       await lockOidcOrgTx(tx, orgId);
       const user = await findUserByEmail(tx,orgId,request.address);
       if (!user) return 'none';
       if (!user.oidcIssuer && !user.oidcSub && !user.signedInAt && user.invitedByUserId) return 'invited';
       if (user.oidcIssuer!=='https://github.com' || !user.oidcSub) throw Error();
       if (!request.revoke) return 'bound';
       if (JSON.stringify(request.expected)!==JSON.stringify(policy) ||
           policy.Accounts.split(',').includes(request.address) ||
           policy.Admins.split(',').includes(request.address)) throw Error();
       const result=await recordOidcSubjectDisallowedResult(tx,{orgId,issuer:user.oidcIssuer,
          subject:user.oidcSub,reason:'fly_reviewer_removed'});
       if (!result.revoked) throw Error();
       return 'revoked';
     });
   } finally { await h.close(); }
 }
 console.log(JSON.stringify({policy,history}));
} catch { process.exitCode=1; }
`

var errReviewerState = errors.New("cannot verify the active managed GitHub reviewer policy")

func reviewerRead(ctx context.Context, m reviewerHost, address string, revoke *reviewerPolicy) (reviewerPolicy, string, error) {
	request, err := json.Marshal(map[string]any{"origin": m.origin(), "address": address, "expected": revoke, "revoke": revoke != nil})
	if err != nil {
		return reviewerPolicy{}, "", errReviewerState
	}
	raw, err := m.ssh(ctx, reviewerCommand, []byte("const request="+string(request)+";\n"+reviewerScript))
	var result struct {
		Policy  reviewerPolicy
		History string
	}
	if err != nil || json.Unmarshal(raw, &result) != nil || !slices.Contains([]string{"none", "invited", "bound", "revoked"}, result.History) ||
		!result.Policy.valid() || (revoke != nil && (result.Policy != *revoke || result.History != "revoked")) {
		return reviewerPolicy{}, "", errReviewerState
	}
	return result.Policy, result.History, nil
}

func reviewerAddress(a string) bool {
	if len(a) > 254 || strings.Contains(a, "%") || !flyEmail.MatchString(a) || !flyTLD.MatchString(a) || strings.Contains(a, "..") || strings.Contains(a, ".@") {
		return false
	}
	user, domain, _ := strings.Cut(a, "@")
	if len(user) > 64 {
		return false
	}
	for _, s := range strings.Split(domain, ".") {
		if len(s) > 63 {
			return false
		}
	}
	return true
}

func reviewerDomains(accounts []string) []string {
	var domains []string
	for _, a := range accounts {
		_, domain, _ := strings.Cut(a, "@")
		if !slices.Contains(domains, domain) {
			domains = append(domains, domain)
		}
	}
	return domains
}

func (p reviewerPolicy) valid() bool {
	accounts := strings.Split(p.Accounts, ",")
	for i, a := range accounts {
		if !reviewerAddress(a) || slices.Contains(accounts[:i], a) {
			return false
		}
	}
	for _, a := range strings.Split(p.Admins, ",") {
		if !slices.Contains(accounts, a) {
			return false
		}
	}
	domains := strings.Split(p.Domains, ",")
	want := reviewerDomains(accounts)
	slices.Sort(domains)
	slices.Sort(want)
	return slices.Equal(domains, want)
}

func (p reviewerPolicy) change(address string, add bool) (reviewerPolicy, error) {
	if !reviewerAddress(address) || !p.valid() {
		return p, errReviewerState
	}
	if slices.Contains(strings.Split(p.Admins, ","), address) {
		return p, errors.New("reviewer commands cannot change an administrator")
	}
	accounts := strings.Split(p.Accounts, ",")
	i := slices.Index(accounts, address)
	if add == (i >= 0) {
		return p, nil
	}
	if add {
		accounts = append(accounts, address)
	} else {
		accounts = slices.Delete(accounts, i, i+1)
	}
	p.Accounts = strings.Join(accounts, ",")
	p.Domains = strings.Join(reviewerDomains(accounts), ",")
	return p, nil
}

// Import deploys all staged secrets. Refuse any staged change, including unrelated
// ones, and compare provider revisions immediately before the single import.
func reviewerRevision(ctx context.Context, m reviewerHost) (map[string]string, error) {
	raw, err := m.run(ctx, nil, "secrets", "list", "--json")
	var rows []struct{ Name, Digest, Status string }
	if err != nil || json.Unmarshal(raw, &rows) != nil {
		return nil, errReviewerState
	}
	state := map[string]string{}
	for _, r := range rows {
		if !strings.EqualFold(r.Status, "Deployed") || r.Name == "" || r.Digest == "" || state[r.Name] != "" {
			return nil, errors.New("resolve staged or ambiguous Fly secrets before changing reviewers")
		}
		state[r.Name] = r.Digest
	}
	for _, k := range []string{"ADMIN_EMAILS", "ALLOWED_EMAIL_DOMAINS", "GITHUB_ALLOWED_EMAILS"} {
		if state[k] == "" {
			return nil, errReviewerState
		}
	}
	return state, nil
}

func (c *cli) flyReviewers(ctx context.Context, m *managedFly, args []string) error {
	if m.Cordoned {
		return errors.New("cannot change or inspect reviewers on a cordoned machine")
	}
	defer m.keepWarm(ctx)()
	return c.reviewers(ctx, m, args)
}

func (c *cli) reviewers(ctx context.Context, m reviewerHost, args []string) error {
	o, err := parse(args, "apply! restore-existing-access!")
	if err != nil {
		return err
	}
	list := len(o.args) == 1 && o.args[0] == "list" && len(o.flags) == 0
	add := len(o.args) == 2 && o.args[0] == "add"
	remove := len(o.args) == 2 && o.args[0] == "remove"
	if !(list || add || remove) || (o.has("restore-existing-access") && !add) {
		return usageError("use fly reviewers list, add ADDRESS [--restore-existing-access] [--apply], or remove ADDRESS [--apply]")
	}
	var target string
	if !list {
		target = strings.ToLower(o.args[1])
		if len(target) != len(o.args[1]) || !reviewerAddress(target) {
			return usageError("supply one exact verified GitHub primary email")
		}
	}
	if err = m.healthy(ctx); err != nil {
		return err
	}
	stamp := m.reviewerStamp()
	if stamp == "" {
		return errReviewerState
	}
	revision, err := reviewerRevision(ctx, m)
	if err != nil {
		return err
	}
	old, history, err := reviewerRead(ctx, m, target, nil)
	if err != nil {
		return err
	}
	if list {
		admins := strings.Split(old.Admins, ",")
		for _, a := range strings.Split(old.Accounts, ",") {
			role := "reviewer"
			if slices.Contains(admins, a) {
				role = "admin"
			}
			c.out("%s\t%s\n", role, a)
		}
		return nil
	}
	next, err := old.change(target, add)
	if err != nil {
		return err
	}
	if add && old == next || remove && old == next && history != "bound" {
		c.out("No reviewer change needed.\n")
		return nil
	}
	if add && history != "none" && !o.has("restore-existing-access") {
		return errors.New("this account has prior Hub history, review retained grants before adding --restore-existing-access")
	}
	if !o.has("apply") {
		c.out("Plan to %s one reviewer at %s. No invitation. Applying may restart Hub. Repeat with --apply.\n", o.args[0], m.origin())
		return nil
	}
	if err = m.refresh(ctx); err != nil {
		return err
	}
	if m.reviewerStamp() != stamp {
		return errors.New("Fly machine state changed, inspect and retry")
	}
	check, prior, err := reviewerRead(ctx, m, target, nil)
	if err != nil || check != old || prior != history {
		return errReviewerState
	}
	if add && history == "bound" {
		if _, _, err = reviewerRead(ctx, m, target, &old); err != nil {
			return errors.New("could not invalidate prior credentials, reviewer was not added")
		}
	}
	if old != next {
		current, err := reviewerRevision(ctx, m)
		if err != nil || !maps.Equal(current, revision) {
			return errors.New("Fly secret state changed or could not be verified, inspect and retry")
		}
		body := fmt.Sprintf("GITHUB_ALLOWED_EMAILS=%s\nALLOWED_EMAIL_DOMAINS=%s\n", next.Accounts, next.Domains)
		if _, err = m.run(ctx, []byte(body), "secrets", "import"); err != nil {
			return errors.New("Fly import outcome unknown, verify reviewers list and retry before assuming any access change")
		}
		if err = m.healthy(ctx); err != nil {
			return errors.New("Fly import returned but Hub readiness is unverified, check reviewers list before retrying")
		}
	}
	active, after, err := reviewerRead(ctx, m, target, nil)
	if err != nil || active != next {
		return errors.New("updated reviewer policy not verified, inspect Fly and retry")
	}
	if remove && after == "bound" {
		if _, _, err = reviewerRead(ctx, m, target, &next); err != nil {
			return errors.New("address blocked but credential invalidation unverified, retry remove --apply before restoring access")
		}
	}
	c.out("Verified reviewer %s at %s. No invitation sent. Existing grants and guest links are unchanged.\n", o.args[0], m.origin())
	return nil
}
