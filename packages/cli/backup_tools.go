package main

import (
	"embed"
	"errors"
	"io"
	"os"
	"path/filepath"
	"runtime"
)

//go:embed DEPLOY.md FLY.md FLY-TRIAL.md VERCEL.md CLOUDFLARE.md GITHUB-RECOVERY.md RECOVERY.md operator/README.md flyassets/overlay.json flyassets/apply-overlay.mjs
var operatorGuides embed.FS

// Materialize a self-contained copy for a local scheduler. Work only inside
// a new private tree. Incomplete exports cannot be reused for enrollment.
func (c *cli) backupTools(args []string) error {
	o, e := parse(args, "out")
	dir := o.get("out")
	if e != nil || len(o.args) != 0 || !filepath.IsAbs(dir) || filepath.Clean(dir) != dir || uniqueLifecycleFlags(args) != nil {
		return usageError("use nhub backup-tools --out /absolute/new-directory")
	}
	if runtime.GOOS != "darwin" || runtime.GOARCH != "arm64" {
		return errors.New("scheduled backup tools require an Apple silicon Mac. Manual provider backups are separate")
	}
	root, e := cloudRuntimeRoot()
	if e != nil {
		return e
	}
	exe, e := os.Executable()
	if e != nil {
		return e
	}
	if err := exportBackupTools(dir, root, exe); err != nil {
		return err
	}
	c.out("Created private backup tools. See DEPLOY.md for enrollment. No credentials copied and no schedule created.\n")
	return nil
}

func exportBackupTools(dir, root, exe string) error {
	if !privateFlyDir(filepath.Dir(dir)) {
		return errors.New("choose a new folder inside an owner-only directory")
	}
	if err := os.Mkdir(dir, 0700); err != nil {
		return err
	}
	if err := os.CopyFS(dir, operatorGuides); err != nil {
		return err
	}
	for _, name := range []string{"bin", "bin/vercel-runtime", "fixtures"} {
		if err := os.Mkdir(filepath.Join(dir, name), 0700); err != nil {
			return err
		}
	}
	for _, name := range []string{"runner.py", "drive.py", "enroll.py", "receipt.py", "fixture.py", "doctor.py", "checklist.py"} {
		if err := copyBackupTool(filepath.Join(root, "operator", name), filepath.Join(dir, "operator", name)); err != nil {
			return err
		}
	}
	for _, name := range []string{"v1.html", "v2.html"} {
		if err := copyBackupTool(filepath.Join(root, "fixtures", name), filepath.Join(dir, "fixtures", name)); err != nil {
			return err
		}
	}
	if err := copyBackupTool(filepath.Join(root, "vercel-runtime", "helper.cjs"), filepath.Join(dir, "bin/vercel-runtime/helper.cjs")); err != nil {
		return err
	}
	dst := filepath.Join(dir, "bin/nhub")
	if err := copyBackupTool(exe, dst); err != nil {
		return err
	}
	return os.Chmod(dst, 0700)
}

func copyBackupTool(src, dst string) error {
	in, err := os.Open(src)
	if err != nil {
		return err
	}
	defer in.Close()
	return flyNewFile(dst, func(out io.Writer) error {
		n, err := io.Copy(out, in)
		if err == nil && n == 0 {
			return errors.New("empty backup component")
		}
		return err
	})
}
