package main

import (
	"bufio"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"os"
	"path/filepath"
	"regexp"
	"slices"
	"strings"
	"time"

	"filippo.io/age"
	"github.com/gofrs/flock"
)

var flyProfileName = regexp.MustCompile("^[a-z][a-z0-9-]{0,39}$")
var badFlyProfile = errors.New("invalid or inaccessible deployment profile; use an owner-only local settings directory")

type flyProfile struct {
	Name, Org, App, Region, Machine, Volume string
	ProofDir, BackupDir, Recipient          string
}

func privateFlyDir(path string) bool {
	if !filepath.IsAbs(path) || filepath.Clean(path) != path || strings.ContainsAny(path, "\n\r\t\x00") {
		return false
	}
	s, e := os.Lstat(path)
	return e == nil && s.IsDir() && flyProfilePrivate(s)
}

func privateFlyJSON(dir, file string, dst any, strict bool) error {
	if !privateFlyDir(dir) || filepath.Base(file) != file {
		return badFlyProfile
	}
	root, e := os.OpenRoot(dir)
	if e != nil {
		return badFlyProfile
	}
	defer root.Close()
	st, e := root.Lstat(file)
	if e != nil {
		return e
	}
	if !st.Mode().IsRegular() || st.Size() > 64<<10 || !flyProfilePrivate(st) {
		return badFlyProfile
	}
	f, e := root.Open(file)
	if e != nil {
		return badFlyProfile
	}
	defer f.Close()
	same, e := f.Stat()
	if e != nil || !os.SameFile(st, same) || !flyProfilePrivate(same) {
		return badFlyProfile
	}
	dec := json.NewDecoder(io.LimitReader(f, (64<<10)+1))
	if strict {
		dec.DisallowUnknownFields()
	}
	if dec.Decode(dst) != nil || dec.Decode(new(any)) != io.EOF {
		return badFlyProfile
	}
	return nil
}

func (p flyProfile) validatePaths() error {
	if p.ProofDir != "" && !privateFlyDir(p.ProofDir) {
		return usageError("--proof-dir must be a private, existing absolute directory")
	}
	if p.Recipient != "" || p.BackupDir != "" {
		if !privateFlyDir(p.BackupDir) {
			return usageError("--backup-dir must be a private, existing absolute directory")
		}
		if _, e := age.ParseX25519Recipient(p.Recipient); e != nil {
			return usageError("use --recipient with a public age recipient and --backup-dir")
		}
	}
	return nil
}

func (p flyProfile) valid() bool {
	return flyProfileName.MatchString(p.Name) && flyName.MatchString(p.App) && flyOrg.MatchString(p.Org) && flyRegion.MatchString(p.Region) && flyMachinePattern.MatchString(p.Machine) && flyVolumePattern.MatchString(p.Volume)
}

func (c *cli) profileDir() (string, error) {
	if c.configDir == "" {
		return "", badFlyProfile
	}
	dir := filepath.Join(c.configDir, "fly-profiles")
	if err := os.MkdirAll(dir, 0700); err != nil || !privateFlyDir(dir) {
		return "", badFlyProfile
	}
	return dir, nil
}

func loadFlyProfile(dir, name string) (flyProfile, error) {
	var p flyProfile
	if !flyProfileName.MatchString(name) {
		return p, usageError("profile name must be lowercase letters, digits or hyphens, beginning with a letter (40 characters maximum)")
	}
	if err := privateFlyJSON(dir, name+".json", &p, true); err != nil || !p.valid() || p.Name != name {
		return flyProfile{}, badFlyProfile
	}
	return p, nil
}
func activeFlyProfile(dir string) (string, error) {
	var name string
	if err := privateFlyJSON(dir, "active", &name, true); errors.Is(err, os.ErrNotExist) {
		return "", nil
	} else if err != nil {
		return "", badFlyProfile
	}
	if name != "" && !flyProfileName.MatchString(name) {
		return "", badFlyProfile
	}
	return name, nil
}

func setActiveFlyProfile(dir, name string) error {
	lock := flock.New(filepath.Join(dir, "selection.lock"))
	if ok, e := lock.TryLock(); e != nil || !ok {
		return errors.New("another profile selection is in progress")
	}
	defer lock.Close()
	if _, e := activeFlyProfile(dir); e != nil {
		return e
	}
	tmp, e := os.CreateTemp(dir, ".selection-")
	if e != nil {
		return e
	}
	defer os.Remove(tmp.Name())
	if e = json.NewEncoder(tmp).Encode(name); e == nil {
		e = tmp.Sync()
	}
	if err := tmp.Close(); e == nil {
		e = err
	}
	if e != nil {
		return e
	}
	return os.Rename(tmp.Name(), filepath.Join(dir, "active"))
}

func (c *cli) saveFlyProfile(dir string, p flyProfile, m *managedFly) error {
	p.Machine, p.Volume, p.Region, p.App, p.Org = m.Machine, m.Volume, m.Region, m.App, m.Org
	if !p.valid() || !privateFlyDir(dir) {
		return badFlyProfile
	}
	if e := p.validatePaths(); e != nil {
		return e
	}
	if e := flyNewFile(filepath.Join(dir, p.Name+".json"), func(w io.Writer) error { return json.NewEncoder(w).Encode(p) }); e != nil {
		return fmt.Errorf("cannot save profile %s without overwriting an existing file: %w", p.Name, e)
	}
	c.note("Saved %s for %s/%s. Select explicitly with nhub profile use %s.\n", p.Name, p.Org, p.App, p.Name)
	return nil
}

func (c *cli) profile(args []string) error {
	o, e := parse(args, "app* org* proof-dir* backup-dir* recipient*")
	if e != nil {
		return e
	}
	for _, v := range o.flags {
		if len(v) != 1 || v[0] == "" {
			return usageError("supply each profile flag exactly once with a nonempty value")
		}
	}
	dir, e := c.profileDir()
	if e != nil {
		return e
	}
	switch {
	case slices.Equal(o.args, []string{"list"}) && len(o.flags) == 0:
		active, e := activeFlyProfile(dir)
		if e != nil {
			return e
		}
		entries, e := os.ReadDir(dir)
		if e != nil {
			return e
		}
		for _, x := range entries {
			if !strings.HasSuffix(x.Name(), ".json") {
				continue
			}
			p, e := loadFlyProfile(dir, strings.TrimSuffix(x.Name(), ".json"))
			if e != nil {
				return e
			}
			marker := " "
			if p.Name == active {
				marker = "*"
			}
			c.out("%s %s  %s/%s  %s\n", marker, p.Name, p.Org, p.App, p.Region)
		}
		if active == "" {
			c.out("No active deployment profile.\n")
		}
		return nil
	case slices.Equal(o.args, []string{"unset"}) && len(o.flags) == 0:
		if e := setActiveFlyProfile(dir, ""); e != nil {
			return e
		}
		c.out("Cleared active deployment profile. Saved deployments are unchanged.\n")
		return nil
	case len(o.args) == 2 && o.args[0] == "use" && len(o.flags) == 0:
		p, e := loadFlyProfile(dir, o.args[1])
		if e != nil {
			return e
		}
		if e = setActiveFlyProfile(dir, p.Name); e != nil {
			return e
		}
		c.out("Selected %s (%s/%s). Your Hub login is unchanged.\n", p.Name, p.Org, p.App)
		return nil
	case len(o.args) == 2 && o.args[0] == "add":
		p := flyProfile{Name: o.args[1], ProofDir: o.get("proof-dir"), BackupDir: o.get("backup-dir"), Recipient: o.get("recipient")}
		if !flyProfileName.MatchString(p.Name) || !flyName.MatchString(o.get("app")) || !flyOrg.MatchString(o.get("org")) {
			return usageError("use profile add NAME --app APP --org ORG with a lowercase profile name")
		}
		if e = p.validatePaths(); e != nil {
			return e
		}
		temp, e := os.MkdirTemp("", "nhub-enroll-")
		if e != nil {
			return e
		}
		defer os.RemoveAll(temp)
		m := &managedFly{App: o.get("app"), Org: o.get("org"), Dir: temp}
		lock, e := (flyPlan{app: m.App}).lock(c.configDir)
		if e != nil {
			return e
		}
		defer lock.Close()
		ctx, cancel := context.WithTimeout(context.Background(), 90*time.Second)
		defer cancel()
		if e = m.refresh(ctx); e != nil {
			return e
		}
		return c.saveFlyProfile(dir, p, m)
	default:
		return usageError("use profile add NAME --app APP --org ORG, profile use NAME, profile list or profile unset")
	}
}

// A partial explicit target always fails. Never fill gaps from a profile or
// select an app using the currently authenticated Hub address.
func (c *cli) resolveFlyTarget(action string, args []string, short bool) (*managedFly, []string, flyProfile, error) {
	var named string
	var rest []string
	explicit := false
	fail := func(e error) (*managedFly, []string, flyProfile, error) { return nil, nil, flyProfile{}, e }
	for i := 0; i < len(args); i++ {
		key, v, inline := strings.Cut(args[i], "=")
		switch key {
		case "--":
			return fail(usageError("unexpected end-of-options marker in Fly operation"))
		case "--profile":
			if !inline {
				i++
				if i == len(args) {
					return fail(badFlyProfile)
				}
				v = args[i]
			}
			if named != "" || !flyProfileName.MatchString(v) {
				return fail(usageError("specify exactly one valid --profile NAME"))
			}
			named = v
		default:
			if key == "--app" || key == "--org" {
				explicit = true
			}
			rest = append(rest, args[i])
		}
	}
	if explicit || (!short && named == "") {
		if named != "" {
			return fail(usageError("choose --profile or --app with --org"))
		}
		m, r, e := flyTargetFlags(rest)
		return m, r, flyProfile{}, e
	}
	dir, e := c.profileDir()
	if e != nil {
		return fail(e)
	}
	implicit := named == ""
	if implicit {
		if action == "recover" {
			return fail(usageError("recover requires an explicit replacement --profile or --app and --org"))
		}
		named, e = activeFlyProfile(dir)
		if e != nil {
			return fail(e)
		}
		if named == "" {
			return fail(usageError("select a deployment profile with nhub profile use NAME, or supply --app and --org"))
		}
	}
	p, e := loadFlyProfile(dir, named)
	if e != nil {
		return fail(e)
	}
	m := &managedFly{App: p.App, Org: p.Org, Region: p.Region, Machine: p.Machine, Volume: p.Volume}
	c.note("Target %s  %s/%s  %s  %s\n", named, p.Org, p.App, p.Machine, p.Volume)
	if implicit && action == "reviewers" && slices.Contains(rest, "--apply") {
		if !c.terminal || c.stdin == nil {
			return fail(usageError("reviewer changes require explicit --profile or --app and --org in scripts"))
		}
		c.note("Type the exact application name to change reviewers: ")
		input, err := bufio.NewReader(c.stdin).ReadString('\n')
		if err != nil || strings.TrimSpace(input) != m.App {
			return fail(errors.New("reviewer change cancelled"))
		}
	}
	if action == "backup" && p.BackupDir != "" {
		if e = p.validatePaths(); e != nil {
			return fail(e)
		}
		has := func(flag string) bool {
			for _, a := range rest {
				if a == flag || strings.HasPrefix(a, flag+"=") {
					return true
				}
			}
			return false
		}
		if !has("--out") {
			rest = append(rest, "--out", filepath.Join(p.BackupDir, p.App+"-"+time.Now().UTC().Format("20060102T150405Z")+"-"+randomFlyHex(6)+".age"))
		}
		if !has("--recipient") {
			rest = append(rest, "--recipient", p.Recipient)
		}
	}
	return m, rest, p, nil
}
