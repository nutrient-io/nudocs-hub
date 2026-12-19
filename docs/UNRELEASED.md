# Merged since stable

Open the latest successful [Merged since stable](https://github.com/nutrient-io/nudocs-hub/actions/workflows/unreleased.yml)
run and read its job summary. Check the SHA in the heading against the main revision you intend
to review. A push to main reports that push's SHA. Publishing a release, completing a publisher
workflow or manually dispatching the report refreshes it against main. Pull requests changing the
tracker run fixture tests only.

For a fresh local report, use a full checkout, Python 3 and an authenticated GitHub CLI with
read access to releases and pull requests.

```sh
git fetch origin main --tags
python3 -B scripts/unreleased.py --ref FETCH_HEAD
```

The default ref is `origin/main`. To test the report without network access, run
`python3 -B scripts/test_unreleased.py`.

## Reading the report

- Application scope includes every first-parent change since the highest published stable
  `vX.Y.Z` release. CLI scope uses its own `cli-vX.Y.Z` baseline and filters changes by
  `packages/cli`, including packaging and documentation. A PR can appear in both sections.
- Drafts, unpublished tags, GitHub prereleases and version suffixes never reset a stable range.
  The most recently published prerelease with a higher core version is shown separately.
  “In prerelease history” means that commit is on the prerelease's first-parent path.
  “Main only” means the report found no such inclusion for this preview.
- Each row links to its commit and any associated PRs that GitHub reports as merged into
  this repository's main branch. Direct commits and changes without an associated merge
  stay visible. A rebase can produce multiple rows for one PR.
- Use the compare link to check the net diff, including reverts, before writing release notes.
  This report inventories source history. Verify build results, signed tags, published artifacts
  and installation separately. The job cannot publish a release or edit a PR.

The command fails on missing stable releases, shallow history, missing selected tags, a stable
tag outside the selected revision's first-parent history or an unavailable GitHub API.
Check the current revision and fetch tags before retrying. If a maintenance release diverges
from main, review its branch separately.
