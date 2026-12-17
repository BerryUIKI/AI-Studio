# Trunk-based development

`main` is the only long-lived branch. It should stay releasable. Published versions
are identified by SemVer tags. The annotated tag `archive/dev` preserves the
former integration branch for historical reference.

## Daily work

1. Fetch origin and start a short-lived branch from the current trunk, for example
   `git switch -c feature/image-preview origin/main`.
2. Keep each PR focused. Integrate small working changes frequently and hide
   unfinished behavior behind disabled feature flags when necessary.
3. Commit each verified increment separately using Conventional Commits. Keep
   implementation and tests together. Exclude secrets, weights, generated assets,
   local runtimes and build outputs.
4. Open a PR to `main`. Keep it up to date, obtain approval and pass required
   checks. Never push directly, force-push trunk or bypass failed checks.
5. Merge with a merge commit to preserve individual commits. Delete the topic
   branch after merge. Start the next change from updated trunk.

## Releases and urgent fixes

Use a short-lived `release/vX.Y.Z` branch for release preparation or
`hotfix/vX.Y.Z` for an urgent patch. Both start from and target `main`.
Keep unrelated work out of these PRs. Follow the
[release acceptance gate](docs/RELEASE_ACCEPTANCE_GATE.md) and obtain product-owner
approval before merging. Repeat acceptance when the candidate changes.

Before publishing, verify the exact merged commit using Release Evidence Upload
on `main`. Confirm the run SHA matches the tested SHA and obtain product-owner
approval for that build. Tag that commit as `vMAJOR.MINOR.PATCH` and publish only
the verified artifacts. A merge alone never authorizes publication.

Increment major for incompatible changes, minor for compatible features and patch
for compatible fixes. Document compatibility breaks even before 1.0.
