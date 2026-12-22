# Account sync for AI, Unboxed

A small Cloudflare Worker that lets a visitor create an account and keep their progress on the server.
It is optional: with `DATA.sync.url` empty in `index.html`, the page never contacts it.

- `worker.js`: the Worker. No secrets in the file.
- `wrangler.toml`: its config. Needs the id of one KV namespace.
- Secret `INVITE_CODE`: required to create an account. Set it in Cloudflare, never in the repo.

What is stored (KV): login name, a PBKDF2 hash of the password, session ids (hashed), and the progress JSON.

## Deploy (PowerShell, needs Node.js)

```powershell
cd worker
npx wrangler login
npx wrangler kv namespace create PROGRESS
# copy the id it prints, then:
(Get-Content wrangler.toml) -replace 'PASTE_KV_NAMESPACE_ID_HERE', '<the id>' | Set-Content wrangler.toml
npx wrangler deploy
npx wrangler secret put INVITE_CODE
```

`wrangler deploy` prints the address, for example `https://ai-unboxed-sync.<your-subdomain>.workers.dev`.
Open `<address>/api/health`: it should answer `{"ok":true,"invite":true}`.

Then put the address into `DATA.sync = { url: "..." }` in `index.html` and publish the page.

## Looking after it

```powershell
# see someone's stored progress
npx wrangler kv key get "p:<login>" --binding KV --remote
# forgotten password: remove the account record, then create the account again with the invite code.
# The progress stays, because it is stored under the login name.
npx wrangler kv key delete "u:<login>" --binding KV --remote
# stop new sign-ups: change the invite code
npx wrangler secret put INVITE_CODE
```

Limits built in: 8 wrong passwords lock a login for 15 minutes, at most 20 accounts, 64 KB of progress per account.

## API

| Method | Path | Body | Answer |
|---|---|---|---|
| GET | `/api/health` | | `{ ok, invite }` |
| POST | `/api/register` | `{ login, password, invite }` | `{ login, token }` |
| POST | `/api/login` | `{ login, password }` | `{ login, token }` |
| GET | `/api/progress` | | `{ login, data, updated }` |
| PUT | `/api/progress` | `{ data }` | `{ ok, updated }` |
| POST | `/api/password` | `{ old, password }` | `{ ok }` |
| POST | `/api/logout` | | `{ ok }` |

All but the first three need `Authorization: Bearer <token>`.
