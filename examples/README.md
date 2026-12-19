# NuDocs Hub examples

Start with [six business reviews](business-reviews/README.md). Check campaign results, clarify a project deadline, review a purchase, reconcile extracted invoice fields, evaluate a sales forecast or confirm ownership of onboarding tasks. Each example includes fictional data, a prompt and a question for the reviewer.

The three additional templates below include their scripts and styles. Start with the [local setup and CLI login](../README.md#quick-start). Use the author’s shell and a separate reviewer browser profile, or replace `reviewer@example.com` with an existing teammate’s email on your Hub.

The commands below download individual examples into an empty directory. You can also use the files in this checkout. Items are private by default. A `commenter` grant lets the named reviewer open the link and leave feedback.

## Review a weekly brief

```sh
curl -fsSLO https://raw.githubusercontent.com/nutrient-io/nudocs-hub/v0.1.3/examples/weekly-exec-brief/brief.html
url=$(nhub publish brief.html --title "Weekly Engineering Brief" \
  --share-with reviewer@example.com:commenter)
echo "$url"
```

Open the printed link as the reviewer and ask in a comment for the rollout count to appear in the KPI label. Read the feedback as the author.

```sh
nhub wait "$url" --timeout 30 --json
```

A wait returns once, with feedback or a successful timeout (`timed_out: true`). For another wait, set `cursor` to the returned `wait_cursor` and run `nhub wait "$url" --since "$cursor" --timeout 30 --json`. Each call accepts 1–50 seconds.

Once you see the comment, revise the file and request a decision.

```sh
sed 's/Deploy Success Rate (Sample)/Deploy Success Rate (34 rollouts)/' brief.html > brief-v2.html
nhub update "$url" brief-v2.html --message "Show the rollout count in the KPI label"
nhub approvals request "$url" --reviewer reviewer@example.com
```

As the reviewer, reload the same URL, check the change and approve v2 in the browser. As the author, run `nhub approvals list "$url"` to see the decision. Approval applies only to the reviewed version.

## Collect votes on an interactive roadmap

```sh
curl -fsSLO https://raw.githubusercontent.com/nutrient-io/nudocs-hub/v0.1.3/examples/interactive-roadmap/roadmap.html
nhub publish roadmap.html --title "Q3 Product Roadmap" \
  --capability state --share-with reviewer@example.com:commenter
```

As the owner, open **Page access** and approve `state` to enable shared votes. Votes can keep changing after version approval. To sign off on a count, publish a snapshot of it in the file.

## Review an architecture proposal

```sh
curl -fsSLO https://raw.githubusercontent.com/nutrient-io/nudocs-hub/v0.1.3/examples/pr-architecture-review/review.html
nhub publish review.html --title "RFC-042: Multi-Region Read Replicas" \
  --data-class confidential --share-with reviewer@example.com:commenter
```

The proposal uses static HTML. Reviewers can attach comments to specific passages. See the [authoring guide](../skills/artifact-hub/SKILL.md) for more on writing templates.
