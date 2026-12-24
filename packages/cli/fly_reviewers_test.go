package main

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"slices"
	"strings"
	"testing"
)

type reviewFixture struct {
	t                     *testing.T
	policy                reviewerPolicy
	history, fault, stamp string
	reads, revision       int
	actions               []string
}

func fixtureReview(t *testing.T) *reviewFixture {
	return &reviewFixture{t: t, policy: reviewerPolicy{"owner@example.test,editor@demo.test,other@example.test", "owner@example.test,other@example.test", "example.test,demo.test"}, history: "none", stamp: "initial"}
}
func (f *reviewFixture) origin() string        { return "https://nhub-0123456789abcdef01234567.fly.dev" }
func (f *reviewFixture) reviewerStamp() string { return f.stamp }
func (f *reviewFixture) healthy(context.Context) error {
	if f.fault == "health" && len(f.actions) > 0 {
		return errors.New("not ready")
	}
	return nil
}
func (f *reviewFixture) refresh(context.Context) error {
	if f.fault == "machine" {
		f.stamp = "replaced"
	}
	return nil
}
func (f *reviewFixture) ssh(_ context.Context, cmd string, stdin []byte) ([]byte, error) {
	if cmd != reviewerCommand || strings.Contains(cmd, "@") {
		f.t.Fatal("unexpected SSH argv")
	}
	line, _, _ := strings.Cut(string(stdin), ";\n")
	var input struct {
		Address, Origin string
		Revoke          bool
		Expected        reviewerPolicy
	}
	if json.Unmarshal([]byte(strings.TrimPrefix(line, "const request=")), &input) != nil || input.Origin != f.origin() {
		f.t.Fatal("bad SSH input")
	}
	f.reads++
	if f.fault == "ssh" {
		return nil, errors.New("raw provider message")
	}
	policy, status := f.policy, f.history
	if f.fault == "policy" && f.reads == 2 {
		policy.Accounts += ",someone@example.test"
	}
	if input.Revoke {
		if input.Expected != f.policy || slices.Contains(strings.Split(policy.Accounts, ","), input.Address) {
			f.t.Fatal("attempted revocation without verified exclusion")
		}
		f.actions = append(f.actions, "revoke")
		if f.fault == "revoke" {
			return nil, errors.New("raw provider message")
		}
		status = "revoked"
	}
	return json.Marshal(map[string]any{"policy": policy, "history": status})
}
func (f *reviewFixture) run(_ context.Context, stdin []byte, args ...string) ([]byte, error) {
	switch strings.Join(args, " ") {
	case "secrets list --json":
		f.revision++
		var rows []map[string]string
		for _, name := range []string{"GITHUB_ALLOWED_EMAILS", "ADMIN_EMAILS", "ALLOWED_EMAIL_DOMAINS", "UNRELATED"} {
			row := map[string]string{"name": name, "digest": "same", "status": "Deployed"}
			if name == "UNRELATED" && f.fault == "staged" {
				row["status"] = "Staged"
			}
			if name == "ADMIN_EMAILS" && f.fault == "digest" && f.revision > 1 {
				row["digest"] = "changed"
			}
			rows = append(rows, row)
		}
		return json.Marshal(rows)
	case "secrets import":
		f.actions = append(f.actions, "import")
		if f.fault == "import" {
			return nil, errors.New("raw provider message")
		}
		if f.fault == "stale" {
			return nil, nil
		}
		lines := strings.Split(string(stdin), "\n")
		if len(lines) != 3 || lines[2] != "" || !strings.HasPrefix(lines[0], "GITHUB_ALLOWED_EMAILS=") || !strings.HasPrefix(lines[1], "ALLOWED_EMAIL_DOMAINS=") {
			f.t.Fatal("import must set exactly two values through stdin")
		}
		f.policy.Accounts = strings.TrimPrefix(lines[0], "GITHUB_ALLOWED_EMAILS=")
		f.policy.Domains = strings.TrimPrefix(lines[1], "ALLOWED_EMAIL_DOMAINS=")
		return nil, nil
	}
	f.t.Fatal("unexpected provider operation")
	return nil, nil
}
func (f *reviewFixture) invoke(args ...string) (string, error) {
	var output bytes.Buffer
	c := cli{stdout: &output, stderr: &output}
	err := c.reviewers(context.Background(), f, args)
	if err != nil && strings.Contains(err.Error(), "raw provider") {
		f.t.Fatal("provider error leaked")
	}
	if !slices.Contains(args, "list") && strings.Contains(output.String(), "@") {
		f.t.Fatal("unexpected account information")
	}
	return output.String(), err
}

func TestFlyReviewers(t *testing.T) {
	f := fixtureReview(t)
	original := f.policy
	got, err := f.invoke("list")
	if err != nil || got != "admin\towner@example.test\nreviewer\teditor@demo.test\nadmin\tother@example.test\n" {
		t.Fatal("wrong roles")
	}
	for _, args := range [][]string{{"add", "new@example.test"}, {"remove", "editor@demo.test"}, {"remove", "nobody@example.test", "--apply"}, {"add", "editor@demo.test", "--apply"}} {
		if _, err = f.invoke(args...); err != nil {
			t.Fatal(err)
		}
	}
	if len(f.actions) != 0 {
		t.Fatal("read-only operations changed state")
	}
	if _, err = f.invoke("add", "New@Different.test", "--apply"); err != nil {
		t.Fatal(err)
	}
	if f.policy.Admins != original.Admins || f.policy.Accounts != original.Accounts+",new@different.test" || f.policy.Domains != original.Domains+",different.test" {
		t.Fatal("broadened access")
	}
	if _, err = f.invoke("remove", "new@different.test", "--apply"); err != nil || f.policy != original {
		t.Fatal("removal did not restore exact accounts and domains")
	}
}

func TestFlyReviewersReject(t *testing.T) {
	for _, address := range []string{"a%@example.test", "K@example.test", "a@" + strings.Repeat("b", 64) + ".test"} {
		f := fixtureReview(t)
		if _, err := f.invoke("add", address, "--apply"); err == nil || f.reads != 0 {
			t.Fatal("invalid account reached provider")
		}
	}
	for _, args := range [][]string{{}, {"add", "*", "--apply"}, {"add", "x@y.test,z@y.test", "--apply"}, {"add", "a@bad.test\nADMIN_EMAILS=x", "--apply"}, {"add", "a@t.invalid.", "--apply"}, {"list", "--apply"}, {"add", "owner@example.test", "--apply"}, {"remove", "other@example.test", "--apply"}, {"remove", "editor@demo.test", "--restore-existing-access", "--apply"}} {
		f := fixtureReview(t)
		if _, err := f.invoke(args...); err == nil || len(f.actions) > 0 {
			t.Fatal("accepted invalid operation")
		}
	}
	for _, invalid := range []reviewerPolicy{{"a@b.test", "missing@b.test", "b.test"}, {"*@b.test", "*@b.test", "b.test"}, {"a@b.test", "a@b.test", "*"}, {"a@b.test,a@b.test", "a@b.test", "b.test"}, {"a@b.test", "a@b.test", "b.test,extra.test"}} {
		if invalid.valid() {
			t.Fatal("accepted ambiguous current policy")
		}
	}
	for _, fault := range []string{"machine", "policy", "digest", "ssh", "staged", "stale", "health", "import"} {
		f := fixtureReview(t)
		f.fault = fault
		if _, err := f.invoke("remove", "editor@demo.test", "--apply"); err == nil {
			t.Fatalf("%s reported success", fault)
		}
		if !slices.Contains([]string{"stale", "health", "import"}, fault) && len(f.actions) != 0 {
			t.Fatalf("%s allowed mutation", fault)
		}
	}
}

func TestFlyReviewersRevokeAndRestore(t *testing.T) {
	f := fixtureReview(t)
	f.history = "bound"
	f.fault = "revoke"
	if _, err := f.invoke("remove", "editor@demo.test", "--apply"); err == nil || !slices.Equal(f.actions, []string{"import", "revoke"}) {
		t.Fatal("failed revocation reported success")
	}
	f.fault = ""
	f.actions = nil
	if _, err := f.invoke("remove", "editor@demo.test", "--apply"); err != nil || !slices.Equal(f.actions, []string{"revoke"}) {
		t.Fatal("failed to finish interrupted removal")
	}
	for _, history := range []string{"invited", "bound"} {
		f.history = history
		f.actions = nil
		if _, err := f.invoke("add", "editor@demo.test", "--apply"); err == nil || len(f.actions) > 0 {
			t.Fatal("restored existing account without acknowledgement")
		}
	}
	if _, err := f.invoke("add", "editor@demo.test", "--apply", "--restore-existing-access"); err != nil || !slices.Equal(f.actions, []string{"revoke", "import"}) {
		t.Fatal("restoration order incorrect")
	}
}
