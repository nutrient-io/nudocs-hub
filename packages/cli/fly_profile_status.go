package main

import (
	"context"
	"errors"
	"fmt"
	"strings"
	"time"
)

// Display only narrowly decoded fields from the optional local operator
// receipts. These never authorize a restore, a rollback or a deletion.
func (c *cli) flyProofStatus(p flyProfile, now time.Time) bool {
	current := false
	backup, escrow := "unknown (no private receipt)", "unknown (no private receipt)"
	if p.ProofDir != "" {
		var latest struct {
			App, SHA256, ID, Folder string
			Created, Verified       time.Time
			Bytes                   int64
			Recoverable             bool
		}
		var status struct {
			At     time.Time
			Result string
		}
		var key struct {
			App         string
			Verified    time.Time
			Independent bool `json:"independent_restore"`
			Private     bool `json:"private_vault"`
			Offline     bool `json:"offline_kit"`
		}
		backup, escrow = "unknown (missing or invalid receipts)", "unknown (missing or invalid proof)"
		if privateFlyJSON(p.ProofDir, "latest.json", &latest, false) == nil && privateFlyJSON(p.ProofDir, "status.json", &status, false) == nil &&
			latest.App == p.App && latest.ID != "" && latest.Folder != "" && latest.Bytes > 0 && flyDigestPattern.MatchString("sha256:"+latest.SHA256) &&
			!latest.Created.IsZero() && !latest.Created.After(latest.Verified) && !latest.Verified.After(status.At) && !status.At.After(now) {
			label := "last run not successful"
			if status.Result == "healthy" || status.Result == "verified" {
				switch {
				case now.Sub(latest.Created) >= 30*time.Hour:
					label = "stale"
				case !latest.Recoverable:
					label = "check recovery eligibility"
				default:
					label = "transfer verified (no restore implied)"
					current = true
				}
			}
			backup = fmt.Sprintf("%s · %s UTC", label, latest.Verified.UTC().Format("2006-01-02 15:04"))
		}
		if privateFlyJSON(p.ProofDir, "escrow.json", &key, false) == nil && key.App == p.App && !key.Verified.IsZero() && !key.Verified.After(now) {
			escrow = fmt.Sprintf("recorded %s UTC · private vault=%t, offline kit=%t, independent restore=%t", key.Verified.UTC().Format("2006-01-02 15:04"), key.Private, key.Offline, key.Independent)
		}
	}
	c.out("Off-device backup · %s\nKey custody · %s\n", backup, escrow)
	return current
}

// Read actual disk utilization and exact policy counts over the authenticated
// operator channel. No addresses or other deployment settings leave the host.
const flyStatusSummary = `set -euo pipefail
cd /
mountpoint -q /data
used=$(df -Pk /data | awk 'NR==2 {print $5}')
IFS=, read -ra admins <<< "$ADMIN_EMAILS"
IFS=, read -ra accounts <<< "$GITHUB_ALLOWED_EMAILS"
printf '%s %s %s\n' "$used" "${#admins[@]}" "${#accounts[@]}"
`

func (c *cli) flyStatusDetails(ctx context.Context, m *managedFly) error {
	limited, cancel := context.WithTimeout(ctx, 45*time.Second)
	defer cancel()
	data, e := m.ssh(limited, "bash -s", []byte(flyStatusSummary))
	var percent, admins, total int
	n, err := fmt.Sscanf(strings.TrimSpace(string(data)), "%d%% %d %d", &percent, &admins, &total)
	if err != nil || n != 3 || e != nil || percent < 0 || percent > 100 || admins < 1 || admins > total || fmt.Sprintf("%d%% %d %d", percent, admins, total) != strings.TrimSpace(string(data)) {
		return errors.New("could not verify volume use and allowlist counts")
	}
	c.out("Storage · %d%% used\nSign-in policy · %d admin(s), %d reviewer(s) allowed\n", percent, admins, total-admins)
	var snapshots []struct {
		Status  string
		Created time.Time `json:"created_at"`
	}
	if err = m.read(limited, &snapshots, "volumes", "snapshots", "list", m.Volume); err != nil {
		return err
	}
	var latest time.Time
	for _, s := range snapshots {
		if s.Status == "created" && s.Created.After(latest) && !s.Created.After(time.Now()) {
			latest = s.Created
		}
	}
	if latest.IsZero() {
		c.out("Last completed snapshot · none reported\n")
	} else {
		c.out("Last completed snapshot · %s UTC\n", latest.UTC().Format("2006-01-02 15:04"))
	}
	return nil
}
