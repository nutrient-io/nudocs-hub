package main

import (
	"archive/tar"
	"bufio"
	"context"
	"crypto/sha256"
	_ "embed"
	"encoding/base64"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"os"
	"path/filepath"
	"regexp"
	"strings"
	"time"

	"filippo.io/age"
)

//go:embed fly_backup.sh
var flyExportTemplate string

type flyArchive struct {
	Format                           int
	App, Org, Machine, Volume, Image string
	Digest                           string
	Cordoned                         bool
	Created                          time.Time
	Manifest                         string `json:"-"`
}

// Install only complete output. Linking a same-directory, mode-0600 temporary
// file fails if a previous backup, private key or symlink owns the destination.
func flyNewFile(path string, write func(io.Writer) error) error {
	if _, err := os.Lstat(path); !errors.Is(err, os.ErrNotExist) {
		return errors.New("choose a new output file")
	}
	f, err := os.CreateTemp(filepath.Dir(path), ".nhub-*")
	if err != nil {
		return errors.New("cannot create private file in output directory")
	}
	defer os.Remove(f.Name())
	defer f.Close()
	if err := write(f); err != nil {
		return err
	}
	if f.Sync() != nil || f.Close() != nil || os.Link(f.Name(), path) != nil {
		return errors.New("could not install output without overwriting")
	}
	return nil
}

func (c *cli) flyBackupKey(args []string) error {
	o, err := parse(args, "out")
	if err != nil || len(o.args) > 0 || o.get("out") == "" || o.get("out") == "-" {
		return usageError("fly backup-key --out NEW_PRIVATE_KEY_FILE")
	}
	key, err := age.GenerateX25519Identity()
	if err != nil {
		return errors.New("could not generate backup key")
	}
	err = flyNewFile(o.get("out"), func(w io.Writer) error {
		_, err := fmt.Fprintln(w, key.String())
		return err
	})
	if err == nil {
		c.out("%s\n", key.Recipient().String())
	}
	return err
}

func (c *cli) flyBackup(ctx context.Context, m *managedFly, args []string) error {
	o, err := parse(args, "out recipient")
	if err != nil || len(o.args) > 0 || o.get("out") == "" || o.get("out") == "-" {
		return usageError("fly backup --out NEW_FILE.age --recipient age1…")
	}
	recipient, err := age.ParseX25519Recipient(o.get("recipient"))
	if err != nil {
		return usageError("supply the public age recipient from fly backup-key")
	}
	if err = probeFlyOutput(filepath.Dir(o.get("out"))); err != nil {
		return err
	}
	if err = m.refresh(ctx); err != nil {
		return err
	}
	instance := m.InstanceID
	meta := flyArchive{2, m.App, m.Org, m.Machine, m.Volume, m.Image, m.Digest, m.Cordoned, time.Now().UTC(), ""}
	if c.configDir == "" {
		return errors.New("a private profile is required to store a backup receipt")
	}
	// This live check is advisory. Only rehearsal proves eligibility of the
	// exported snapshot. Always allow an encrypted export for local recovery.
	ownerReady := m.backupOwnerReady(ctx) == nil
	if !ownerReady {
		c.note("Warning: owner eligibility unconfirmed. Hosted recovery may refuse this backup. Verify GitHub sign-in, export again and rehearse recovery.\n")
	}
	hash := sha256.New()
	c.note("Exporting an encrypted database and file backup. Writes may wait during export.\n")
	err = flyNewFile(o.get("out"), func(w io.Writer) error {
		encrypted, err := age.Encrypt(io.MultiWriter(w, hash), recipient)
		if err != nil {
			return errors.New("could not initialize age encryption")
		}
		if json.NewEncoder(encrypted).Encode(meta) != nil {
			return errors.New("could not write backup header")
		}
		script := base64.StdEncoding.EncodeToString([]byte(makeFlyExport(m.Cordoned)))
		cmd := "bash -o pipefail -c 'echo " + script + " | base64 -d | env -i PATH=/usr/lib/postgresql/15/bin:/usr/bin:/bin LANG=C.UTF-8 timeout 540 bash'"
		if err := validatedFlyStream(encrypted, func(dst io.Writer) error { return m.sshStream(ctx, cmd, dst) }); err != nil {
			return err
		}
		if err := encrypted.Close(); err != nil {
			return errors.New("could not finalize encrypted archive")
		}
		if m.refresh(ctx) != nil || !meta.matches(m) || m.InstanceID != instance {
			return errors.New("deployment identity changed during export")
		}
		return c.saveExportPin(meta, hex.EncodeToString(hash.Sum(nil)), ownerReady)
	})
	if err == nil {
		c.out("Encrypted backup saved with a trusted local receipt. SHA-256 %s\n", hex.EncodeToString(hash.Sum(nil)))
		c.note("Transfer integrity checked. Rehearse recovery separately with nhub fly restore.\n")
	}
	return err
}

func (a flyArchive) matches(m *managedFly) bool {
	return a.App == m.App && a.Org == m.Org && a.Machine == m.Machine && a.Volume == m.Volume && a.Cordoned == m.Cordoned && flyDigestPattern.MatchString(a.Digest) && a.Digest == m.Digest
}

var badArchive = errors.New("invalid or incomplete Hub backup, incorrect key or integrity failure")
var flyBlobPath = regexp.MustCompile("^[a-zA-Z0-9][a-zA-Z0-9_-]{0,127}/sha256/[0-9a-f]{2}/[0-9a-f]{2}/[0-9a-f]{64}$")

// The SSH transport uses a single base64 line per binary section. Never allocate
// the whole line or hand a decoder the first bytes of the following section.
type flySection struct {
	r    *bufio.Reader
	done bool
}

func (s *flySection) Read(p []byte) (int, error) {
	if s.done {
		return 0, io.EOF
	}
	if len(p) == 0 {
		return 0, nil
	}
	if _, err := s.r.Peek(1); err != nil {
		return 0, io.ErrUnexpectedEOF
	}
	data, _ := s.r.Peek(min(len(p), s.r.Buffered()))
	n := len(data)
	for i, b := range data {
		if b == '\n' {
			n = i
			s.done = true
			break
		}
	}
	copy(p, data[:n])
	s.r.Discard(n)
	if s.done {
		s.r.Discard(1)
		if n == 0 {
			return 0, io.EOF
		}
	}
	return n, nil
}

func flyPart(r *bufio.Reader) io.Reader {
	return base64.NewDecoder(base64.StdEncoding.Strict(), &flySection{r: r})
}

func flyLine(r *bufio.Reader) (string, error) {
	line, err := r.ReadSlice('\n')
	if err != nil {
		return "", badArchive
	}
	return strings.TrimSuffix(string(line), "\n"), nil
}

// Rebuild the tar stream. Never extract arbitrary paths, links, permissions,
// extended attributes, devices or ownership supplied by a backup.
func flyCheckedTar(src io.Reader, dst io.Writer) (int, error) {
	return flyInventoryTar(src, dst, nil)
}

type flyTarCounter struct {
	io.Reader
	n int64
}

func (c *flyTarCounter) Read(p []byte) (int, error) {
	n, err := c.Reader.Read(p)
	c.n += int64(n)
	return n, err
}

func flyInventoryTar(src io.Reader, dst io.Writer, inventory *flyBlobSummary) (int, error) {
	stream := &flyTarCounter{Reader: src}
	r, w := tar.NewReader(stream), tar.NewWriter(dst)
	summary := sha256.New()
	count, last := 0, ""
	for {
		end := (stream.n + 511) / 512 * 512
		h, err := r.Next()
		if err == io.EOF {
			// archive/tar also accepts EOF without a footer. Both producers
			// always emit the two zero blocks, even for an empty inventory.
			if stream.n != end+1024 {
				return 0, badArchive
			}
			break
		}
		if err != nil || h.Typeflag != tar.TypeReg || !flyBlobPath.MatchString(h.Name) || h.Name <= last {
			return 0, badArchive
		}
		last = h.Name
		if w.WriteHeader(&tar.Header{Name: h.Name, Mode: 0600, Size: h.Size}) != nil {
			return 0, badArchive
		}
		sum := sha256.New()
		if _, err := io.Copy(io.MultiWriter(w, sum), r); err != nil {
			return 0, badArchive
		}
		digest := hex.EncodeToString(sum.Sum(nil))
		if !strings.HasSuffix(h.Name, "/sha256/"+digest[:2]+"/"+digest[2:4]+"/"+digest) {
			return 0, badArchive
		}
		if inventory != nil {
			fmt.Fprintf(summary, "%s|%d|%s\n", h.Name, h.Size, digest)
			inventory.Bytes += h.Size
		}
		count++
	}
	// GNU tar pads its final record with zeros.
	var pad [1024]byte
	for {
		n, err := stream.Read(pad[:])
		for _, b := range pad[:n] {
			if b != 0 {
				return 0, badArchive
			}
		}
		if err == io.EOF {
			break
		}
		if err != nil {
			return 0, badArchive
		}
	}
	if stream.n%512 != 0 {
		return 0, badArchive
	}
	if inventory != nil {
		inventory.Files = count
		inventory.Digest = hex.EncodeToString(summary.Sum(nil))
	}
	return count, w.Close()
}

func flyOpenArchive(f *os.File, k *age.X25519Identity) (flyArchive, *bufio.Reader, error) {
	var meta flyArchive
	if _, err := f.Seek(0, 0); err != nil {
		return meta, nil, badArchive
	}
	clear, err := age.Decrypt(f, k)
	if err != nil {
		return meta, nil, badArchive
	}
	r := bufio.NewReaderSize(clear, 65536)
	header, err := flyLine(r)
	if err != nil || json.Unmarshal([]byte(header), &meta) != nil || (meta.Format != 1 && meta.Format != 2) || !flyName.MatchString(meta.App) || !flyOrg.MatchString(meta.Org) || meta.Machine == "" || meta.Volume == "" || meta.Created.IsZero() {
		return meta, nil, badArchive
	}
	if v, err := flyLine(r); err != nil || v != fmt.Sprintf("NHUB%d", meta.Format) {
		return meta, nil, badArchive
	}
	if meta.Format == 2 {
		meta.Manifest, err = readManifest(r)
		if err != nil {
			return meta, nil, err
		}
	}
	return meta, r, nil
}

func flyEnd(r *bufio.Reader) error {
	if s, e := flyLine(r); e != nil || s != "END" {
		return badArchive
	}
	if _, e := r.ReadByte(); e != io.EOF {
		return badArchive
	}
	return nil
}

// Verify encrypted stream integrity before running any database commands.
// Sender trust comes separately from the independent digest used for recovery.
func flyCheckArchive(f *os.File, k *age.X25519Identity, m *managedFly, retired bool) (flyArchive, error) {
	a, r, err := flyOpenArchive(f, k)
	if err != nil {
		return a, err
	}
	if m != nil {
		if a.Format != 2 {
			return a, errors.New("a verified v2 archive is required for deployment changes")
		}
		age := time.Since(a.Created)
		if !a.matches(m) || age < 0 || (!retired && age > 30*time.Minute) {
			return a, errors.New("backup does not match this exact deployment, image, state or allowed age")
		}
	}
	return a, validateFlyPayload(a, r)
}
