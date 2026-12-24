package main

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"os"
	"os/exec"
	"os/signal"
	"regexp"
	"slices"
	"strings"
	"time"
)

type managedFly struct {
	Runtime                                                                             string
	Revision                                                                            string
	App, Org, Machine, Volume, Region, Image, Digest, Dir, State, InstanceID, UpdatedAt string
	SizeGB, Retention                                                                   int
	Cordoned, Scheduled                                                                 bool
}

type flyMachineRecord struct {
	ID, State, Region string
	InstanceID        string `json:"instance_id"`
	UpdatedAt         string `json:"updated_at"`
	Cordoned          *bool
	ImageRef          struct {
		Registry, Repository, Digest string
		Labels                       map[string]string
	} `json:"image_ref"`
	Config struct {
		Env    map[string]string
		Image  string
		Mounts []struct {
			Volume, Name, Path string
			Encrypted          bool
			Size               int `json:"size_gb"`
		}
		Services []struct {
			Port int `json:"internal_port"`
		}
	}
}
type flyAppRecord struct {
	Name, Hostname, Network string
	Organization            struct{ Slug string }
}
type flyVolumeRecord struct {
	ID, Name, Region, State string
	Attached                string `json:"attached_machine_id"`
	Size                    int    `json:"size_gb"`
	Encrypted               bool
	Scheduled               bool `json:"auto_backup_enabled"`
	Retention               int  `json:"snapshot_retention"`
}

func (m *managedFly) origin() string { return "https://" + m.App + ".fly.dev" }

// Fly Proxy can stop an idle machine even while SSH or a remote build is
// active. Keep the public health route warm only during an active operation.
// Never use this for retirement or a cordoned machine.
func (m *managedFly) keepWarm(ctx context.Context) func() {
	ctx, cancel := context.WithCancel(ctx)
	address := m.origin() + "/healthz"
	done := make(chan struct{})
	go func() {
		defer close(done)
		t := time.NewTicker(20 * time.Second)
		defer t.Stop()
		for {
			select {
			case <-ctx.Done():
				return
			case <-t.C:
				_, _, _ = flyRead(ctx, address)
			}
		}
	}()
	return func() { cancel(); <-done }
}

var flyMachinePattern = regexp.MustCompile("^[a-z0-9]{10,24}$")
var flyVolumePattern = regexp.MustCompile("^vol_[a-z0-9]{10,32}$")
var flyDigestPattern = regexp.MustCompile("^sha256:[0-9a-f]{64}$")

func (m *managedFly) command(ctx context.Context, input []byte, out io.Writer, args ...string) error {
	path, err := exec.LookPath("flyctl")
	if err != nil {
		path, err = exec.LookPath("fly")
	}
	if err != nil {
		return errors.New("install and sign into flyctl")
	}
	if !flyName.MatchString(m.App) || !flyOrg.MatchString(m.Org) || m.Dir == "" || len(args) == 0 {
		return errors.New("invalid Fly target or directory")
	}
	cmd := exec.CommandContext(ctx, path, append(args, "-a", m.App)...)
	cmd.Dir = m.Dir
	cmd.Env = flyEnv()
	if len(input) > 0 {
		cmd.Stdin = bytes.NewReader(input)
	}
	cmd.Stdout = out
	var diag bytes.Buffer
	cmd.Stderr = &diag
	cmd.WaitDelay = 5 * time.Second
	if err = cmd.Run(); err != nil {
		if args[0] == "ssh" {
			// Only diagnostic categories, never the raw error (can contain credentials).
			for _, category := range []string{"permission denied", "timed out", "unexpected eof", "connection reset", "failed to connect", "not a tty", "command not found", "ambiguous", "not found", "broken pipe", "invalid", "connection refused", "no such", "exit status", "is not running", "busy", "required", "dial tcp", "context canceled", "lock timeout", "not authorized", "not authenticated", "authentication"} {
				if strings.Contains(strings.ToLower(diag.String()), category) {
					return fmt.Errorf("SSH command on %s failed (%s, %w)", m.App, category, err)
				}
			}
			return fmt.Errorf("SSH command failed on %s (%w)", m.App, err)
		}
		if ctx.Err() != nil {
			return ctx.Err()
		}
		return fmt.Errorf("fly %s failed on %s (%w)", args[0], m.App, err)
	}
	return nil
}
func (m *managedFly) run(ctx context.Context, input []byte, args ...string) ([]byte, error) {
	var buf bytes.Buffer
	err := m.command(ctx, input, &buf, args...)
	if err != nil {
		return nil, err
	}
	return buf.Bytes(), nil
}
func (m *managedFly) ssh(ctx context.Context, command string, input []byte) ([]byte, error) {
	return m.run(ctx, input, "ssh", "console", "-q", "--machine", m.Machine, "--pty=false", "-C", command)
}
func (m *managedFly) sshStream(ctx context.Context, command string, output io.Writer) error {
	return m.command(ctx, nil, output, "ssh", "console", "-q", "--machine", m.Machine, "--pty=false", "-C", command)
}
func (m *managedFly) read(ctx context.Context, v any, args ...string) error {
	b, e := m.run(ctx, nil, append(args, "--json")...)
	if e != nil {
		return e
	}
	if json.Unmarshal(b, v) != nil {
		return errors.New("unexpected Fly inventory response")
	}
	return nil
}
func (m *managedFly) checkTarget(info flyAppRecord, machines []flyMachineRecord, volumes []flyVolumeRecord) error {
	return m.checkInventory(info, machines, volumes, false)
}

var errFlyStopping = errors.New("machine is stopping. Wait for a stable state")

func (m *managedFly) checkInventory(info flyAppRecord, machines []flyMachineRecord, volumes []flyVolumeRecord, fresh bool) error {
	if !flyName.MatchString(m.App) || !flyOrg.MatchString(m.Org) || info.Name != m.App || info.Hostname != m.App+".fly.dev" || info.Network != m.App || info.Organization.Slug != m.Org {
		return errors.New("wrong organization, app, hostname or private network")
	}
	if len(machines) != 1 || len(volumes) != 1 {
		return errors.New("expected exactly one Hub machine and one volume; review Fly inventory")
	}
	x, v := machines[0], volumes[0]
	if !flyMachinePattern.MatchString(x.ID) || x.InstanceID == "" || x.UpdatedAt == "" || x.Cordoned == nil || !flyRegion.MatchString(x.Region) ||
		(x.State != "started" && x.State != "stopping" && x.State != "stopped" && !(fresh && x.State == "created")) {
		return errors.New("machine missing identity or transitioning; wait for a stable state")
	}
	if m.Machine != "" && (x.ID != m.Machine || v.ID != m.Volume || x.Region != m.Region) {
		return errors.New("machine, volume or region changed during operation")
	}
	for k, want := range map[string]string{"APP_ORIGIN": m.origin(), "AUTH_MODE": "oidc", "OIDC_PROVIDER": "github", "MANAGED_FLY_RENDERER": "1", "ALLOW_DIRECT_FLY_ORIGIN": "1", "CONTENT_ORIGIN_TEMPLATE": "https://{label}.avelyn.app"} {
		if x.Config.Env[k] != want {
			return fmt.Errorf("unexpected managed configuration: %s", k)
		}
	}
	if x.ImageRef.Registry != "registry.fly.io" || x.ImageRef.Repository != m.App || !flyDigestPattern.MatchString(x.ImageRef.Digest) || (!strings.HasPrefix(x.Config.Image, "registry.fly.io/"+m.App+":") && x.Config.Image != "registry.fly.io/"+m.App+"@"+x.ImageRef.Digest) {
		return errors.New("unrecognized registry image or digest")
	}
	if len(x.Config.Services) != 1 || x.Config.Services[0].Port != 8080 {
		return errors.New("unexpected Fly service")
	}
	if len(x.Config.Mounts) != 1 || v.Region != x.Region || !v.Encrypted || v.Name != "hubdata" || v.Attached != x.ID || v.State != "created" || v.Size < 1 || !flyVolumePattern.MatchString(v.ID) {
		return errors.New("volume is missing, unattached, unencrypted or unexpected")
	}
	mount := x.Config.Mounts[0]
	if !mount.Encrypted || mount.Name != v.Name || mount.Volume != v.ID || mount.Path != "/data" || mount.Size != v.Size {
		return errors.New("unexpected data mount")
	}
	m.Revision = x.ImageRef.Labels["org.opencontainers.image.revision"]
	m.Runtime = x.ImageRef.Labels["io.nudocs.hub.fly-runtime"]
	m.Machine, m.Volume, m.Region = x.ID, v.ID, x.Region
	m.Image, m.Digest, m.State = x.Config.Image, x.ImageRef.Digest, x.State
	m.Cordoned, m.InstanceID, m.UpdatedAt = *x.Cordoned, x.InstanceID, x.UpdatedAt
	m.SizeGB, m.Retention, m.Scheduled = v.Size, v.Retention, v.Scheduled
	if x.State == "stopping" {
		return errFlyStopping
	}
	return nil
}
func (m *managedFly) refresh(ctx context.Context) error {
	return m.inventory(ctx, false)
}
func (m *managedFly) inventory(ctx context.Context, fresh bool) error {
	var info flyAppRecord
	var machines []flyMachineRecord
	var volumes []flyVolumeRecord
	if e := m.read(ctx, &info, "status"); e != nil {
		return e
	}
	if info.Organization.Slug != m.Org || info.Name != m.App || info.Network != m.App {
		return errors.New("refusing a different Fly app, network or organization")
	}
	if e := m.read(ctx, &machines, "machines", "list"); e != nil {
		return e
	}
	if e := m.read(ctx, &volumes, "volumes", "list"); e != nil {
		return e
	}
	return m.checkInventory(info, machines, volumes, fresh)
}
func (m *managedFly) healthy(ctx context.Context) error {
	if m.Cordoned {
		return errors.New("machine is cordoned; refusing to wake a retired or maintenance target")
	}
	ctx, cancel := context.WithTimeout(ctx, 100*time.Second)
	defer cancel()
	for i := 0; i < 25; i++ {
		r, b, e := flyRead(ctx, m.origin()+"/healthz")
		var h struct{ OK bool }
		if e == nil && r.StatusCode == 200 && json.Unmarshal(b, &h) == nil && h.OK {
			if err := m.refresh(ctx); err == nil && m.State == "started" && !m.Cordoned {
				return nil
			}
		}
		select {
		case <-ctx.Done():
			return ctx.Err()
		case <-time.After(2 * time.Second):
		}
	}
	return errors.New("Hub database readiness check failed")
}
func (m *managedFly) snapshot(ctx context.Context) (string, error) {
	if err := m.refresh(ctx); err != nil {
		return "", err
	}
	// flyctl 0.5.33 prints a scheduling message even with --json. Compare
	// volume inventories and refuse attribution if more than one ID appears.
	var before []struct{ ID string }
	if err := m.read(ctx, &before, "volumes", "snapshots", "list", m.Volume); err != nil {
		return "", err
	}
	if before == nil {
		return "", errors.New("missing snapshot inventory")
	}
	known := map[string]bool{}
	for _, row := range before {
		known[row.ID] = true
	}
	if _, err := m.run(ctx, nil, "volumes", "snapshots", "create", m.Volume); err != nil {
		return "", err
	}
	id := ""
	for i := 0; i < 40; i++ {
		var rows []struct{ ID, Status string }
		if err := m.read(ctx, &rows, "volumes", "snapshots", "list", m.Volume); err != nil {
			return "", err
		}
		for _, s := range rows {
			if known[s.ID] {
				continue
			}
			if !regexp.MustCompile("^vs_[a-zA-Z0-9]+$").MatchString(s.ID) || id != "" && id != s.ID {
				return "", errors.New("ambiguous snapshot result")
			}
			id = s.ID
		}
		for _, s := range rows {
			if id != "" && s.ID == id {
				switch strings.ToLower(s.Status) {
				case "created", "complete", "completed":
					return s.ID, nil
				case "failed", "error":
					return "", errors.New("snapshot failed")
				}
			}
		}
		select {
		case <-ctx.Done():
			return "", ctx.Err()
		case <-time.After(4 * time.Second):
		}
	}
	return "", errors.New("snapshot did not complete in time")
}

func flyTargetFlags(args []string) (*managedFly, []string, error) {
	m := &managedFly{}
	var rest []string
	for i := 0; i < len(args); i++ {
		key, v, has := strings.Cut(args[i], "=")
		if key != "--app" && key != "--org" {
			rest = append(rest, args[i])
			continue
		}
		if !has {
			i++
			if i == len(args) {
				return nil, nil, usageError("missing target value")
			}
			v = args[i]
		}
		dest := &m.App
		if key == "--org" {
			dest = &m.Org
		}
		if *dest != "" || v == "" {
			return nil, nil, usageError("missing or duplicate Fly target flag")
		}
		*dest = v
	}
	if !flyName.MatchString(m.App) || !flyOrg.MatchString(m.Org) {
		return nil, nil, usageError("specify --app nhub-<24 hex digits> and --org SLUG")
	}
	return m, rest, nil
}
func isFlyShortcut(name string) bool {
	switch name {
	case "status", "reviewers", "backup", "recover", "upgrade", "rollback", "remove":
		return true
	}
	return false
}
func (c *cli) fly(args []string) error {
	return c.flyDispatch(args, false)
}
func (c *cli) flyDispatch(args []string, short bool) error {
	if len(args) == 0 {
		return usageError("usage: nhub fly <status|reviewers|backup-key|backup|restore|recover|upgrade|rollback|remove>")
	}
	parent, stop := signal.NotifyContext(context.Background(), os.Interrupt)
	defer stop()
	budget := 15 * time.Minute
	if args[0] == "recover" || args[0] == "remove" {
		budget = 30 * time.Minute
	}
	ctx, cancel := context.WithTimeout(parent, budget)
	defer cancel()
	action := args[0]
	if action == "backup" && len(args) >= 2 && args[1] == "verify" {
		for _, arg := range args[2:] {
			if arg == "--keep" || strings.HasPrefix(arg, "--keep=") {
				return usageError("backup verify cannot retain a decrypted copy; use fly restore --keep")
			}
		}
		return c.flyRestore(ctx, args[2:])
	}
	switch action {
	case "backup-key":
		return c.flyBackupKey(args[1:])
	case "restore":
		return c.flyRestore(ctx, args[1:])
	case "status", "reviewers", "backup", "recover", "upgrade", "rollback", "remove":
	default:
		return usageError("unknown Fly operation")
	}
	if action == "remove" && slices.Contains(args[1:], "--discard-setup") {
		if e := uniqueLifecycleFlags(args[1:]); e != nil {
			return e
		}
		o, e := parse(args[1:], "discard-setup! app org confirm confirm-volume oauth-retired")
		if e != nil || len(o.args) != 0 || len(o.flags) != 6 || !o.has("discard-setup") || !flyName.MatchString(o.get("app")) || !flyOrg.MatchString(o.get("org")) || o.get("confirm") != o.get("app") || !flyVolumePattern.MatchString(o.get("confirm-volume")) || o.get("oauth-retired") != "https://"+o.get("app")+".fly.dev/auth/callback" {
			return usageError("discard setup requires an exact --app, --org, --confirm, --confirm-volume and --oauth-retired")
		}
		return c.discardSetup(ctx, o)
	}
	m, rest, profile, err := c.resolveFlyTarget(action, args[1:], short)
	if err != nil {
		return err
	}
	lock, err := (flyPlan{app: m.App}).lock(c.configDir)
	if err != nil {
		return err
	}
	defer lock.Close()
	m.Dir, err = os.MkdirTemp("", "nhub-fly-op-")
	if err != nil {
		return err
	}
	defer os.RemoveAll(m.Dir)
	if action == "remove" && slices.Contains(rest, "--resume-discard") {
		return c.resumeDiscard(ctx, m, rest)
	}
	if action == "remove" && slices.Contains(rest, "--resume") {
		return c.flyResumeRemoval(ctx, m, rest)
	}
	if err = m.refresh(ctx); err != nil {
		return err
	}
	switch action {
	case "status":
		if short && !slices.Contains(rest, "--check") {
			rest = append(rest, "--check")
		}
		o, e := parse(rest, "check! require-owner! require-headroom! require-backup!")
		if e != nil || len(o.args) != 0 || (o.has("require-owner") || o.has("require-headroom") || o.has("require-backup")) && !o.has("check") {
			return usageError("use fly status --app NAME --org SLUG [--check [--require-owner] [--require-headroom] [--require-backup]]")
		}
		if o.has("check") {
			var readiness error
			if short || o.has("require-backup") {
				c.out("Hub %s/%s · %s\n", m.Org, m.App, m.Region)
				if !c.flyProofStatus(profile, time.Now()) && o.has("require-backup") {
					readiness = errors.New("no current verified off-device backup in this profile")
				}
			}
			if e = m.healthy(ctx); e != nil {
				return e
			}
			policyErr := m.checkDatabasePolicy(ctx, true, o.has("require-headroom"))
			readiness = errors.Join(readiness, policyErr)
			if o.has("require-owner") {
				if e = m.backupOwnerReady(ctx); e != nil {
					return e
				}
				c.out("A signed-in GitHub owner is bound to this installation.\n")
			}
			if e = (flyPlan{app: m.App}).checkSignIn(ctx, ""); e != nil {
				return e
			}
			if policyErr == nil {
				c.out("Database ready. ")
			}
			c.out("Anonymous access refused. GitHub redirect and both rendering modes verified.\n")
			if !m.Scheduled || m.Retention < 1 {
				return errors.New("automatic Fly snapshots unavailable")
			}
			if short {
				if err := c.flyStatusDetails(ctx, m); err != nil {
					return errors.Join(readiness, err)
				}
			}
			if readiness != nil {
				return readiness
			}
		}
		c.out("%s  %s  %s  %s  cordoned=%t\nMachine %s  encrypted volume %s (%d GB)  automatic snapshots=%t  retention=%d days\nImage %s\n", m.origin(), m.Org, m.Region, m.State, m.Cordoned, m.Machine, m.Volume, m.SizeGB, m.Scheduled, m.Retention, m.Digest)
		return nil
	case "reviewers":
		return c.flyReviewers(ctx, m, rest)
	case "recover":
		return c.flyRecover(ctx, m, rest)
	case "backup":
		if err = m.healthy(ctx); err != nil {
			return err
		}
		defer m.keepWarm(ctx)()
		if err := c.flyBackup(ctx, m, rest); err != nil {
			return err
		}
		if short {
			if o, e := parse(rest, "out recipient"); e == nil {
				c.out("Archive %q\n", o.get("out"))
			}
		}
		return nil
	case "upgrade", "rollback":
		return c.flyUpgrade(ctx, m, action, rest)
	case "remove":
		return c.flyRemove(ctx, m, rest)
	}
	return usageError("unknown Fly operation")
}
