# Dependency updates

Two pieces of automation keep dependencies current: Dependabot opens the update
pull requests, and a weekly canary build warns when the newest versions break
the build before those pull requests arrive.

## Dependabot

Configured in [`.github/dependabot.yml`](../.github/dependabot.yml). It covers
three ecosystems, each checked weekly on Monday at 06:00 UTC:

| Ecosystem | What it watches | Grouping | Open PR limit |
| --- | --- | --- | ---: |
| `npm` | `package.json` / `package-lock.json` | `prisma` + `@prisma/*` together; other production minor/patch in one PR; other development minor/patch in one PR; majors one PR each | 5 |
| `docker` | base images in the `Dockerfile` | all in one PR | 2 |
| `github-actions` | actions used in `.github/workflows/` | all in one PR | 2 |

Two majors are ignored on purpose because they are policy decisions, not
routine bumps (see [node-version-policy.md](node-version-policy.md)): the
`node` base image and `@types/node`. Minor and patch releases of both still
arrive.

**Security updates are not delayed.** The groups, schedule and PR limits apply
to version updates only. A security update is opened as its own pull request
as soon as an advisory is published, and does not count towards the limit. This
requires "Dependabot security updates" to be enabled under the repository's
*Code security* settings.

## GitHub Actions pins

Every remote `uses:` reference in `.github/workflows/` and `.github/actions/`
points at a full 40-character commit SHA, with the release tag in a comment:

```yaml
- uses: actions/checkout@11d5960a326750d5838078e36cf38b85af677262 # v4.4.0
```

A tag can be moved or compromised, so pinning the commit fixes exactly what
runs with the repository's token until someone deliberately updates it.
Keep the comment as the exact release tag (not just the major version) so a
reviewer can see what the SHA corresponds to; local composite actions
(`./...`) need no pin.

Dependabot keeps the pins current: the weekly `github-actions` update group
rewrites the SHA and its tag comment in one pull request (see
[`.github/dependabot.yml`](../.github/dependabot.yml)). Review that pull
request like any other.

Two checks catch a tag reference being added:

- `scripts/check-action-pins.mjs`, run by the `zizmor` job in
  [`workflow-security.yml`](../.github/workflows/workflow-security.yml),
  scans `.github/workflows/` and `.github/actions/` and fails the workflow
  with a file/line annotation when a remote `uses:` line is not a
  40-character SHA or is missing an exact version comment.
- [zizmor](https://docs.zizmor.sh) runs in the same job with the
  `unpinned-uses` policy set to `hash-pin` in
  [`.zizmor.yml`](../.zizmor.yml).

## Package signatures

The `package-signatures` job in
[`audit.yml`](../.github/workflows/audit.yml) installs dependencies with
`npm ci --ignore-scripts` and then runs `npm audit signatures`. That command
verifies the registry signature of every installed package and its provenance
attestation where one exists, so a tampered registry response or a package
published outside its maintainers' release pipeline fails the job. It runs in
the dependency workflow rather than in every CI job because it checks the
lockfile's packages, not the application code.

### Known packages without signatures

Packages confirmed to legitimately lack a registry signature or provenance
attestation must be listed here with the reason and a link before they are
accepted. Remove the entry once the publisher signs its releases; do not
disable the job.

| Package | Version | Reason |
| --- | --- | --- |
| _None_ | — | As of 2026-12-17, `npm audit signatures` reports all 343 installed packages with verified registry signatures and 79 with verified attestations. |

## Canary build

[`.github/workflows/canary.yml`](../.github/workflows/canary.yml) runs every
Monday at 05:00 UTC, an hour before Dependabot, and can be started by hand from
the Actions tab (*Run workflow*). On Node 20 and 22 it:

1. installs from the lockfile (`npm ci`),
2. writes the output of `npm outdated` to the job summary,
3. runs `npm update`, moving every dependency to the newest version its
   `package.json` range allows,
4. runs `npm run typecheck`, `npm test` and `npm run build`.

It never commits or pushes: the checkout has no stored credentials and the job
only has read access to the repository contents. The updated lockfile is thrown
away with the runner.

When it fails, the failing step carries an error annotation, and a follow-up job
opens an issue titled *Canary build failing with the latest dependency
versions*. The issue includes the run link and the packages moved by
`npm update` on each Node version. Later failures comment on that issue instead
of opening another. When a later run passes, the same job comments with the
passing run and closes the tracking issue.

`npm update` stays within the declared ranges, so it does not test new major
versions; those arrive as individual Dependabot pull requests and are tested by
the regular CI on that pull request.
