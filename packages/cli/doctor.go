package main

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"strconv"
	"strings"
	"time"
)

// No raw command output, URLs, account identifiers or credentials in either format.
type readinessCheck struct {
	Area   string `json:"area"`
	Check  string `json:"check"`
	State  string `json:"state"`
	Advice string `json:"advice,omitempty"`
}
type readinessReport struct {
	Provider string           `json:"provider"`
	Checks   []readinessCheck `json:"checks"`
}

func (r *readinessReport) check(area, name string, ok bool, fix string) {
	status := "pass"
	if !ok {
		status = "fail"
	} else {
		fix = ""
	}
	r.Checks = append(r.Checks, readinessCheck{area, name, status, fix})
}
func (r *readinessReport) manual(area, name, fix string) {
	r.Checks = append(r.Checks, readinessCheck{area, name, "review", fix})
}
func (r readinessReport) failed() bool {
	for _, c := range r.Checks {
		if c.State == "fail" {
			return true
		}
	}
	return false
}

// Preserve the existing local doctor, including bare invocations.
func (c *cli) routeDoctor(args []string) error {
	for _, arg := range args {
		key, _, _ := strings.Cut(arg, "=")
		switch key {
		case "--provider", "--backup", "--admin", "--org", "--scope", "--account", "--subdomain", "--json":
			return c.doctor(args)
		}
	}
	return localCommand("doctor")(c, args)
}

func (c *cli) doctor(args []string) error {
	if e := uniqueLifecycleFlags(args); e != nil {
		return e
	}
	o, e := parse(args, "provider admin org scope account subdomain backup! json!")
	if e != nil || len(o.args) != 0 {
		return usageError("use nhub doctor [--provider fly|vercel|cloudflare] [--backup] [--json]")
	}
	provider := o.get("provider")
	if (provider != "" && provider != "fly" && provider != "vercel" && provider != "cloudflare") || o.has("provider") && provider == "" || o.has("org") && provider != "fly" || o.has("scope") && (provider != "vercel" && provider != "cloudflare") || (o.has("account") || o.has("subdomain")) && provider != "cloudflare" {
		return usageError("match --org to fly, --scope to vercel or cloudflare, and --account and --subdomain to cloudflare")
	}
	report := readinessReport{Provider: provider}
	report.check("deployment", "Private receipts", runtime.GOOS != "windows", "Use a supported Unix host with owner-only private files. Windows cannot verify cloud receipts.")
	ctx, cancel := context.WithTimeout(context.Background(), 2*time.Minute)
	defer cancel()
	admin := strings.TrimSpace(o.fallback("admin", os.Getenv("NHUB_ADMIN_EMAIL")))
	_, auth := githubOwner(ctx, admin)
	hint := "Use gh auth login on github.com and check gh auth status. For missing email access use gh auth refresh -h github.com -s user:email."
	if auth != nil {
		hint = auth.Error() + " " + hint
	}
	report.check("deployment", "Verified GitHub primary email", auth == nil && (!o.has("admin") || admin != ""), hint)
	if admin == "" {
		report.manual("deployment", "Browser identity", "Use the verified primary address of this gh account at both registrations and sign-ins.")
	}
	switch provider {
	case "fly":
		report.check("deployment", "Fly organization", doctorFly(ctx, o.get("org")), "Sign in with fly auth login, then pass --org with the approved slug from fly orgs list.")
		report.manual("deployment", "Fly plan", "Confirm two billable apps, regions, volumes, SSH access and the approved cost owner.")
	case "vercel", "cloudflare":
		report.check("deployment", "Supported Node", doctorNode(ctx), "Use Node 24. Wrangler requires Node 22.19 or newer on the 22 line.")
		if runtime.GOOS == "darwin" && runtime.GOARCH == "arm64" {
			node := exec.CommandContext(ctx, "node", "-p", "process.arch")
			node.Env = vercelNodeEnv()
			out, err := node.Output()
			report.check("deployment", "Native Node on Apple silicon", err == nil && strings.TrimSpace(string(out)) == "arm64", "Check command -v node and node -p process.arch. Use native Node 24 and compatible provider CLIs in this terminal.")
		}
		_, err := vcBundle(provider == "vercel")
		report.check("deployment", "Bundled runtime and migration helper", err == nil, "Use the cloud-enabled release CLI and confirm Node works from the operator account.")
		p := vercelProject{App: "nhub-" + randomFlyHex(12), Scope: o.get("scope")}
		valid := vcScope.MatchString(p.Scope)
		if provider == "vercel" {
			compatible := valid && vcCheckCLI(ctx, &p) == nil
			report.check("deployment", "Automated Blob retirement", compatible, "Use a valid --scope and set NHUB_VERCEL_CLI to the verified 54.15.1 executable. Other versions may require interactive Blob removal.")
		} else {
			report.check("deployment", "Marketplace CLI version", valid && vcCheckVersion(ctx, &p) == nil, "Use a valid --scope and set NHUB_VERCEL_CLI to the verified 54.15.1 executable.")
		}
		team := valid && p.team(ctx) == nil
		report.check("deployment", "Vercel team membership", team, "Check vercel login, vercel teams ls and --scope. Request team access from the account owner.")
		neon := false
		if team {
			raw, err := p.command(ctx, "", nil, "integration", "installations", "--format", "json")
			neon = err == nil && doctorNeon(raw, p.TeamID)
		}
		report.check("deployment", "Neon Marketplace installation", neon, "Ask the approved team owner to confirm the Neon Marketplace installation and free_v3 eligibility.")
		report.manual("deployment", "Provider limits", "Confirm free_v3 eligibility, sufficient quotas for both hosts, write permissions and cost authorization. No capacity is reserved.")
		if provider == "cloudflare" {
			q := cloudflareProject{App: p.App, AccountID: o.get("account"), Subdomain: o.get("subdomain")}
			ok := q.valid() && q.account(ctx) == nil
			report.check("deployment", "Workers account and subdomain", ok, "Check Wrangler login, --account and the existing 1–11 character --subdomain. Set NHUB_WRANGLER_CLI for custom installations.")
			report.check("deployment", "R2 and Hyperdrive inventory access", ok && q.api(ctx, "GET", "/r2/buckets?per_page=1", nil, nil) == nil && q.api(ctx, "GET", "/hyperdrive/configs?per_page=1", nil, nil) == nil, "Check private R2 and Hyperdrive access with the account owner.")
			root, err := cloudRuntimeRoot()
			if err == nil {
				_, err = cfModules(filepath.Join(root, "cloudflare-runtime"))
			}
			report.check("deployment", "Worker modules within 64 MiB uncompressed", err == nil, "Use the cloud-enabled release CLI. Check module inventory and the uncompressed Worker size.")
		}
	default:
		report.manual("deployment", "Provider checks skipped", "Run with --provider fly --org SLUG, --provider vercel --scope TEAM, or --provider cloudflare --account ID --subdomain SLUG --scope TEAM.")
	}
	if o.has("backup") {
		report.check("backup", "Scheduled backup tool platform", runtime.GOOS == "darwin" && runtime.GOARCH == "arm64", "The optional scheduled backup tools require an Apple silicon Mac. Manual exports are separate.")
		host, err := flyLocalDocker(ctx)
		report.check("backup", "Local Docker daemon", err == nil && runRecoveryDocker(ctx, host, nil, nil, "info", "--format", "{{.ServerVersion}}") == nil, "Start a local Docker daemon. Check docker context show and docker info.")
		report.check("backup", "Signed-in Codex CLI", exec.CommandContext(ctx, "codex", "login", "status").Run() == nil, "Put codex on PATH and complete codex login.")
		checkConnectors(ctx, &report)
		report.manual("backup", "Backup custody", "Verify the folder owner at enrollment. Keep the key separately and confirm retrieval. Verify an actual timed run and download.")
	} else {
		report.manual("backup", "Backup tools not checked", "Add --backup before the full recovery exercise.")
	}
	if o.has("json") {
		b, _ := json.Marshal(report)
		c.out("%s\n", b)
	} else {
		for _, v := range report.Checks {
			line := fmt.Sprintf("[%s] %s · %s", v.State, v.Area, v.Check)
			if v.Advice != "" {
				line += " — " + v.Advice
			}
			c.out("%s\n", line)
		}
	}
	if report.failed() {
		return errors.New("one or more readiness checks failed. No deployment or schedule was created")
	}
	return nil
}
func doctorNeon(raw []byte, team string) bool {
	var x struct {
		Installations []struct {
			Slug, TeamID string
			CompletedAt  int64
		}
	}
	if !vcTeamID.MatchString(team) || json.Unmarshal(raw, &x) != nil {
		return false
	}
	for _, i := range x.Installations {
		if i.Slug == "neon" && i.TeamID == team && i.CompletedAt > 0 {
			return true
		}
	}
	return false
}
func doctorFly(ctx context.Context, org string) bool {
	if !flyOrg.MatchString(org) {
		return false
	}
	path, e := exec.LookPath("flyctl")
	if e != nil {
		path, e = exec.LookPath("fly")
	}
	if e != nil {
		return false
	}
	cmd := exec.CommandContext(ctx, path, "orgs", "list", "--json")
	cmd.Env = flyEnv()
	raw, err := cmd.Output()
	if err != nil {
		return false
	}
	var orgs map[string]json.RawMessage
	if json.Unmarshal(raw, &orgs) != nil {
		return false
	}
	_, ok := orgs[org]
	return ok
}
func doctorNode(ctx context.Context) bool {
	cmd := exec.CommandContext(ctx, "node", "--version")
	cmd.Env = vercelNodeEnv()
	raw, e := cmd.Output()
	if e != nil {
		return false
	}
	v := strings.Split(strings.TrimPrefix(strings.TrimSpace(string(raw)), "v"), ".")
	if len(v) != 3 {
		return false
	}
	minor, e := strconv.Atoi(v[1])
	return e == nil && (v[0] == "24" || v[0] == "22" && minor >= 19)
}
func checkConnectors(ctx context.Context, r *readinessReport) {
	root, e := cloudRuntimeRoot()
	if e != nil {
		r.check("backup", "Connector preflight", false, "Use the cloud-enabled release CLI.")
		return
	}
	script := filepath.Join(root, "operator", "doctor.py")
	python := "python3"
	if runtime.GOOS == "darwin" {
		python = "/usr/bin/python3"
	}
	cmd := exec.CommandContext(ctx, python, "-B", script)
	cmd.WaitDelay = 2 * time.Second
	raw, err := cmd.Output()
	var result struct{ Drive, Hub bool }
	ok := e == nil && err == nil && json.Unmarshal(raw, &result) == nil
	r.check("backup", "Google Drive connector tools", ok && result.Drive, "Check Codex sign-in and enable private Drive upload, metadata, listing and download. Run from the complete kit.")
	r.check("backup", "Independent receipt service", ok && result.Hub, "Configure artifact-hub in Codex for the independent service, with get, download, publish_inline and update. Never use the Hub under test.")
}
