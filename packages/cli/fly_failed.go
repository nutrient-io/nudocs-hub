package main

import (
	"bytes"
	"context"
	"crypto/sha256"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"os"
	"path/filepath"
)

var errDiscardRecovery = errors.New("cannot prove an isolated failed restore from this archive. Keep the volume and follow RECOVERY.md")

// This intent exists before the first routing change. Only its commitment
// crosses SSH. No credentials, local paths or administrator addresses.
type recoveryIntent struct {
	Target                                 managedFly
	Origin, Source, SHA256, Secrets, Nonce string
}

func recoveryCommitment(v any) string {
	b, err := json.Marshal(v)
	if err != nil {
		return ""
	}
	return fmt.Sprintf("%x", sha256.Sum256(b))
}

func recoveryPin(m managedFly, o options, stamps map[string]string, nonce string) recoveryIntent {
	// Cordon changes the inventory timestamp. Pin it separately throughout
	// discard. The ephemeral working directory differs on every CLI invocation.
	m.Dir, m.UpdatedAt, m.Cordoned = "", "", false
	return recoveryIntent{m, m.origin(), o.get("source-app"), o.get("sha256"), recoveryCommitment(stamps), nonce}
}

func (c *cli) recoveryPath(m *managedFly) string {
	return filepath.Join(c.configDir, "deployments", m.App+".recovery."+m.Volume+".json")
}

func (c *cli) beginRecovery(m *managedFly, o options, stamps map[string]string) (string, error) {
	path := c.recoveryPath(m)
	dir := filepath.Dir(path)
	if c.configDir == "" || !flyVolumePattern.MatchString(m.Volume) || !flyMachinePattern.MatchString(m.Machine) ||
		m.InstanceID == "" || m.UpdatedAt == "" || os.MkdirAll(dir, 0700) != nil || !privateFlyDir(dir) {
		return "", errors.New("recovery requires a pinned target and private CLI settings")
	}
	pin := recoveryPin(*m, o, stamps, randomFlyHex(32))
	// A failed cordon may have left only the intent. The caller has
	// re-proved an empty, running target. Reuse only an exact match.
	var saved recoveryIntent
	if readPrivateReceipt(path, &saved) == nil {
		pin.Nonce = saved.Nonce
		if !recoverySHA.MatchString(pin.Nonce) || saved != pin {
			return "", errDiscardRecovery
		}
		return recoveryCommitment(pin), nil
	}
	err := flyNewFile(path, func(w io.Writer) error { return json.NewEncoder(w).Encode(pin) })
	if err != nil {
		return "", err
	}
	saved = recoveryIntent{}
	if readPrivateReceipt(path, &saved) != nil || saved != pin {
		return "", errDiscardRecovery
	}
	return recoveryCommitment(pin), nil
}

func (c *cli) discardFailedRecovery(ctx context.Context, op *flyRemoval) error {
	m, o := op.target, op.options
	pin := *m
	path := c.recoveryPath(m)
	var saved recoveryIntent
	if pin.State != "started" || !pin.Cordoned || pin.InstanceID == "" || pin.UpdatedAt == "" ||
		pin.Runtime != "managed-2" || pin.Revision != managedBase || !flyDigestPattern.MatchString(pin.Digest) ||
		!flyMachinePattern.MatchString(pin.Machine) || !flyVolumePattern.MatchString(pin.Volume) ||
		o.get("confirm") != pin.App || o.get("confirm-volume") != pin.Volume ||
		!privateFlyDir(filepath.Dir(path)) || readPrivateReceipt(path, &saved) != nil || !recoverySHA.MatchString(saved.Nonce) {
		return errDiscardRecovery
	}
	stamps, err := reviewerRevision(ctx, m)
	if err != nil || recoveryPin(pin, o, stamps, saved.Nonce) != saved {
		return errDiscardRecovery
	}

	key, err := readFlyKey(o.get("identity"))
	if err != nil {
		return err
	}
	archive, err := copyRecoveryArchive(m, o)
	if err != nil {
		return err
	}
	defer os.Remove(archive)
	f, err := os.Open(archive)
	if err != nil {
		return badArchive
	}
	defer f.Close()
	a, err := flyCheckArchive(f, key, nil, false)
	if err != nil || recoverySource(m, saved.Source, a) != nil {
		return errDiscardRecovery
	}

	witness, err := op.inventoryAt(ctx, false, "started", true)
	if err != nil {
		return err
	}
	check := func() error {
		if op.refresh(ctx) != nil || *m != pin {
			return errDiscardRecovery
		}
		v, err := op.inventoryAt(ctx, false, "started", true)
		if err != nil || v != witness {
			return errDiscardRecovery
		}
		return nil
	}
	inspect := func(action string) error {
		if err := check(); err != nil {
			return err
		}
		b, err := m.ssh(ctx, flyRecoveryCommand(action), []byte(recoveryCommitment(saved)+"\n"))
		if err != nil || !bytes.Equal(bytes.TrimSpace(b), []byte("ISOLATED")) {
			return errDiscardRecovery
		}
		return nil
	}
	if err := inspect("failed"); err != nil {
		return err
	}
	if err := op.callback(ctx, pin.origin()); err != nil {
		return err
	}
	if err := check(); err != nil {
		return err
	}
	if err := op.drained(ctx); err != nil {
		return err
	}
	if err := inspect("seal"); err != nil {
		return err
	}
	if err := op.drained(ctx); err != nil {
		return err
	}

	// Check the caller's copy again before each permanent deletion.
	callback := op.callback
	op.callback = func(ctx context.Context, origin string) error {
		if err := callback(ctx, origin); err != nil {
			return err
		}
		if digest, err := flyArchiveHash(o.get("backup")); err != nil || digest != saved.SHA256 {
			return errDiscardRecovery
		}
		return nil
	}
	if err := op.destroyDrained(ctx, pin, witness, pin.UpdatedAt); err != nil {
		return err
	}
	c.out("Removed failed recovery Machine %s and volume %s. The Fly app, hostname, IPs and secrets remain reserved. Keep the original archive.\n", pin.Machine, pin.Volume)
	return nil
}
