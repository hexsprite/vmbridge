# VM Bridge

![VM Bridge: T3 Code and OpenCode agents on cloud VMs](docs/social-preview.png)

VM Bridge runs your [T3 Code](https://github.com/pingdotgg/t3code) and
[OpenCode](https://opencode.ai) agents on cloud VMs. Repositories share VMs, idle VMs sleep, and
they wake when you send a message. It's free and open source, and you only pay your cloud provider.

Docs: [vmbridge.ordinity.com/docs](https://vmbridge.ordinity.com/docs)

Supported by [Instabox](https://go.instabox.sh/vmbridge), our recommended VM provider.
[Sign up for Instabox](https://go.instabox.sh/vmbridge) to get started.

On a budget? Agent37 is the cheapest provider VM Bridge supports.
[See Agent37 pricing](https://www.agent37.com/pricing?ref=vmbridge).

## Features

- Works with Instabox (recommended), Agent37 (cheapest), boxd, Daytona, Boat, Railway, E2B, Freestyle,
  Superserve, Vast.ai, microsandbox, Cubicle, bead and ComputeSDK (one key for 34 more), several at once.
- Your agents, on any cloud, and you can leave whenever you like: move a VM to another provider with its
  threads, repositories and unpushed files.
- VMs sleep when idle and wake when you send a message, so you only pay for what runs.
- Repositories share VMs with room, and VM Bridge makes a new one only when none has room.
- Add a `vb-init.sh` to a repository and its new VMs start with the tools it installs, the code and its packages. A `vb-warm.sh` can build its caches there too.
- VM Bridge can [pick each VM's provider and size](docs/PROVIDERS.md#pick-the-vm-for-me) by price, speed and what the
  project needs. Off until you turn it on in Settings.
- One dashboard for providers, GitHub, agent sign-ins, devices and your VMs.
- Environment variables, skills and your `AGENTS.md` / `CLAUDE.md` reach every VM.
- Monthly spending budget with a warning at 80%.
- A message on your phone or in Slack when a thread needs you, finishes or fails.
- Provider keys, sign-ins and saved conversations are encrypted in the database. That protects a copy of the
  database file alone: the key is in the same folder, `~/.vmbridge`, unless you set `VMBRIDGE_ENCRYPTION_KEY`.
- Reach it over Tailscale, Cloudflare Tunnel or your local network, or deploy it to Cloudflare
  Workers or Railway.

## Install

macOS and Linux:

```sh
curl -fsSL https://raw.githubusercontent.com/vkpdeveloper/vmbridge/main/install.sh | sh
```

This installs `vmbridge` (and `vb` as a short name) in `~/.local/bin`. Run `vmbridge update` to
update: it only installs programs that GitHub confirms were built by this repository's release workflow
from `main`. If the new version does not start, the version before comes back with its data.

Or run it on Cloudflare with no machine of your own:

[![Deploy to Cloudflare](https://deploy.workers.cloudflare.com/button)](https://deploy.workers.cloudflare.com/?url=https://github.com/vkpdeveloper/vmbridge)

See [docs/cloudflare.md](docs/cloudflare.md).

Or run it on Railway, with its own HTTPS address:

[![Deploy on Railway](https://railway.com/button.svg)](https://railway.com/deploy/vm-bridge?utm_medium=integration&utm_source=button&utm_campaign=vm-bridge)

See [docs/railway.md](docs/railway.md).

## Get started

1. Run `vmbridge` and open the setup link it prints.
2. Set a dashboard password, add a provider and sign in your agents.
3. Scan the last step's QR code with T3 Code, or paste its link there as a remote environment. For
   OpenCode, Codex, Claude Code, Pi, Grok Build or Droid in your terminal, run `vb opencode`, `vb codex`,
   `vb claude`, `vb pi`, `vb grok` or `vb droid` in a repository instead.

Pair more devices under **Settings**, **Devices**.

## Commands

```
vmbridge [run] [--host <address>] [--port 3774]   Start in this terminal
vmbridge start                                    Start the background service again after a stop
vmbridge stop                                     Stop, including the background service
vmbridge update [--check]                         Install the latest release and restart
vmbridge backup [<file>]                          Save the database and its key in one private file
vmbridge service install [--host] [--port]        Run in the background at login
vmbridge service uninstall                        Remove the background service
vmbridge menubar                                  Add VM Bridge to the menu bar (macOS)
vmbridge password                                 Set a new dashboard password
vmbridge opencode [--branch <name>]               Open OpenCode on a VM, in a new worktree
vmbridge opencode resume [<id>]                   Open a worktree again, picked from a list
vmbridge codex [--branch <name>]                  Open Codex on a VM, in a new worktree
vmbridge codex resume [<id>]                      Open a worktree again, picked from a list
vmbridge claude [--branch <name>]                 Open Claude Code on a VM, in a new worktree
vmbridge claude resume [<id>]                     Open a worktree again, picked from a list
vmbridge pi [--branch <name>]                     Open Pi on a VM, in a new worktree
vmbridge pi resume [<id>]                         Open a worktree again, picked from a list
vmbridge grok [--branch <name>]                   Open Grok Build on a VM, in a new worktree
vmbridge grok resume [<id>]                       Open a worktree again, picked from a list
vmbridge droid [--branch <name>]                  Open Droid on a VM, in a new worktree
vmbridge droid resume [<id>]                      Open a worktree again, picked from a list
vmbridge resume [<id>]                            Open any agent's session again, picked from a list
vmbridge ls                                       List the VMs
vmbridge new [--provider <id>] [--size <id>]      Make a VM
vmbridge wake <vm>                                Wake a VM, by its name or ID
vmbridge sleep <vm> [--force]                     Put a VM to sleep
vmbridge rm <vm> [--yes] [--force]                Delete a VM
vmbridge exec [--vm <vm> | --rm] -- <command...>  Run a command on a VM, and exit with its exit code
vmbridge port [<local port>:]<port> [<vm>]        Reach a web server on a VM at localhost
vmbridge cp <file> <vm>:<path> [--force]          Copy a file to a VM, or from one with <vm>:<file> <path>
vmbridge shell <vm>                               Open a shell on a VM
vmbridge login <pairing link>                     Sign this terminal in to another VM Bridge
```

`vb codex`, `vb claude`, `vb pi`, `vb grok` and `vb droid` take your settings along, such as the model and effort.
`vb codex`, `vb claude` and `vb droid` also take your permission mode, and `vb pi`, `vb grok` and `vb droid` your theme.
Your own environment variables, hooks, MCP servers, plugins and permission rules stay on your computer.
Those the repository sets, as in its `.claude/settings.json`, are part of its files and apply on the VM, so
open only repositories you trust.
All of them go on working on the VM when your laptop closes.

`vb resume` lists every agent's sessions in the repository, with the last prompt, the branch and its pull request. Type
to search, and Enter opens one in its own agent. Listing wakes no VM. A session you never sent a prompt in is removed
when you close it, unless its worktree holds work. The others stay until nobody used them for 14 days, and longer while
they hold work that is not pushed.

Pi uses the OpenCode key from **Accounts**. For another provider, add its key under **Environment variables**, such as
`OPENROUTER_API_KEY`, or run `/login` in Pi, once on each VM. Pi is installed on a VM the first time you run `vb pi` there.

Grok Build uses `XAI_API_KEY` from **Environment variables**. Without one it shows a code to sign in with, once on each
VM. It is installed on a VM the first time you run `vb grok` there.

Droid needs a Factory account. It uses `FACTORY_API_KEY` from **Environment variables**, or shows a code to sign in with,
once on each VM. It is installed on a VM the first time you run `vb droid` there. Droid copies sessions to Factory's
website unless `cloudSessionSync` is off in its settings, which `vb droid` takes along.

`ls`, `new`, `wake`, `sleep` and `rm` take `--json` for scripts. They wait until the VM is ready, asleep or gone,
and exit with 1 when that failed, with the reason on stderr. `sleep` and `rm` refuse while an agent works on the VM,
unless you add `--force`. Every device paired with full access to all projects can use them.

`vb exec -- bun test` runs `bun test` on this repository's VM, in a new checkout of your current branch as `origin` has
it, so push first. Its output and exit code are the command's. `--vm` runs it on a VM you name, in `/workspace`, and `--rm`
on a new VM that is deleted afterwards. The command gets no input, its output has to be text, and Ctrl+C stops it. The VM
stays awake until it ends. Exit code 125 means VM Bridge could not run it. For pipes, run a shell:
`vb exec -- sh -c 'bun test | tail'`.

`vb port 5173` makes a dev server on port 5173 of an awake VM answer at `localhost:5173`, for programs on this computer
only, until you press Ctrl+C. When that port is taken here, put a free one in front: `vb port 5174:5173`. When several VMs
have a server on it, add the VM's name. An open page does not keep its VM awake.

`vb cp build.log vm-3f2a1c:` copies a file to a VM, and `vb cp vm-3f2a1c:app/build.log .` copies one from it. A sleeping VM
wakes for it. Paths on the VM start at `/workspace`, or with `~/` at its home folder. The copy keeps the file's permissions
and never replaces a file unless you add `--force`. It copies single files: use Git to move code.

`vb shell vm-3f2a1c` opens a shell on a VM in `/workspace`, waking it first, and exits with the shell's exit code. The VM
stays awake while a command runs in it. At an idle prompt it goes to sleep as usual, and the next key wakes it. When the
connection drops or you close the window, the shell ends with what runs in it, as with SSH.

A CI job signs in with two variables: `VMBRIDGE_URL`, VM Bridge's address, and `VMBRIDGE_TOKEN`. `vb token ci` prints a token
for these commands only, which you can remove under **Devices**. The routes behind them are on the
[API page](https://vmbridge.ordinity.com/docs/api).

Data lives in `~/.vmbridge` (set `VMBRIDGE_HOME` to move it).

`vmbridge backup` works while VM Bridge runs. The file holds your saved keys and sign-ins together with the
encryption key that opens them, so keep it private. There is no restore command yet: VM Bridge deletes VMs
it does not know, so one started from an old backup would delete the VMs made since.

Three providers are experimental. Each shows under **Accounts** only when VM Bridge starts with its flag (on `run` or
`service install`) or with its variable set to `1`:

- AWS, on EC2 instances you already have: `--enable-aws-provider`, `VMBRIDGE_ENABLE_AWS_PROVIDER`
- Docker, on the computer VM Bridge runs on: `--enable-docker-provider`, `VMBRIDGE_ENABLE_DOCKER_PROVIDER`
- Your own Linux machines, over SSH: `--enable-ssh-provider`, `VMBRIDGE_ENABLE_SSH_PROVIDER`

See [docs/PROVIDERS.md](docs/PROVIDERS.md).

## Menu bar app

On a Mac, VM Bridge can live in the menu bar: your VMs, sessions, secrets and devices, and notifications when a
session needs you or a VM has trouble.

```sh
vmbridge menubar
```

This puts the app in `~/Applications` and opens it, and `vmbridge update` keeps it up to date. It finds the VM Bridge
running on the same Mac, and connects to deployments on Cloudflare, Railway or another machine by their address. It
asks for the dashboard password once and keeps it in the Keychain until you sign out. After an update that changes the
app, macOS asks whether it may still read that password. Allow it, or type the password in the app again.

While the app is signed in to the VM Bridge on the same Mac, notifications come from the app, and turning them off in
its settings turns them off. When it is closed, signed out or not allowed to notify, VM Bridge shows them itself.

To build it from source, with [Rust](https://rustup.rs) and Xcode's command line tools, run
`apps/menubar/bundle.sh --install`.

## OpenCode connections

Open a project's OpenCode address from the dashboard and sign in as `opencode` with the project
password. An authenticated `POST /api/pair` also creates a single-use code valid for five minutes.
Opening `/auth/connect/<code>` in a browser signs it in, until it goes unused for 30 days. An API client receives a session token instead.
Changing the project password revokes those sessions. Removing a device ends the ones
`vb opencode` gave it. Projects on one VM share the same OpenCode
and Codex servers and filesystem. The project and worktree select the default directory.

In a browser, each project's OpenCode opens at its own address, apart from the dashboard. The
OpenCode app and `vb opencode` work with any of VM Bridge's addresses.

- On the computer that runs VM Bridge, open the project's `localhost` or `127.0.0.1` address and
  follow the link to its own, `http://oc-<id>.localhost:3774`. Safari can open it on macOS 26 or
  later.
- Anywhere else, such as your local network, Tailscale, a tunnel, Railway or Cloudflare Workers, set
  `VMBRIDGE_OPENCODE_DOMAIN` to a bare domain such as `oc.example.com` in the server environment or
  Worker variables. Route `*.oc.example.com` to the bridge with wildcard DNS and TLS, preserving the
  hostname and WebSocket upgrades. Use the new project addresses in the dashboard.

The dashboard links to what listens on a VM, such as a dev server, in the VM's details. Each port of
each VM opens at an address of its own in the same way, `http://port-<port>-<vm>.localhost:3774` or
under your domain.

The bridge checks for active sessions, jobs and shells before idle sleep. It wakes the VM ahead of
scheduled OpenCode automations when the budget allows. Active event triggers keep the VM awake.

## More

- [Docs](https://vmbridge.ordinity.com/docs): shared VMs, sleep, skills, addresses, encryption and
  more
- [docs/PROVIDERS.md](docs/PROVIDERS.md): sizes and notes for each provider
- [docs/cloudflare.md](docs/cloudflare.md): running on Cloudflare Workers
- [docs/railway.md](docs/railway.md): running on Railway
- [docs/T3-COMPATIBILITY.md](docs/T3-COMPATIBILITY.md): which T3 Code methods and routes VM Bridge supports

## Sponsors and supporters

[![Greptile: The War on Bugs](https://www.greptile.com/badge.svg)](https://www.greptile.com/?utm_source=oss_badge&utm_medium=readme&utm_campaign=greptile_for_open_source)

## License

[MIT](LICENSE)
