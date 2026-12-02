# Set up the clp.7he.dev Worker

For maintainers, once per Cloudflare account. `wrangler.jsonc` declares the
domain, bindings and crons, and the first deploy creates the KV namespace, the
D1 database with its tables and the R2 bucket. These settings cannot be
declared; set them in the dashboard in this order. The design is in
[Releases and updates](decisions/releases.md#clp7hedev-worker).

1. **R2:** enable R2 on the account.
2. **Workers Builds:** Workers → Create → Import a repository → this
   repository, production branch `main`, root directory `worker`, build command
   `bun run build`, deploy command `bun run deploy`, preview command
   `bun run upload`. `worker/package.json` pins a stable Bun for the build
   image, which cannot install the canary the repository pins, and its scripts
   run from the repository root. Give the build's API token permission to edit
   R2, D1 and KV, so the first deploy can create them.
3. **Analytics token:** an API token with Account → Account Analytics: Read
   only.
4. **Access:** Zero Trust → Access → Applications → a self-hosted application
   for the public hostname `clp.7he.dev` with path `stats`, and an Allow policy
   for the maintainers. Only `/stats` and the release policy form under it go
   behind Access: `install.sh`, `/check` and `/releases` must stay open. Note
   its Application Audience (AUD) tag; the Worker checks it, and refuses
   `/stats` until it is set.
5. **Secrets** (Worker → Settings → Variables and Secrets): `CF_ACCOUNT_ID`,
   `CF_ANALYTICS_TOKEN` (the token from step 3), `ACCESS_TEAM_DOMAIN`
   (`<team>.cloudflareaccess.com`) and `ACCESS_AUD` (the tag from step 4).
   Optional: the secret `GITHUB_TOKEN`. The release policy (held, staged and
   urgent versions) is not a variable: edit it on `/stats`.
6. **Rate limit:** Security → WAF → Rate limiting rules, matching
   `http.host eq "clp.7he.dev" and http.request.uri.path eq "/check"`, 1
   request per 10 seconds per IP, action Block for 10 seconds (the most a free
   zone allows). A server checks at most once a day, and a blocked check asks
   GitHub instead.
