# Macaron La — mini server

Node 20+, no dependencies. Gives the Macaron La chat the things a static page cannot do:
real files, its own pictures, a shell, and publishing to surge.

## Run locally

```bash
cp .env.example .env   # fill in the keys
node server.js
```

## Deploy on Render

1. Push this folder to a GitHub repository.
2. In Render: **New → Blueprint**, point it at the repo. It reads `render.yaml`
   and asks for the secret values (`GROQ_KEY`, `IMAGE_KEY`, …).
   Manual route: **New → Web Service**, Runtime `Node`, Build `npm install`,
   Start `node server.js`, Plan `Free`, then add the same env vars.
3. Open `https://<name>.onrender.com/api/health` — it should answer `ok: true`.
4. Paste that address into Macaron La settings as the server URL.

## Routes

| route | what it does |
| --- | --- |
| `POST /api/chat` | chat with tools: `fetch_url`, `run_command`, `save_file`, `share_file`, `make_image`, `deploy_site` |
| `POST /api/image` | picture via `IMAGE_*` |
| `GET /files?name=…` | downloads |
| `GET /api/health` | flags + generated files |

## Notes

- Free instances spin down after 15 min of no traffic and take ~1 min to wake.
- The filesystem is ephemeral on Render: files in `FILES_DIR` vanish on restart or
  spin-down, so download links expire. Persistent disk needs a paid plan.
- `run_command` executes shell commands. Keep `ALLOW_SHELL=0` on a public host, or
  put authentication in front of the service.
