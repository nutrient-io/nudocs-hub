package main

import (
	"bytes"
	"context"
	"errors"
	"fmt"
	"io"
)

func (m *managedFly) inspectDiscard(ctx context.Context, drained bool) error {
	action := "discard"
	if drained {
		action = "discard-drained"
	}
	b, err := m.ssh(ctx, flyRecoveryCommand(action), nil)
	if err != nil || !bytes.Equal(bytes.TrimSpace(b), []byte("EMPTY")) {
		return errors.New("cannot prove an unused target. Preserve storage and inspect accounts, content, schema, recovery state and files")
	}
	return nil
}

// Before a stopped receipt exists, never infer emptiness from a failed attempt.
func (op *flyRemoval) discardEmpty(ctx context.Context, inspect func(context.Context, bool) error) error {
	m := op.target
	pin := *m
	if pin.State != "started" || pin.Cordoned || pin.InstanceID == "" || pin.UpdatedAt == "" ||
		pin.Runtime != "managed-2" || pin.Revision != managedBase || !flyDigestPattern.MatchString(pin.Digest) ||
		!flyMachinePattern.MatchString(pin.Machine) || !flyVolumePattern.MatchString(pin.Volume) ||
		op.options.get("confirm") != pin.App || op.options.get("confirm-volume") != pin.Volume {
		return errors.New("discard requires the exact running, routable managed replacement. Check status before proceeding")
	}
	witness, err := op.inventoryAt(ctx, false, "started", false)
	if err != nil {
		return err
	}
	drift := errors.New("target or storage changed during discard. Inspect the Machine and retain the volume")
	check := func(state string, cordoned bool) error {
		if err := op.refresh(ctx); err != nil {
			return err
		}
		want := pin
		want.State, want.Cordoned = state, cordoned
		if cordoned {
			// Fly updates this field on both routing and power transitions.
			want.UpdatedAt = m.UpdatedAt
		}
		// Only the initial cordon transition may lag. Compare every other
		// pinned attribute before permitting a bounded routing retry.
		if cordoned && state == "started" && !m.Cordoned {
			want.Cordoned = false
			if *m != want || m.UpdatedAt == "" {
				return drift
			}
			return errRecoveryRoutePending
		}
		if *m != want || m.UpdatedAt == "" {
			return drift
		}
		v, err := op.inventoryAt(ctx, false, state, cordoned)
		if err != nil || v != witness {
			return drift
		}
		return nil
	}
	if err := inspect(ctx, false); err != nil {
		return err
	}
	if err := op.callback(ctx, pin.origin()); err != nil {
		return err
	}
	if err := check("started", false); err != nil {
		return err
	}
	if _, err := op.run(ctx, nil, "machine", "cordon", pin.Machine); err != nil {
		return err
	}
	// The optimistic inspection could have raced a login. Shut down the
	// actual writer and prove emptiness again before stopping PostgreSQL.
	if err := waitRecoveryRoute(ctx, true, func(want bool) error { return check("started", want) }); err != nil {
		return err
	}
	cordonedAt := m.UpdatedAt
	if err := op.drained(ctx); err != nil {
		return err
	}
	if err := inspect(ctx, true); err != nil {
		return err
	}
	if err := check("started", true); err != nil || m.UpdatedAt != cordonedAt {
		return drift
	}
	if err := op.drained(ctx); err != nil {
		return err
	}
	return op.destroyDrained(ctx, pin, witness, cordonedAt)
}

// Both discard paths must prove their own data invariants with the writer
// drained. Recheck the pinned target immediately before stopping and deleting.
func (op *flyRemoval) destroyDrained(ctx context.Context, pin managedFly, witness detachVolume, cordonedAt string) error {
	m := op.target
	drift := errors.New("target or storage changed during discard. Inspect the Machine and retain the volume")
	check := func(state string, cordoned bool) error {
		if err := op.refresh(ctx); err != nil {
			return err
		}
		want := pin
		want.State, want.Cordoned, want.UpdatedAt = state, cordoned, m.UpdatedAt
		if *m != want || m.UpdatedAt == "" {
			return drift
		}
		v, err := op.inventoryAt(ctx, false, state, cordoned)
		if err != nil || v != witness {
			return drift
		}
		return nil
	}
	if err := check("started", true); err != nil || cordonedAt != m.UpdatedAt {
		return drift
	}
	if _, err := op.run(ctx, nil, "machine", "stop", pin.Machine, "--signal", "SIGTERM", "--timeout", "45", "--wait-timeout", "55s"); err != nil {
		return err
	}
	if err := op.waitStopped(ctx, pin); err != nil {
		return err
	}
	if err := check("stopped", true); err != nil {
		return err
	}
	return op.recordDiscard(ctx, witness)
}

func (op *flyRemoval) finishDiscard(ctx context.Context, r stoppedDiscard, detached bool) error {
	pin, witness := r.Target, r.Volume
	proof := flyRetirement{App: pin.App, Org: pin.Org, Machine: pin.Machine, Volume: pin.Volume, Instance: pin.InstanceID}
	if !detached {
		if err := op.callback(ctx, pin.origin()); err != nil {
			return err
		}
		if err := op.refresh(ctx); err != nil {
			return err
		}
		cur := *op.target
		cur.Dir = ""
		if v, e := op.inventory(ctx, false); e != nil || v != witness || cur != pin || !op.validDiscard(r) {
			return errDiscardDrift
		}
		if err := op.armDetach(r); err != nil {
			return err
		}
		if _, err := op.run(ctx, nil, "machine", "destroy", pin.Machine); err != nil {
			return fmt.Errorf("Machine removal uncertain. Inspect Fly inventory and preserve the volume: %w", err)
		}
		if err := op.waitDetached(ctx, proof, false); err != nil {
			return err
		}
	}
	if err := op.callback(ctx, pin.origin()); err != nil {
		return fmt.Errorf("Machine removed. Volume retained: %w", err)
	}
	witness.Attached = ""
	if v, err := op.inventory(ctx, true); err != nil || v != witness || !op.validDiscard(r) || !op.detachArmed(r) {
		return errDiscardDrift
	}
	if err := flyNewFile(op.discardPath()+".deleting", func(w io.Writer) error { _, err := io.WriteString(w, recoveryCommitment(r)); return err }); err != nil {
		return errDiscardDrift
	}
	if _, err := op.run(ctx, nil, "volumes", "destroy", pin.Volume, "--yes"); err != nil {
		return fmt.Errorf("volume removal uncertain. Inspect Fly inventory before further changes: %w", err)
	}
	return op.waitDetached(ctx, proof, true)
}
