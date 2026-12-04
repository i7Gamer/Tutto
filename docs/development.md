# Developing Tutto

## Setup

Requires Node 22 or newer (24 recommended and pinned in `.nvmrc`); `engine-strict` makes `npm install` refuse an older major.

```bash
git clone <repository_url>
cd tutto
npm install
cp .env.example .env
npm start
```

Then open `http://localhost:5173`.

- `npm start` runs the Vite frontend and the Node.js backend together; `npm run dev` starts only the frontend.
- The defaults in `.env.example` work for local development unchanged; edit `.env` to change the API token or port.
- Migrations run automatically when the server starts. A development server uses `server/stats.dev.db` and a production one (`npm run start:prod`, or the Docker image) uses `server/stats.db`, so running both on one machine keeps test games out of the real statistics. Whichever file is in use is printed at startup.

Deploying a build is covered in [deployment.md](deployment.md).

## Testing

Unit and component tests run under Vitest:

```bash
npm run test
```

The end-to-end suite is separate, and runs against a production build served by the real server in Chromium, Firefox and WebKit. It needs its browsers downloaded once (and again after any Playwright upgrade):

```bash
npx playwright install
```

```bash
npm run test:e2e
```

## Continuous Integration

Every push and pull request against `master` runs the GitHub Actions checks defined in `.github/workflows/ci.yml`: **Type Check, Lint & Test** and an **End-to-End Tests** leg per browser engine (chromium, firefox, webkit — webkit currently split across two shard legs), all run in parallel. All are bounded by `timeout-minutes`, and the workflow cancels a superseded run on the same branch instead of queuing behind it.

### Updating Playwright while the container pilot is enabled

The [Playwright image](https://playwright.dev/docs/docker) supplies the browsers; the root lockfile supplies the test runner. Dependabot updates the npm dependency but not `jobs.e2e.container.image`. Update the image **in the same bump PR**:

1. From the updated checkout, look up the exact locked version and [inspect its Noble image](https://docs.docker.com/reference/cli/docker/buildx/imagetools/inspect/) in Microsoft's registry. This reads the manifest without pulling the image layers:

   ```bash
   version=$(node -p "require('./package-lock.json').packages['node_modules/@playwright/test'].version")
   docker buildx imagetools inspect "mcr.microsoft.com/playwright:v${version}-noble"
   ```

2. In `.github/workflows/ci.yml`, set `jobs.e2e.container.image` to that tag followed by `@` and the **top-level** `Digest: sha256:…` from the inspection, not a platform-specific digest under `Manifests:`. If the tag cannot be verified, leave the bump pending; don't reuse the old digest or drop the pin.
3. Run `npm test -- server/workflows.test.ts`. It checks the tag against the lockfile and the *format* of the digest, not what the digest points to. On the bump PR, check all four CI legs (Chromium, Firefox, WebKit 1/2 and 2/2). Compare their test counts with the pre-bump run and confirm the four reports uploaded: `playwright-report-chromium`, `playwright-report-firefox`, `playwright-report-webkit-1of2`, and `playwright-report-webkit-2of2`.
