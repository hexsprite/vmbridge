<!--
VM Bridge's template on Railway's marketplace. Its overview is everything below this comment: paste it into the
template's overview in Railway's template composer. The headings follow the layout Railway's composer requires. The
guide for people deploying it is railway.md.

The template is named VM Bridge, in the AI/ML category, with the description "Run T3 Code and OpenCode agents on cloud
VMs that sleep when idle." (Railway allows 25 to 75 characters). It has one service, named VM Bridge, with the VM
Bridge logo (apps/web/src/assets/logo.svg) as its icon and the template's:

- Source: this repository, main branch. Railway builds the Dockerfile at its root.
- Variables, each with the description from the table in railway.md:
    VMBRIDGE_PASSWORD=${{secret(24)}}
    VMBRIDGE_ENCRYPTION_KEY=${{secret(43, "abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789+/")}}=
    VMBRIDGE_PUBLIC_URL=https://${{RAILWAY_PUBLIC_DOMAIN}}
    PORT=3774
    RAILWAY_DEPLOYMENT_DRAINING_SECONDS=30
- Volume: mounted at /data.
- Networking: a generated HTTP domain on port 3774.
- Deploy: healthcheck path /dashboard, one replica, Serverless off.
-->

# Deploy and Host VM Bridge on Railway

VM Bridge runs your T3 Code and OpenCode agents on cloud VMs. Repositories share VMs, idle VMs sleep, and they wake
when you send a message. One dashboard manages your VM providers, GitHub, agent sign-ins and devices. It's free and
open source: you pay for this service and for the VMs while they run.

## About Hosting VM Bridge

VM Bridge is one small, always-on server. It keeps T3 Code's connections open, starts VMs at your providers, puts idle
ones to sleep and wakes them when a message arrives, so it needs to stay running and reachable from wherever you
work. This template builds VM Bridge from its GitHub repository and runs it with a volume for its SQLite database, a
generated dashboard password, a generated encryption key for the provider keys and sign-ins it saves, and an HTTPS
address. Open that address, log in, add a provider and sign in an agent, then pair T3 Code with a link from the
dashboard. The VMs themselves run at your providers, billed by them.

## Common Use Cases

- Run coding agents on cloud VMs from T3 Code on any computer, without keeping a machine of your own on.
- Share VMs across repositories, with idle VMs asleep until you send the next message.
- Open OpenCode, Codex, Claude Code, Pi, Grok Build or Droid on a VM in a new worktree with `vb opencode`,
  `vb codex`, `vb claude`, `vb pi`, `vb grok` or `vb droid`.
- Keep a monthly spending budget across providers, with a warning at 80%.
- Use Railway itself as a VM provider, next to Instabox, Daytona, E2B and others.

## Dependencies for VM Bridge Hosting

- A VM provider account: Instabox (recommended), [Agent37](https://www.agent37.com/pricing?ref=vmbridge) (cheapest), boxd, Daytona, Boat,
  Railway, E2B, Freestyle, Superserve, Kubi or Vast.ai
- T3 Code or OpenCode on your computer
- Optional: a GitHub account, for private repositories

### Deployment Dependencies

- [VM Bridge on GitHub](https://github.com/vkpdeveloper/vmbridge)
- [VM Bridge docs](https://vmbridge.ordinity.com/docs)
- [Deploying VM Bridge on Railway](https://github.com/vkpdeveloper/vmbridge/blob/main/docs/railway.md)
- [T3 Code](https://github.com/pingdotgg/t3code)
- [OpenCode](https://opencode.ai)

### Implementation Details

- `VMBRIDGE_PASSWORD`: your first dashboard password, generated when you deploy. Change it later in the dashboard's
  Settings.
- `VMBRIDGE_ENCRYPTION_KEY`: encrypts the provider keys and sign-ins VM Bridge saves, generated when you deploy. Keep
  a copy, since without it they can't be read.
- `VMBRIDGE_PUBLIC_URL`: the service's Railway address, which pairing links use. Change it if you add a custom domain.
- A volume at `/data` keeps VM Bridge's database across deploys.

## Why Deploy VM Bridge on Railway?

Railway is a singular platform to deploy your infrastructure stack. Railway will host your infrastructure so you
don't have to deal with configuration, while allowing you to vertically and horizontally scale it.

By deploying VM Bridge on Railway, you are one step closer to supporting a complete full-stack application with
minimal burden. Host your servers, databases, AI agents, and more on Railway.
