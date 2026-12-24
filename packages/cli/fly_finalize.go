package main

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"io"
	"os"
	"strings"
)

// One immutable checkpoint saved after activation, while discard is still
// possible. Handoff on the volume must independently match its intent.
type flyHandoff struct{ Intent, Proof, Content string }

var errHandoff = errors.New("cannot verify recovery handoff. Keep the replacement cordoned and follow RECOVERY.md")

func (c *cli) saveHandoff(ctx context.Context, m *managedFly, intent, proof string) error {
	b, err := m.ssh(ctx, flyRecoveryCommand("checkpoint"), []byte(intent+"\n"))
	h := flyHandoff{intent, proof, string(bytes.TrimSpace(b))}
	if err != nil || !recoverySHA.MatchString(h.Content) || !recoverySHA.MatchString(proof) {
		return errHandoff
	}
	path := c.recoveryPath(m) + ".handoff"
	if err = flyNewFile(path, func(w io.Writer) error { return json.NewEncoder(w).Encode(h) }); err != nil {
		return err
	}
	var saved flyHandoff
	if readPrivateReceipt(path, &saved) != nil || h != saved {
		return errHandoff
	}
	return nil
}

func (h flyHandoff) verify(ctx context.Context, m *managedFly, retry bool) (bool, error) {
	request := h.Intent
	if retry {
		request += " completing"
	}
	b, err := m.ssh(ctx, flyRecoveryCommand("handoff"), []byte(request+"\n"))
	state, content, ok := strings.Cut(strings.TrimSpace(string(b)), " ")
	if err != nil || !ok || content != h.Content || (state != "DRAINED" && state != "LIVE") {
		return false, errHandoff
	}
	return state == "DRAINED", nil
}

// Entry from an initial recovery and --finalize is identical. There is no
// setup, data import, policy reset, activation or fallback to a fresh restore.
func (c *cli) finalizeRecovery(ctx context.Context, m *managedFly, o options) (retErr error) {
	path := c.recoveryPath(m)
	var saved recoveryIntent
	var h flyHandoff
	if !m.Cordoned || m.State != "started" || readPrivateReceipt(path, &saved) != nil ||
		readPrivateReceipt(path+".handoff", &h) != nil || recoveryCommitment(saved) != h.Intent ||
		!recoverySHA.MatchString(h.Proof) || !recoverySHA.MatchString(h.Content) {
		return errHandoff
	}
	boot := path + ".boot"
	instance := saved.Target.InstanceID
	booted := false
	if _, err := os.Lstat(boot); !errors.Is(err, os.ErrNotExist) {
		if readPrivateReceipt(boot, &instance) != nil || instance == "" {
			return errHandoff
		}
		booted = true
	}
	check := func(cordoned bool) error {
		if m.refresh(ctx) != nil || m.InstanceID != instance {
			return errHandoff
		}
		current, err := reviewerRevision(ctx, m)
		want := saved
		want.Target.InstanceID = instance
		if err != nil || recoveryPin(*m, o, current, saved.Nonce) != want {
			return errHandoff
		}
		if m.Cordoned != cordoned {
			return errRecoveryRoutePending
		}
		return nil
	}
	if err := check(true); err != nil {
		return err
	}
	completing := path + ".completing"
	retry := false
	var prior flyHandoff
	if _, e := os.Lstat(completing); !errors.Is(e, os.ErrNotExist) {
		if !booted || readPrivateReceipt(completing, &prior) != nil || prior != h {
			return errHandoff
		}
		retry = true
	}
	drained, err := h.verify(ctx, m, retry)
	if err != nil {
		return err
	}
	if drained {
		if booted || check(true) != nil {
			return errHandoff
		}
		if _, err = m.run(ctx, nil, "machine", "restart", m.Machine, "--signal", "SIGTERM", "--time", "45"); err != nil {
			return err
		}
	}
	if err = m.recoveryReady(ctx, saved.Target.Digest); err != nil {
		return err
	}
	// Only an acknowledged restart in this invocation can advance the instance.
	if drained {
		instance = m.InstanceID
	}
	if err = check(true); err != nil {
		return err
	}
	if drained, err = h.verify(ctx, m, retry); err != nil || drained {
		return errHandoff
	}
	sql := flyRecoveryProofSQL
	if booted {
		// A public redirect check can leave its own abandoned login. Never
		// permit an active one. All accounts must still be signed out.
		sql = strings.Replace(sql, "NOT EXISTS (SELECT FROM public.oidc_transactions)", "NOT EXISTS (SELECT FROM public.oidc_transactions WHERE expires_at > clock_timestamp())", 1)
	}
	got, err := m.ssh(ctx, flyRecoveryCommand("proof-live"), []byte(sql))
	if err != nil || string(bytes.TrimSpace(got)) != h.Proof {
		return errRecoveryProof
	}
	if !booted {
		if err = flyNewFile(boot, func(w io.Writer) error { return json.NewEncoder(w).Encode(instance) }); err != nil {
			return err
		}
	}
	if err = check(true); err != nil {
		return err
	}
	machine := m.Machine
	if o.has("finalize") {
		defer func() {
			if retErr != nil {
				retErr = m.quarantineRecovery(machine, retErr)
			}
		}()
	}
	if _, err = m.run(ctx, nil, "machine", "uncordon", machine); err != nil {
		return err
	}
	if err = waitRecoveryRoute(ctx, false, check); err != nil {
		return err
	}
	if err = m.healthy(ctx); err != nil {
		return err
	}
	if err = check(false); err != nil {
		return err
	}
	if err = (flyPlan{app: m.App}).checkSignIn(ctx, ""); err != nil {
		return err
	}
	if err = check(false); err != nil {
		return err
	}
	if !retry {
		if err = flyNewFile(completing, func(w io.Writer) error { return json.NewEncoder(w).Encode(h) }); err != nil {
			return err
		}
	}
	if readPrivateReceipt(completing, &prior) != nil || prior != h {
		return errHandoff
	}
	b, err := m.ssh(ctx, flyRecoveryCommand("complete"), []byte(h.Intent+" completing\n"))
	if err != nil || string(bytes.TrimSpace(b)) != "DONE" {
		return errHandoff
	}
	if err = os.Remove(completing); err != nil {
		c.note("Recovery verified. Retain the local profile and review the leftover completion receipt with the coordinator.\n")
	}
	c.out("Recovered %s into %s. Database, files, GitHub redirect and renderer verified. Sign in again and review grants before sharing.\n", saved.Source, m.origin())
	return nil
}
