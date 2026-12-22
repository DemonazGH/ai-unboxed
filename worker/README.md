# Progress sync for AI, Unboxed

A small Cloudflare Worker that keeps one visitor's progress on the server, behind one password, and shows it read-only to a parent who has a second password.
It is optional: with `DATA.sync.url` empty in `index.html`, the page never contacts it.

- `worker.js`: the Worker. No secrets in the file.
- `wrangler.toml`: its config. Needs the id of one KV namespace.
- Secret `SITE_PASSWORD`: the password the page asks for. Set it in Cloudflare, never in the repo.
- Secret `PARENT_PASSWORD`: opens the parent view (`#/parent` on the page). It can read the saved progress and nothing else. Use a different password from the first.

There are no accounts: everyone who types the password shares one saved progress.

What is stored (KV): session ids (hashed), the progress JSON, a short history (when progress was saved, when each mission was finished) and counters of wrong tries. The passwords live only in the Cloudflare secrets.

## Deploy (PowerShell, needs Node.js)

```powershell
cd worker
npx wrangler login
npx wrangler kv namespace create PROGRESS
# copy the id it prints, then:
(Get-Content wrangler.toml) -replace 'PASTE_KV_NAMESPACE_ID_HERE', '<the id>' | Set-Content wrangler.toml
npx wrangler deploy
npx wrangler secret put SITE_PASSWORD
npx wrangler secret put PARENT_PASSWORD
```

`wrangler deploy` prints the address, for example `https://ai-unboxed-sync.<your-subdomain>.workers.dev`.
Open `<address>/api/health`: it should answer `{"ok":true,"ready":true,"parent":true}`.

Then put the address into `DATA.sync = { url: "..." }` in `index.html` and publish the page.

The same can be done in the Cloudflare dashboard: create a KV namespace, create a Worker with this code, bind the namespace as `KV`, and add `SITE_PASSWORD` and `PARENT_PASSWORD` under Settings, Variables and secrets, type Secret.

## Looking after it

```powershell
# see the stored progress
npx wrangler kv key get "p:main" --binding KV --remote
# change a password; devices signed in with it have to sign in again, the progress stays
npx wrangler secret put SITE_PASSWORD
npx wrangler secret put PARENT_PASSWORD
```

Limits built in: 8 wrong passwords from one address lock that address out for 15 minutes; 64 KB of progress.

## API

| Method | Path | Body | Answer |
|---|---|---|---|
| GET | `/api/health` | | `{ ok, ready, parent }` |
| POST | `/api/login` | `{ password }`, plus `role: "parent"` for the parent view | `{ token, role }` |
| GET | `/api/parent` | | `{ data, updated, hist }`, parent token only |
| GET | `/api/progress` | | `{ data, updated }`, student token only |
| PUT | `/api/progress` | `{ data }` | `{ ok, updated }` |
| POST | `/api/logout` | | `{ ok }` |

All but the first two need `Authorization: Bearer <token>`.
