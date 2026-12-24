# Enroll off-device backups on a Mac

From a release CLI that includes the deployment runtimes, use `nhub backup-tools --out /absolute/new-directory` inside a private parent directory. Run the commands below from the resulting directory. The exported files include the operator scripts, CLI and matching schema helper. Exporting tools does not grant permissions, configure any credentials or create a schedule.

For Workers, follow the [Cloudflare guide](../CLOUDFLARE.md) including the exact account, Wrangler and Vercel prerequisites.

For Vercel, follow [the Vercel-specific enrollment and recovery steps](../VERCEL.md). The Fly commands below are for the single-Machine deployment only. Never put a recovery key or a database credential into a scheduled task.

Start in the extracted package directory after signing in to the new Hub. Use a private synthetic report for the first test. A deployment profile is separate from your CLI login. The following commands assume an Apple silicon Mac, a running local Docker engine, /usr/bin/python3, and signed-in Fly and Codex CLIs on PATH. Run `command -v fly docker codex`, `docker info`, `codex login status` and `codex mcp list` locally. Never send credentials or raw configuration output to a support thread.

Connect Google Drive in Codex, with metadata, list, upload and download access. Enable the **independent** Artifact Hub MCP server named `artifact-hub` with get, download, publish_inline and update access. Use the same work email for both services. Your GitHub email can differ. The helper checks connector availability through the signed-in Codex app server even if this chat does not list those tools. A fresh computer needs its own signed-in sessions. Do not point the receipt server at the Hub you are backing up. Without independent receipt access, stop enrollment and use the [manual backup and restore procedure](../FLY.md) until the connector is available.

## Before provisioning a field trial

Follow the provider walkthrough for its private trial directory, the same CLI release and all account checks. Use the same work email for the independent receipt service and the private Drive destination. Confirm the billing owner, cost limit, backup location and independent key custodian before creating a Hub. The checklist is optional for existing installations and specific to a fresh trial using the walkthrough layout. It never deploys a Hub, authorizes spending or changes remote data.

Create a separate empty **NuDocs Hub recovery** folder in My Drive, with a single owner and no other access. From the backup tools directory, use the same private run directory and folder throughout. For Vercel or Workers, replace `fly` with `vercel` or `cloudflare`.

```sh
/usr/bin/python3 -B operator/checklist.py --run "$RUN" --provider fly --folder "$FOLDER"
/usr/bin/python3 -B operator/checklist.py --run "$RUN" --provider fly
```

The first command checks private folder ownership and performs a real listing. It confirms the required receipt tools and sends a read-only search for a random label to the independent Hub through the Codex CLI. That server must also expose `search`. A successful read leaves its write access and signed-in identity to be verified separately. Confirm the independent account manually. The first real backup verifies the receipt owner and exact downloaded contents.

The second command shows saved progress and the next action. Use it again from a new terminal after restoring the original run directory variable. It detects the fixture, enrollment, verified upload record and downloaded ciphertext. Use `--mark` only for a step you actually verified. The checklist records your confirmations in order.

| Mark        | Confirm before recording                                                                                                                |
| ----------- | --------------------------------------------------------------------------------------------------------------------------------------- |
| `access`    | Provider doctor and all manual account, cost and custody prerequisites passed.                                                          |
| `custody`   | You retrieved the protected key copy independently and matched its public recipient.                                                    |
| `scheduled` | You confirmed the one-time task, timing, private readback and receipt, then removed the schedule.                                       |
| `local`     | You verified the independently recorded digest and restored the fresh download.                                                         |
| `recovered` | The replacement passed the access, history, comment and file comparisons.                                                               |
| `cleanup`   | Revocation, final backups, callback retirement and provider cleanup are confirmed. Record this before disposing of the trial directory. |

For example, once doctor and the manual prerequisites pass, use `/usr/bin/python3 -B operator/checklist.py --run "$RUN" --provider fly --mark access`. Keep the private checklist with the trial. It stores timestamps and comparison hashes. Never treat it as authority for recovery or deletion. Before starting a deployment, repeat checks older than 12 hours and recheck any changed tool or account. If provisioning may have started, inspect the original state first. Preserve pending uploads and never create a duplicate to work around a failure.

## 1. Choose the source and generate one recovery key

Replace the two placeholders with your actual Fly app name from the deployed URL (without .fly.dev) and your organization slug. Never use the random name printed by a separate preview.

```sh
export PATH="$PWD/bin:$PATH"
export APP=nhub-REPLACE_WITH_DEPLOYED_APP
export ORG=REPLACE_WITH_ORG_SLUG
nhub fly status --app "$APP" --org "$ORG" --check --require-owner --require-headroom
umask 077
export SAFE="$HOME/Library/Application Support/NuDocs Hub/Keys/$APP"
mkdir -p -m 700 "$SAFE"
export KEY="$SAFE/identity"
export RECIPIENT_FILE="$SAFE/recipient"
```

If you already have a matching pair, set KEY and RECIPIENT_FILE to their existing paths and skip generation. For a new pair, run once and check success. The subshell protects an existing recipient from truncation.

```sh
(set -C && nhub fly backup-key --out "$KEY" > "$RECIPIENT_FILE")
```

Store a second copy of the private identity in an approved separate recovery vault and verify that another trusted workstation can retrieve it. Never send this file to Codex, Google Drive, a scheduler or the receipt server. The runner takes only the public recipient.

## 2. Enroll a dedicated private folder

In My Drive create an **empty**, unshared folder named **NuDocs Hub recovery**. Copy its folder URL or ID. Never select a shared drive, the source Hub or a folder used by another deployment. Keep the backup directory outside the extracted package.

```sh
export FOLDER='REPLACE_WITH_PRIVATE_FOLDER_URL_OR_ID'
export RUNHOME="$HOME/Library/Application Support/NuDocs Hub/Backups/$APP"
/usr/bin/python3 -B operator/enroll.py --app "$APP" --org "$ORG" \
  --recipient-file "$RECIPIENT_FILE" --folder "$FOLDER"
```

Enter the Google Drive and independent Hub account email when prompted. Enrollment checks the folder owner, tools and signed-in source, installs a private copy of the runner and CLI, and records the configuration hashes. No hand-written JSON or function calls are required. It refuses to overwrite an installation. For a separate test base, add `--base /absolute/private/directory` and set RUNHOME to that directory followed by /$APP.

Enroll from a trusted shell with the versions you plan to keep. New installations save the resolved paths to Codex, Docker and, for Fly, `flyctl` or `fly`. Enrollment resolves asdf and mise shims and records the Node installation for npm Codex. For other shims, put the actual executable directory first on PATH before enrolling. If an upgrade removes a pinned executable, restore it or enroll separately with a new private base and empty folder. Keep the previous installation, keys and receipts until you verify recovery.

## 3. Complete and verify the first backup

Enrollment checks the current process. A task running under Codex Desktop can have different access to the local Docker socket. The generated backup instructions start with `runner.py preflight` inside the scheduled task. It checks the pinned runner configuration, runs the enrolled CLI version command and queries the local Docker daemon. It creates no backup, container or receipt. This probe does not test container creation, cloud access or actual recovery.

For a separate task that checks access only, run the following command and use the printed instructions for one approved local task with the same environment as the backup.

```sh
/usr/bin/python3 -B "$RUNHOME/runner.py" probe-instructions
```

If access is denied, stop and consult the operator. Keep the sandbox and permissions unchanged. A successful Terminal probe cannot establish that the scheduled task can run. A missing one-time option blocks the trial. Do not substitute a recurring task. Delete the diagnostic task after its one run. No diagnostic result counts as a backup.

Run these steps in order. Wait for each command to finish before starting the next one. The runner locks the installation during a transfer or fetch.

```sh
/usr/bin/python3 -B "$RUNHOME/runner.py" instructions
```

Paste the printed task into Codex on this Mac with the native Google Drive tool connected. The task is scoped to the exact app, folder and private installation. It runs prepare, uploads only the encrypted archive if absent, and finishes with a verified download and private receipt. The native tool attaches the local file. A direct local app-server request cannot attach a filesystem path. Wait for verification before continuing.

Outside a scheduled field trial, a manual first run starts with `/usr/bin/python3 -B "$RUNHOME/runner.py" prepare`. Stop if the output is ambiguous or missing the existing_id field. If existing_id is null, use Drive to upload only the returned .age file, with its original name, to your selected folder. If an ID is present, reuse it without uploading. Then run `/usr/bin/python3 -B "$RUNHOME/runner.py" finish` with the exact file ID. The command locates the unique exact filename and validates every byte. Keep a failed pending archive and retry prepare. Never upload this directory.

```sh
/usr/bin/python3 -B "$RUNHOME/runner.py" status
/usr/bin/python3 -B "$RUNHOME/runner.py" check
nhub profile add protected --app "$APP" --org "$ORG" --proof-dir "$RUNHOME"
nhub status --profile protected --require-backup --require-owner --require-headroom
```

Use a new profile name if protected is taken. Your original profile stays available. The first run creates an encrypted export, verifies the upload by downloading it in full and creates a restricted confidential receipt in the independent Hub. Open the printed receipt link and retain it outside this Mac. Later runs update its version history. A successful status reports a verified or healthy result and an age under 30 hours. A receipt proves transfer, not recovery.

If the tool reports duplicate matches or access drift, stop and inspect before retrying. Fix owner sign-in or capacity errors before attempting another export.

## 4. Restore a fresh download

The read-only receipt helper verifies the owner, access settings and exact contents in the independent Hub before printing the trusted SHA-256. If it cannot verify the record, stop and inspect the private register in a browser. Never compute the expected value from the downloaded file. If you lost the Mac, use the receipt link you saved independently.

```sh
TRUSTED_DIGEST="$(/usr/bin/python3 -B operator/receipt.py --home "$RUNHOME")" && test "${#TRUSTED_DIGEST}" -eq 64
# Stop here if the previous command failed.
export TRUSTED_DIGEST
export ARCHIVE="$(mktemp -d)/download.age"
/usr/bin/python3 -B "$RUNHOME/runner.py" fetch "$ARCHIVE"
nhub backup verify --backup "$ARCHIVE" --identity "$KEY" --sha256 "$TRUSTED_DIGEST"
```

Check the item, version and comment counts. Repeat on a second trusted device using the ciphertext from Drive, the independent receipt and your separately stored identity. For a hosted rehearsal use the [replacement procedure](../RECOVERY.md). Keep the source authoritative throughout.

## 5. Schedule the verified command

Keep the standard account environment in the scheduled task. Use the absolute runner path, keep Docker running and confirm native Drive access. Do not replace HOME, copy your interactive shell setup or pass credentials to the task. Older installations still need their original CLI environment. If a run stops before prepare, use its run summary to fix the environment and schedule a retry. A manual retry is useful for diagnosis but cannot demonstrate unattended execution.

For a first-run rehearsal you can let a one-time scheduled task perform the initial upload in step 3. Run enrollment and generate the instructions, then schedule that text in a standalone local Codex task on this Mac. Give the task access to the same signed-in tools and use an absolute runner path. Keep the Mac awake. Do not run prepare or fresh by hand. Wait for completion in Scheduled and confirm the run started after its due time. Remove the temporary task when the test is over.

Compare the task's run time with `export_started` and `download_verified` in the installed runner's `status` output. Both must belong to this run and `encrypted_bytes` must be positive. A `healthy` freshness check by itself only rechecks a prior upload. To test an existing setup without silently reusing an archive, add a new synthetic revision, then replace only the first `prepare` in the one-time task with `fresh`. Never force every recurring run. A failed or interrupted upload should be retried with `prepare`, which reuses the pending file. Follow step 4 using the newly verified digest.

Enrollment creates no schedule. For ongoing use, create an approved daily Codex task on this Mac with the output of `runner.py instructions` as the task body. Use failure notifications. Run it once manually and verify a timed run before relying on it. The task needs the same signed-in account, CLI environment and native connectors. If the current verified backup is less than 20 hours old it checks the existing file. To force a new backup after a change, use `runner.py fresh` and then run the printed task. No remote archives are pruned. A sleeping or disconnected Mac can delay execution.
