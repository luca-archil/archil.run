# Deploying to Vercel

Everything runs on Vercel: pages, API routes and a cron job. State lives on an Archil disk of our own (`ar-state-…`),
so there is no database to provision.

## 1. State disk

Already created: `ar-state-nyw277`, ID `dsk-00000000001c8fa6`, holding the records of every disk archil.run created
(imported from the old orchestrator). This is **production's** state disk: set it only in Vercel's Production
environment. (Starting fresh elsewhere: `npm run state:create`.)

**Dev instances must use isolated state, never the production disk.** Leave `ARCHIL_STATE_DISK_ID` unset locally (state
then lives in `.data/kv.json`), or create a separate state disk for dev. Don't import production's records into it:
only one state may hold a repo disk's record, or a refresh in one would delete a disk the other still uses.
A dev instance on production state would run unreviewed code against live sessions and records. Without full GitHub
sign-in, any instance with `ARCHIL_STATE_DISK_ID` set refuses the anonymous "dev" user (no sessions, no admin), so the
no-sign-in dev mode only works with local-file state.

## 2. GitHub OAuth app

GitHub → Settings → Developer settings → OAuth Apps → New:
- Homepage URL: `https://<your-domain>`
- Callback URL: `https://<your-domain>/api/auth/callback/github`

## 3. Environment variables (Production)

| Variable | Value |
|---|---|
| `ARCHIL_API_KEY` | Archil API key (server only) |
| `ARCHIL_REGION` | Region of that key: `aws-us-west-2` |
| `ARCHIL_STATE_DISK_ID` | `dsk-00000000001c8fa6` |
| `AUTH_SECRET` | `openssl rand -base64 32` |
| `AUTH_GITHUB_ID`, `AUTH_GITHUB_SECRET` | From the OAuth app |
| `ADMIN_GITHUB_LOGINS` | Your GitHub login(s), comma-separated |
| `CRON_SECRET` | `openssl rand -hex 32` (Vercel sends it to the cron route) |
| `ANTHROPIC_API_KEY` | Claude sets up every repo that isn't plain Node or Python, and writes the tours. Without it, those repos are only cloned |
| `GITHUB_TOKEN` | Optional: higher GitHub API limits |
| `NEXT_PUBLIC_TURNSTILE_SITE_KEY`, `TURNSTILE_SECRET_KEY` | Optional bot check |

## 4. Plan settings

- **Pro plan** with Fluid compute (the default). Routes declare their own `maxDuration`: 800 s for starting a session
  (a first visit clones and installs) and for the repo page's background refresh, 330 s for a command (commands stop at
  280 s).
- `vercel.json` pins functions to `pdx1` (us-west-2, next to the Archil region and the state disk) and runs
  `/api/cron/sweep` every minute.

## 5. Deploy

Import `luca-archil/archil.run` in the Vercel dashboard (Add New → Project), set the variables, deploy. Then open
`/admin` signed in as an admin: "State" should show the state disk.

## Custom domain

Repo pages mirror GitHub's URLs: `github.com/<owner>/<repo>` is `<your-domain>/<owner>/<repo>`, so swapping the
domain in a GitHub URL opens that repo here. Deeper GitHub paths (`/tree/main/src`, `/blob/...`, `/issues`) and
`<your-domain>/github.com/<owner>/<repo>` redirect to the repo page; old `/gh/<owner>/<repo>` links redirect too.

1. Vercel → project → Settings → Domains → add the domain and set the DNS records it shows.
2. Make it the primary domain, and set `archil-run.vercel.app` to redirect to it (same page).
3. GitHub OAuth app: Homepage URL `https://<domain>`, callback `https://<domain>/api/auth/callback/github`.
   An OAuth app has one callback, so sign-in then works only on the custom domain (hence step 2).



- **Kill switch:** `/admin` → "Stop new sessions" (stored on the state disk; takes effect immediately).
  `KILL_SWITCH=true` sets the default.
- **Limits** (env): `SESSIONS_PER_USER_PER_DAY` (10), `SESSIONS_PER_USER_LIVE` (2), `MAX_SESSIONS` (100),
  `WARMUPS_PER_DAY` (50), `SESSION_IDLE_SEC` (600), `SESSION_HARD_CAP_SEC` (1800).
- **Cleanup** runs every minute from the cron: it ends idle and over-time sessions, deletes visitors' disks whose session
  is gone, and deletes repo disks replaced by a refresh. It only touches disks recorded as created by archil.run, and
  never the state disk.
