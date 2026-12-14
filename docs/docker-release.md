# Docker Hub release prerequisites

These are release-owner settings, not permissions granted by the workflow file.
A same-repository branch can change its own checked-out workflow. The GitHub
Environment restriction is the boundary that protects the actual credentials
even from a copy of the workflow without its source-level guards.

Before the first publish under this workflow:

1. Protect Tutto’s `master` with a ruleset or branch protection that requires
   review and disallows direct or force pushes by untrusted contributors.
2. Create the GitHub Environment `tutto-docker-release`. Under **Selected
   branches and tags**, allow the **branch** `master` only. Do not allow
   tags or additional branches. Do this before adding any credentials. Add
   environment approvals if required by your release policy.
3. Put `TUTTO_DOCKERHUB_RELEASE_USERNAME` and `TUTTO_DOCKERHUB_RELEASE_TOKEN`
   in **that Environment only**. Use the narrowest Docker Hub credential
   that can push `i7gamer/tutto` and operate the existing superseded-manifest
   cleanup. Never create these names at repository or organization scope.
   Remove the previous broad repository/organization credentials for this
   publish job and replace or revoke the old token separately; leaving an
   old credential readable by other branches leaves that access open.
4. Start Publish latest, Publish nightly, or Publish custom tag from the
   Actions tab on `master`. A side branch or a release tag is not a dispatch
   source. If `master` advances before verification, dispatch again rather
   than asking the job to build a different ref. Publish latest still needs
   the dispatch commit to be the exact `v<package.json version>` tag.

Read-only verification does not use the registry Environment. Only the
native build/push jobs and the final manifest job use it, and the build jobs
log in only after smoke tests and the vulnerability scan steps. The two
secrets are explicitly mapped; no caller inherits all repository secrets.
GitHub enforces Environment access at the job boundary; the workflow is
not a substitute for those settings or for token rotation.

References: [GitHub Environment deployment rules](https://docs.github.com/en/actions/reference/workflows-and-actions/deployments-and-environments#deployment-branches-and-tags)
and [secrets in reusable workflows](https://docs.github.com/en/actions/how-tos/reuse-automations/reuse-workflows#using-inputs-and-secrets-in-a-reusable-workflow).
