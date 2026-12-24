# VM Bridge on Railway

The VM Bridge template on Railway runs VM Bridge as an always-on service with its own HTTPS address. You need no
machine of your own, no terminal and no tunnel. VM Bridge itself stays small: the VMs your agents work on run at
your VM providers, as they do anywhere else, and Railway can be one of them.

## Deploy

[![Deploy on Railway](https://railway.com/button.svg)](https://railway.com/deploy/vm-bridge?utm_medium=integration&utm_source=button&utm_campaign=vm-bridge)

1. Click **Deploy on Railway** above, or find **VM Bridge** in Railway's template marketplace, and click **Deploy Now**.
2. Railway shows the template's variables. The dashboard password and the encryption key are generated for you.
   Keep them, or type your own password (at least 12 characters).
3. Railway builds the [Dockerfile](../Dockerfile), which takes a few minutes, and starts VM Bridge with a volume at
   `/data` and an address on `up.railway.app`.
4. Open that address and log in with the password from the service's **Variables** tab. Add a provider and sign in
   an agent. Under **Settings**, **Devices**, make a pairing link and paste it into T3 Code as a remote environment.

For OpenCode, Codex, Claude Code, Pi, Grok Build or Droid in your terminal,
[install VM Bridge](../README.md#install) on each computer too, which adds the `vb` command. Run
`vb login <pairing link>` there once, then `vb opencode`, `vb codex`, `vb claude`, `vb pi`, `vb grok` or `vb droid` in a
repository.

## The variables

| Variable | What it does | Template value |
| --- | --- | --- |
| `VMBRIDGE_PASSWORD` | The first dashboard password, at least 12 characters. VM Bridge saves it on its first start. After that, change the password in the dashboard's **Settings**: changing the variable does nothing. | Generated |
| `VMBRIDGE_ENCRYPTION_KEY` | Encrypts provider keys, the GitHub token, agent sign-ins and environment variables. Keep a copy in a password manager. VM Bridge will not start with a different key, and without it the saved data can't be read. | Generated, like `openssl rand -base64 32` |
| `VMBRIDGE_PUBLIC_URL` | The address VM Bridge hands out in pairing links and answers the dashboard on. If you add a custom domain, set this to it. | `https://${{RAILWAY_PUBLIC_DOMAIN}}` |
| `PORT` | The port VM Bridge listens on. The service's domain forwards to it. | `3774` |
| `RAILWAY_DEPLOYMENT_DRAINING_SECONDS` | How long Railway waits after asking VM Bridge to stop before ending it. On stop, VM Bridge spends up to 15 seconds putting idle VMs to sleep, best effort, so this leaves it room. VM Bridge doesn't read this variable itself. | `30` |

Three variables are optional:

- `VMBRIDGE_OPENCODE_DOMAIN`: a wildcard domain that gives each project its own OpenCode address, which OpenCode needs in a browser. See
  [OpenCode connections](../README.md#opencode-connections).
- `VMBRIDGE_ENABLE_AWS_PROVIDER`: set it to `1` to use AWS, which is experimental. See [PROVIDERS.md](PROVIDERS.md).
- `VMBRIDGE_ENABLE_SSH_PROVIDER`: set it to `1` to use your own Linux machines over SSH, which is experimental too.

## Deploy from this repository without the template

The template is this setup, which you can also make by hand, for example from your own fork:

1. In a Railway project, deploy the repository from GitHub. Railway finds the `Dockerfile` at its root.
2. Under **Settings**, **Networking**, generate a domain on port `3774`. Do this before the variables:
   `VMBRIDGE_PUBLIC_URL` is made from it, and VM Bridge will not start when that is not a full address.
3. Add the variables above. Generate the password and the key yourself, for example with `openssl rand -base64 32`.
4. Attach a volume to the service, mounted at `/data`. Do this after the variables, so VM Bridge encrypts what it
   saves with your key from the start. Without a volume, everything it saves is lost on the next deploy.
5. Under **Settings**, **Deploy**, set the healthcheck path to `/dashboard`.

Keep one replica and leave **Serverless** off. VM Bridge keeps its database in SQLite on the volume, holds T3 Code's
connections open and runs timers that put idle VMs to sleep, so it has to stay running.

## Updating

The template deploys from this repository's main branch, where every merge is a release. When a new one lands,
Railway shows an update in your project. Apply it to build and run the new version. Your data stays on the volume.

The dashboard also says when a new release is out, with the command `vmbridge update`. That command is for VM Bridge
on your own computer. On Railway, apply the update in Railway instead.

A service with a volume stops before the new deploy starts, so VM Bridge is offline for a short while during an
update. T3 Code reconnects on its own.

## Differences from your own computer

- One address: the service's Railway domain, or a custom domain you add. No local network, Tailscale or Cloudflare
  Tunnel. **Settings**, **Addresses** also lists the container's own addresses, which only work inside it.
- No setup link. The first password comes from `VMBRIDGE_PASSWORD`.
- `vb opencode`, `vb codex`, `vb claude`, `vb pi`, `vb grok` and `vb droid` have no machine to sign themselves in on, so
  run `vb login` once on each computer with a pairing link from **Devices**.
- No machine to read skills or `AGENTS.md` from: upload skills and paste `AGENTS.md` and `CLAUDE.md` under
  **Skills**.
- Visitors all reach VM Bridge through Railway's proxy, so new browsers share one limit on login tries. A browser that
  logged in before has its own, until the password changes, so other people's wrong tries don't keep you out of it.
- Vast.ai, AWS and your own machines over SSH (experimental) work: the image has the `ssh` command they need. Docker (experimental) does not: there is none in the container.

## Cost

Railway bills VM Bridge by the CPU, memory and volume space it uses, as one small service that runs all the time. The
VMs are billed by their own providers, and VM Bridge puts them to sleep when they are idle.
