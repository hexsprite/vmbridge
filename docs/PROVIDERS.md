# Providers

VM Bridge runs every VM through `@opencoredev/sandbox-sdk` 1.6.0. You can add several providers and use them at once.

| | Agent37 | Boat | boxd | ComputeSDK | Cubicle | Daytona | E2B | Freestyle | Instabox | microsandbox | Railway | Superserve | Vast.ai | AWS (experimental) | Docker (experimental) | SSH (experimental) | bead |
|---|---|---|---|---|---|---|---|---|---|---|---|---|---|---|---|---|---|
| Sizes (vCPU/GB) | 2/4, 4/8, 4/16, 4/32 | 2/4, 4/8, 8/16, 16/32 | 1/4, 2/8, 4/16, 8/32 | 1/2, 2/4, 4/8, 8/16, 16/32, 32/64 | 2/4, 4/8, 8/16, 16/32 | 1/1, 2/4, 4/8 | 2/2, 2/4, 4/4, 4/8, 8/8 | 2/4, 4/8, 8/16, 16/32, 32/64 | 2/4, 4/8, 8/16, 16/32, 32/64 | 2/4, 4/8, 8/16, 16/16, 32/32 | 1/2, 2/4, 4/8, 8/8, 8/16, 24/24 | 2/4 | 1 GPU with 4+/8+, 8+/16+, 16+/32+, 32+/64+, 64+/128+ | the instance you picked | 2/4, 4/8, 8/16 | the machine you listed | 1/2, 2/4, 4/8, 8/16, 16/32 |
| Idle sleep | pause (memory kept) | stop (disk kept) | hibernate (memory kept) | files saved as a snapshot, then destroy (or pause, if you choose it) | pause (memory kept) | stop (disk kept) | pause (memory kept) | pause (memory kept) | pause (memory kept) | stop (disk kept) | checkpoint, then destroy | pause (memory kept) | stop (disk kept) | stop (disk kept) | pause (memory kept) | T3 and OpenCode stop (machine stays on) | pause (memory kept) |
| Wake | resume | resume | wake | new VM from the snapshot (new sandbox ID), or resume | resume | start | resume | resume | resume | start | new VM from checkpoint (new sandbox ID) | resume | start (a reboot, and only if the host's GPU is free) | start (a reboot) | resume (a start after the computer restarted) | start T3 again | resume |
| Default size | 4/8 | 2/4 | 2/8 | 4/8 | 4/8 | 2/4 | 4/4 | 4/8 | 4/8 | 4/8 | 2/4 | 2/4 | 4/8 | none | 2/4 | none | 4/8 |
| Default idle minutes before sleep | 5 | 30 | 5 | 5 | 5 | 5 | 5 | 5 | 5 | 30 | 5 | 5 | 30 | 5 | 5 | 30 | 5 |
| Snapshot | yes, and delete (a stopped copy) | yes, and delete | yes | none for new VMs (folders only, when a VM sleeps) | yes, and delete (disk only) | yes (files only) | yes, and delete | yes (memory and disk) | yes, and delete | yes, and delete (disk snapshot) | checkpoint (files only) | yes | not available | not used | yes, and delete (disk only) | not available | yes, and delete |
| T3 port reachable through | private preview, `X-Agent37-Key` header | preview host, `_port_auth` cookie | public default proxy | public preview URL | private preview, `X-Cubicle-Preview-Token` header | private preview, `X-Daytona-Preview-Token` header | public URL | public `*.style.dev` domain | public published port | public Service URL | public domain declared at create | private preview, token header | SSH tunnel | SSH tunnel | port on 127.0.0.1 | SSH tunnel | private preview, token header |
| Agent sign-ins | VM Bridge | VM Bridge | VM Bridge | VM Bridge | VM Bridge | VM Bridge | VM Bridge | VM Bridge | VM Bridge | VM Bridge | VM Bridge | VM Bridge | VM Bridge | VM Bridge | VM Bridge | VM Bridge | VM Bridge |
| GitHub | VM Bridge | VM Bridge | VM Bridge | VM Bridge | VM Bridge | VM Bridge | VM Bridge | VM Bridge | VM Bridge | VM Bridge | VM Bridge | VM Bridge | VM Bridge | VM Bridge | VM Bridge | VM Bridge | VM Bridge |
| Provider safety net if VM Bridge is down | auto-sleep after 60 min without traffic through the VM's URLs | auto-stop 12 h after start, pushed back while agents work | auto-suspend after 60 min idle | deleted after the longest run you set (12 h by default), pushed back while agents work where the provider allows | auto-pause after 60 min without commands, file transfers or preview traffic | auto-stop after 60 min without preview or toolbox traffic | auto-pause 60 min after start or wake, pushed back while agents work | auto-pause after 60 min without network traffic | auto-suspend after 30 min idle | auto-stop after 60 min idle | none | auto-pause after 12 h awake | stops itself after 60 min with no SSH connection | stops itself after 60 min with no SSH connection (on-demand instances whose shutdown behavior is stop) | none | none | auto-pause 60 min after start or wake, extended when VM Bridge detects activity |
| Extra package | none | none | `@boxd-sh/sdk` | none | `@cubicle-hq/sdk` | none | none | none | none | `@microsandbox/agent-client` | `railway` | none | none (needs the `ssh` command) | `aws4fetch` (needs the `ssh` command) | none (needs Docker 25 or later) | none (needs the `ssh` command) | none |

Public previews (boxd, ComputeSDK, E2B, Freestyle, Instabox, microsandbox, Railway) expose the T3 server port. The T3 server requires its own bearer session token on every route, and only VM Bridge holds it. Each VM also opens OpenCode's server on port 4096 and a relay to dev servers on port 4797, both through the same route as T3. OpenCode answers only with the VM's OpenCode password, and the relay only with a header carrying that password.

Each provider lists its own sizes. Its default size is what new VMs on it get unless **Settings**, **New VM** or a repository rule picks another. A plan may allow fewer sizes than the provider lists (see the notes below), and the provider then refuses the bigger ones when a VM is created. Several repositories share a VM while it has room (see the README's Shared VMs section).

When a provider is down or full as a new VM is needed, the VM goes to another provider you added, the default one first, and the thread says so. A VM that exists stays where it is, since its files are at its provider, until you move it (see below). Your own computers (Docker and SSH) and the clouds never stand in for each other: one way would start to cost money and send code away from your computers, the other would run agents on them. A thread that needs Docker while Docker is stopped fails and says so, unless you added an SSH machine too. A repository rule that names a provider is kept to: it says where that repository's code may go, so the thread fails with the provider's reason instead. One that limits internet access or keeps a repository separate skips the providers that cannot. A VM you create yourself, in the dashboard or with `vb new`, goes to the provider you named, or the default one, and nowhere else. In case the provider made the VM all the same, VM Bridge looks for it for ten minutes and deletes it.

**Move to another provider**, in a VM's menu and details, copies everything in `/workspace` to a new VM and switches over once every file, repository and thread is checked. The VM keeps its ID, so T3 clients, OpenCode, links, webhooks and held messages go on as they were. The copy goes through VM Bridge to T3's port on both VMs, in compressed parts of 8 MB that neither VM keeps on its disk, so it works between any two providers and needs GNU tar on both. Up to the switch the old VM can go back to work at any moment, after a failure, a cancel or a restart of VM Bridge, and the new VM is deleted. After it, the old VM sleeps until it is deleted, and nothing can wake it. An AWS instance that has files of its own in `/workspace` is refused as a destination. Not run between live providers yet.

Agent37, Railway and Daytona take an optional region in **Accounts**. It is for new VMs: VMs you already have stay, sleep and wake where they are. Base snapshots stay in the region they were made in, so a new region builds them again, and no VM is created on that provider until the first one is done. Railway and Daytona publish no price by region, and Agent37 costs more outside the US (see its note below).

**Settings** also has each provider's idle minutes before sleep. SSH defaults to 30, as your machine costs nothing more awake. Boat, microsandbox and Vast.ai default to 30 too, as waking them takes 20 to 65 seconds and 25 more minutes awake cost about 1 to 2 cents. An idle time saved before each provider had its own stays in force on all of them until it is changed.

The snapshot of a repository with a setup script holds its code, so who can use one matters. By default a snapshot belongs to the account, organization, workspace or environment whose key made it, and none is public. Members of the same [Boat](https://docs.boat.dev/snapshots/templates.md) organization or [Instabox](https://instabox.sh/docs/machines/snapshots) workspace can start machines from it. On [boxd](https://docs.boxd.sh/guides/snapshots) one of a private machine is only its maker's. Boat needs a share code before another account can use one, and [E2B](https://docs.e2b.dev/faq/public-templates) an explicit publish. VM Bridge does neither. Checked in the providers' docs, not live. Superserve, microsandbox and Agent37 do not say it outright.

**Limited internet access** (a repository rule) is offered only where the SDK's adapter sets a list of hosts on a new VM, from a snapshot too, and checks that the provider took it: E2B, Superserve and boxd. VM Bridge asks the provider again on every wake, before the VM gets any sign-in, and puts it back to sleep when the limit is not confirmed. In SDK 1.6.0 the others cannot be relied on: Freestyle allows everything or nothing, Agent37 refuses a list for a VM made from a snapshot, Daytona's and microsandbox's adapters send one but do not check it (and VM Bridge creates VMs there through their APIs itself), boxd's driver for Cloudflare Workers sets none, and the rest have no such setting.

## Pick the VM for me

Off by default. With it on (**Settings**, **VMs**), VM Bridge picks the provider and size of each new VM instead of using the default provider. It compares every provider you added, and with ComputeSDK every provider behind it. A repository rule still wins for what it sets: with only a provider in the rule, VM Bridge picks the size, and the other way around. **New VM** in the dashboard still makes exactly what you ask for.

- **Provider**: the lowest cost of an hour's work. That is the hourly price, five hours asleep at the asleep price, and the time to wake and to build a project, counted at $5 an hour. Prices are the published ones, or ComputeSDK's live ones. Build times come from ComputeSDK's weekly tests, which do not say the VM size (VM Bridge takes it as 4 vCPU), and wake times from VM Bridge's own live runs. The wakes you see count more the more of them there are. A provider whose last two tries failed goes last for a day.
- **When one fails**: VM Bridge deletes the VM that did not start and tries the next, up to four providers. The last one can stay in the dashboard with its error, for you to try again or delete. With ComputeSDK, its own pick comes last.
- **Size**: each provider's size in Settings is the usual one. A project goes up when it was seen to need more memory, or before that when its files look like a big build (such as 300 Rust files), and down to half when two weeks or more show it needs little. VM Bridge never goes above 32 GB by itself.
- **More memory for a VM you have**: on ComputeSDK, a VM saved as a snapshot wakes at a bigger size when its project needs it, and agents get a skill to ask for more memory in the middle of a task. The VM then restarts within a few minutes and the session goes on. A bigger VM costs more. On other providers a VM keeps its size, and the next new VM is bigger.
- **Asking in a message**: a thread's first message can ask for a machine, such as "use 16 GB" or "run this on Modal". If there is none, the thread runs on a usual one and says so. VM Bridge reads the message for this and does not store it.
- **ComputeSDK's providers**: the **Providers** list in its Accounts settings decides who may run your code. Left empty, all are compared except the ones that failed VM Bridge's tests (see below).
- **Your own machines** (AWS and SSH) are used only when a repository rule or a message names them. Docker and the clouds never stand in for each other here either.

A VM's details in the dashboard say why it was picked.

## Provider notes

- **Agent37** (cheapest, [pricing](https://www.agent37.com/pricing?ref=vmbridge)): VM Bridge uses Agent37's `default` instances (gVisor) in the US, from the `agent37-base` template: Debian 12 with Node 24 and git, checked live. Accounts can put new VMs in Europe or Mumbai instead. Agent37 has only its `vm` type there (a full virtual machine), at 2.5 times the CPU and memory price and the same disk price, so VM Bridge reads each VM's type when it wakes and costs use that VM's own price. These regions have not run live yet, and `/workspace` there relies on Agent37's docs, which say files anywhere on the disk survive a sleep, stop and start. Commands run as root. T3 is reached at the port's own address, `https://<id>-<port>.agent37.app`, with the workspace API key in an `X-Agent37-Key` header. Agent37's edge removes that header before it forwards the request, so the VM never sees the key, and the address never expires. The SDK's own preview is a signed link that lasts 1 hour by default and 7 days at most, too short for the one T3 connection VM Bridge keeps while a VM is awake. Sleep saves the VM's memory, and in the live run T3 was still running after the wake. Agent37 says a wake rarely boots fresh instead (`memory_not_restored`), and VM Bridge then starts T3 again, as after any reboot. A VM asleep for long may be moved to cold storage, and its wake then takes a few seconds more. Only `/home/node` is the instance's billed disk (4, 6, 12 or 24 GB, growing with the size). VM Bridge keeps checkouts, T3 and its data in `/workspace`, on a separate 10 GB system disk that Agent37 keeps through sleep, stop and start and does not bill (10 GB free on a new VM, checked live). Agent37's `update` call resets that disk, and VM Bridge never calls it. A snapshot is a copy of the VM that Agent37 keeps stopped, paying for its disk. Removing the provider deleted its base snapshot in the live run. Safety net: VM Bridge turns on Agent37's auto-sleep after 60 minutes with no traffic through the VM's URLs or its command API. VM Bridge's 5 s ping on the T3 socket is traffic, so it never fires while VM Bridge holds the VM. Billing is a prepaid wallet charged per minute, with $5 of free credit once a card is added. Until the first top-up, at most 32 GB of memory may be awake at once (sleeping and stopped VMs do not count), and a create needs one day of the VM's running price in the wallet.
- **AWS** (experimental, shown only when VM Bridge starts with `--enable-aws-provider` or `VMBRIDGE_ENABLE_AWS_PROVIDER=1`, or once added): VM Bridge never launches or terminates an EC2 instance. You give it an access key, a region and the instances it may use, picked from cards that show each one's state, machine (type, vCPU, memory, architecture, disk), addresses, zone, whether a VM holds it, and the on-demand price, or a Spot badge for spot instances, whose price moves. A card warns about a one-time spot instance, which AWS cannot stop, and a running instance with no public address. A new VM claims a picked instance no VM holds by tagging it `vmbridge` (the SDK key and labels, as JSON), starts it, and sets it up like any VM: T3 at the set version, agents, sign-ins, repositories. The VM takes the instance's `Name` tag as its name, when it has one, and shows its instance type instead of a size; new AWS VMs ask for no size. Its card says Starting rather than Creating, and Release rather than Delete: releasing the VM stops the instance and removes the tag, so it is free for the next VM. Settings shows no size for AWS: each VM is the instance it starts. A new repository shares an AWS VM another repository uses, asleep or not, whatever size its rule or the settings ask for. Once every picked instance has a VM, VM Bridge asks AWS for no other: new threads and repositories share the least busy AWS VM, with a note when it is full. With no VM to share, a new VM fails with a full-plan error until you pick more or delete a VM. Sleep is a stop (disk kept, memory gone) and wake is a start, so T3 starts again on every wake. VM Bridge signs in over SSH as the SSH user (default `ubuntu`; `ec2-user` on Amazon Linux) with its own key, which it hands the instance through EC2 Instance Connect and then keeps in `~/.ssh/authorized_keys`. VM Bridge opens port 22 itself, to the computer it runs on and nothing else: it makes a security group of its own, `vmbridge-ssh`, in the instance's VPC, keeps its one inbound rule at that computer's public IPv4 address now (from `checkip.amazonaws.com`, replacing an older one, read again on every start and reconnect, so a laptop that moves to another network gets back in), and adds it to the instance's primary network interface next to the groups already there, which it never edits. Releasing the VM takes the group off again. Two VM Bridges on different computers using one VPC would each replace the other's address. A firewall on the instance itself (such as `ufw`) or a network ACL that blocks port 22 is beyond what the AWS key can change. Nothing else needs to be open, since T3, OpenCode and previews go through SSH tunnels. So AWS cannot run on Cloudflare Workers. On the first start after a claim, the boot script removes the T3 and OpenCode state a VM that held the instance before left, so threads never pass between VMs; checkouts stay and a VM of the same repository reuses them. The user needs passwordless `sudo` only if `/workspace` does not exist yet or tools are missing; without it, setup fails with the one command to run there once, such as `sudo mkdir -p /workspace && sudo chown <user>: /workspace`. Costs: each wake reads the instance's price (on-demand from the Price List API, or the zone's current spot price for spot instances), its EBS disks and its public IPv4 address, and usage bills each awake and asleep stretch at the price read then. Data transfer and snapshots are left out. Safety net: on on-demand instances whose shutdown behavior is stop, a small script shuts the instance down after 60 minutes with no SSH connection; spot instances and ones that would terminate get none. A one-time spot instance cannot be stopped, so AWS refuses its sleep. Spot instances: a wake AWS has no capacity for is tried again 3 times 5 seconds apart, then after 1 minute, then every 2 minutes, and a spot instance AWS stops connects again once AWS starts it. VM Bridge reads each awake spot instance's request status every 15 s, and when AWS marks it to be taken back (about 2 minutes ahead) it saves its threads, branches and files and sends a notification (in the browser, and through macOS on a Mac). Turns are not interrupted: T3 continues them once the VM is back. Messages sent while the instance is away wait for it and show in the thread. The boot script clears git lock files a stop left behind. The cards and the VM show AWS's spot placement score for the instance's zone next to the best zone in the region (read at most every 6 hours), and the VM shows the chance AWS stops it, from how often VM Bridge saw AWS take it back or refuse to start it in the last 7 days, and that score. The key needs `ec2:DescribeInstances`, `ec2:StartInstances`, `ec2:StopInstances`, `ec2:CreateTags`, `ec2:DeleteTags`, `ec2:DescribeInstanceAttribute`, `ec2:DescribeVolumes`, `ec2:DescribeSpotPriceHistory`, `ec2:DescribeSecurityGroups`, `ec2:CreateSecurityGroup`, `ec2:AuthorizeSecurityGroupIngress`, `ec2:RevokeSecurityGroupIngress`, `ec2:ModifyNetworkInterfaceAttribute`, `ec2-instance-connect:SendSSHPublicKey` and `pricing:GetProducts`. Without `ec2:DescribeInstanceTypes` the cards leave out memory, without `ec2:DescribeSpotInstanceRequests` they cannot warn about one-time spot instances, nor VM Bridge about one AWS is taking back, and without `ec2:GetSpotPlacementScores` and `ec2:DescribeAvailabilityZones` there is no placement score. Not run live yet.
- **Boat**: VM Bridge calls Boat's HTTP API itself (`providers/boat.ts`), not the SDK's Boat adapter, so it reads its token on every request. People connect Boat with **Connect Boat** in Accounts (OAuth with PKCE, through VM Bridge's one public Boat app, `providers/boat-sign-in.ts`), or paste an API key. Boat sends people back to `vmbridge.ordinity.com/boat/callback`, which shows the address of the install named in `state` and hands the code on only when the person clicks Continue: it cannot tell a real install from a fake one, and the app has no secret. Boat rotates refresh tokens, so one refresh runs at a time and saves the new tokens before using them. Boat's docs give no lifetime for an unused refresh token, so an hourly job refreshes any connection left unused for a day. It asks only for the scopes VM Bridge calls, including `account.read` to show which account is connected, but no `environment.read` (with `exec`, that also grants the environments' secrets). So a connected Boat cannot list environments: people pick one on Boat's page while connecting, and an API key still lists them. VMs keep the SDK's name encoding, so earlier VMs still list and connect. Secret environment variables and stdin go up as private files, never on the command line Boat keeps in its history. A connection asks for `sandbox.delete`, not `sandbox.delete-own`, so VMs an API key created before connecting stay deletable. Connections made before 1.1.17 hold `sandbox.delete-own`, and deleting such a VM tells the person to connect again. Agent and GitHub sign-ins a Boat environment passes in are cleared on the VM, like every provider's. Boat sells four machines (`small`, `default`, `large`, `xlarge`); new accounts need a $100 a month plan for 8 vCPU and $250 for 16 vCPU. The base snapshot is one of Boat's saved snapshots, which need the $100 plan or higher (accounts from before December 2026 keep them on any plan). Below that, Boat refuses it and new VMs start the slower way.
- **boxd**: reading a sleeping machine's labels wakes it, so the fleet listing uses the adapter's `listSleeping` and VM Bridge only connects when it means to wake. Sleep is boxd's hibernate, which writes memory to disk: boxd then bills only the disk the VM has written, where a paused VM also pays for its memory. Wake is boxd's `wake`, before anything connects, because `resume` refuses a hibernated machine. It also wakes VMs that VM Bridge before this change paused. Sleep and wake have run only against a fake built from boxd's docs since that change; the live results below are from when VM Bridge paused.
- **Daytona**: VM Bridge uses container sandboxes from Daytona's built-in `daytona-small`, `daytona-medium` and `daytona-large` snapshots. The largest, 4 vCPU, 8 GB and 10 GB of disk, is the most Daytona allows one sandbox. Containers cannot pause (only Daytona VM sandboxes can, and the `daytona-vm-*` snapshots are not offered in this account's regions), so sleep is a stop: files stay, memory and processes go, and T3 cold-starts on wake. VM Bridge creates sandboxes through Daytona's API with the SDK's labels, because the SDK always sends `target: "us"` (refused for orgs without that region) and resizes non-default sizes with an extra stop, resize and start. Leaving the target out uses the org's default region, set in the Daytona dashboard, unless you pick a region in Accounts (US or Europe), which VM Bridge then sends as the target. Start and delete answer 409 while a stop is still running, so wake and delete wait for it. Stopped sandboxes are archived after Daytona's default 7 days; starting an archived one restores its files from object storage first. Daytona secrets only swap API keys into outbound HTTPS headers, so agent sign-ins and GitHub come from VM Bridge.
- **Docker** (experimental, shown only when VM Bridge starts with `--enable-docker-provider` or `VMBRIDGE_ENABLE_DOCKER_PROVIDER=1`, or once added): VMs are containers from the `node:22-bookworm` image on the computer VM Bridge runs on, through the SDK's `local` adapter and Docker's own API (version 25 or later). There is nothing to fill in. VM Bridge finds the socket of Docker Engine, Docker Desktop, rootless Docker, OrbStack or Colima, or uses `DOCKER_HOST` when it is a `unix://` address. When Docker is missing, not running, too old or off limits, adding it in Accounts says which, and so does a VM that cannot wake. A container gets no host folders, no Docker socket and no host network. Its three ports (T3, OpenCode and the dev server relay) are published on 127.0.0.1 only. Its size is a hard limit on CPU and memory, and it can run at most 4,096 processes. It shares the computer's kernel, and its programs can reach the internet and whatever the computer can reach on its networks, so it holds back less than a cloud VM does. VM Bridge marks each container it makes, and touches no container or image without that mark. Commands run as root, and T3 does not start its browser as root, so agents cannot look at pages there. Sleep pauses the container: its programs stop using CPU, but its memory stays in use on the computer. Restarting Docker or the computer ends a sleeping container's programs and keeps its disk, and the next wake starts it again, with T3 starting fresh. VMs cost nothing, so a spent budget does not hold them back, and the Costs tab does not name Docker as a cheaper place for the same hours. Docker does not work when VM Bridge runs on Cloudflare Workers, on Railway or in a container.
- **E2B**: a template fixes CPU and memory, and E2B's `base` template has 512 MB, too little for T3 and the agents. The first time a size is used, VM Bridge builds a template for it from `base` in your account (such as `vmbridge-4cpu-4gb`), which took 10 to 15 s, and reuses it after that. These sizes fit E2B's default limit of 8 vCPU and 8 GB per sandbox. E2B's timeout kills a sandbox unless auto-pause is on, so VM Bridge turns auto-pause on: E2B then pauses the VM 60 minutes after it starts or wakes. Resuming does not reset that timeout, so VM Bridge sets it back to 60 minutes after every wake, and again on every idle sweep while agents work. E2B also caps how long a sandbox runs without a pause: 1 hour on the Hobby plan, 24 hours on Pro. A longer agent turn is paused there, with memory kept, and continues after the next wake. Paused sandboxes are kept until deleted. E2B's `base` image has Node 20.9, older than T3 needs (20.11), so setup installs its own Node 22 there.
- **Freestyle**: a VM is the size of the base snapshot it starts from, and Freestyle can only grow a VM, never shrink it, so each size starts from its own: `freestyle/ubuntu-sm` (2 vCPU, 4 GB), `freestyle/ubuntu` (4 vCPU, 8 GB), `freestyle/ubuntu-lg`, `-xl` and `-2xl` (up to 32 vCPU, 64 GB). They are the same image. The Free plan allows up to `freestyle/ubuntu`, Hobby up to `-lg` and Pro up to `-2xl`. Freestyle's plan deletes a VM 30 days after it last ran, so a VM asleep that long is gone and its projects get a new VM. The SDK's default 30 s deadline cut off one delete of a VM that had just run T3 (Freestyle finished the delete anyway), so VM Bridge gives Freestyle calls 2 minutes.
- **Instabox** (recommended, [sign up](https://go.instabox.sh/vmbridge)): the default template is `agent-browser`. Ports must be 1024 or higher (T3 uses 3773). The free plan allows one machine in any state (a paused one counts) and only 4 vCPU, 8 GB (`400 spec_not_allowed` for 2 vCPU, 4 GB, checked live), so 4 vCPU, 8 GB is the default. Pro allows up to 8 vCPU, 16 GB, Builder 16 vCPU, 32 GB and Team 32 vCPU, 64 GB. With one machine there is no room to build a base snapshot, and those builds fail with `429 quota_exceeded`, which the SDK retries for up to a minute first. A snapshot fixes the size of VMs made from it to its source's (`sizeLocked`), so VM Bridge names no size there. A snapshot of a running machine is like a power cut, so the base setup runs `sync` first. Deleting a snapshot leaves the machines made from it working.
- **SSH** (experimental, shown only when VM Bridge starts with `--enable-ssh-provider` or `VMBRIDGE_ENABLE_SSH_PROVIDER=1`, or once added): your own Linux machines, listed as `user@host` or `user@host:port`, one VM on each. They stay yours: VM Bridge never restarts or wipes one, never uses sudo itself, and keeps what it installs in `/workspace/.vmbridge`. When you add a machine, VM Bridge checks it and says what to run there if something is missing: Linux on x86 or Arm, bash, zsh or sh as the login shell, bash, curl, git, tar, coreutils, procps and util-linux, a `/workspace` folder the user can write to, and ports 3773, 4096 and 4797 free. It signs in with a key of its own, `~/.vmbridge/ssh/id_ed25519`, and gives the `ssh-copy-id` command that lets it in. A machine this computer's own ssh has connected to is held to the host key it had then. Any other is trusted the first time, and refused if its key changes later. `/workspace/.vmbridge/claim.json` says which VM has the machine. It appears in one step, so two VM Bridges never share a machine, and VM Bridge refuses one that has a `/workspace/.vmbridge` without its claim. T3, OpenCode and the dev server relay listen on 127.0.0.1 there and are reached through SSH tunnels, so only SSH has to be open. Use a machine, or at least a user, you set aside for this: agents can do anything that user can, and setup adds a line to the user's shell startup files and Git config that gives their shells VM Bridge's tools and sign-ins. Agents are told that the machine is yours. T3 finds the web servers running on a machine, so the ports in a VM's details can include your own. Sleep stops T3 and OpenCode, with what they started, and leaves the machine on. Dev servers an agent left running in the background can stay up. After the machine restarts, T3 starts again when VM Bridge next connects. A machine that is off or out of reach shows an error, and its VM and threads are kept. When its disk is full, VM Bridge clears its own caches there, and unlike on other providers it lists none of your folders to delete. Deleting the VM (**Release**) stops T3 and OpenCode and removes `/workspace/.vmbridge`, with the sign-ins, the VM's T3 threads and the worktrees T3 made for them. Everything else stays: the repositories in `/workspace`, VM Bridge's key in `authorized_keys`, and those two lines, which do nothing once the folder is gone. To delete the VM of a machine that is gone for good, take the machine off the list first. VMs count as free, so a spent budget does not hold them back. SSH does not work on Cloudflare Workers.
- **Superserve**: every template has 2 vCPU, 4 GB and 8 GB of disk, so there is one size. The SDK needs Python in the VM and the default `superserve/node-22` template has none, so VM Bridge uses `superserve/python-3.11` and installs Node itself. Superserve has no idle timer, only a cap on time awake that resets on every resume, so the safety net is a pause after 12 hours awake. Superserve's docs only say pause keeps "VM state". A check confirmed it keeps memory: a process started before a pause was still running after resume, and uptime carried on instead of restarting.
- **Vast.ai**: every VM gets one NVIDIA GPU. VM Bridge rents the cheapest verified, on-demand machine from Vast.ai's marketplace that fits the size (4+ vCPU, 8+ GB, 40 GB disk; 8+ vCPU, 16+ GB, 60 GB; 16+ vCPU, 32+ GB, 100 GB; 32+ vCPU, 64+ GB, 200 GB; 64+ vCPU, 128+ GB, 300 GB), and only machines its host offers for at least 14 days. The optional GPU model setting narrows the search and costs more than "Cheapest available". The optional max price per hour, in dollars, leaves out every offer that costs more. The search asks for hosts with at least 500 Mbps down, since every new VM downloads its image, Node, T3 and the agents. A machine whose container fails to start, or that never lets VM Bridge in over SSH, is left out of searches for a day, so the next VM does not rent the same broken machine first. VM Bridge remembers those machines until it restarts. Each time a VM wakes, VM Bridge reads what its host charges for that machine, running and stopped, and costs and the budget use those prices, without data transfer. The API key comes from https://cloud.vast.ai/manage-keys/. VM Bridge reaches each VM with the `ssh` command from the computer it runs on, so Vast.ai cannot run on Cloudflare Workers. It makes its own SSH key and adds it to the Vast.ai account. T3 and OpenCode are reached through SSH tunnels, so no ports are open to the internet. Sleep is a stop (disk kept, memory gone) and wake is a start, which reboots the VM. Asleep it pays only for its disk. Vast.ai bills per second from prepaid credit and stops instances at zero credit. Limits: a sleeping VM wakes only if its host's GPU is still free, so if someone else rented it meanwhile the wake fails and the VM has to wait or be deleted. Each host sets an end date on its machines (usually weeks to months), and a VM can be lost when it passes. Hosts are independent and can go offline. There are no snapshots, so base snapshots are not available. Containers have no systemd or Docker. Safety net: a small script in each VM stops it after 60 minutes with no SSH connection, using the key Vast.ai gives each container for itself, so a VM left awake while VM Bridge is down stops paying for its GPU within the hour.
- **microsandbox**: VM Bridge calls microsandbox Cloud's REST API (`https://api.microsandbox.dev/v1`) for lifecycle, disk snapshots and Services, and speaks the guest agent protocol over the API-key-authenticated WebSocket relay (`WS /v1/sandboxes/{id}/agent`) using the pure-JS `@microsandbox/agent-client` package instead of the native addon, so the same driver runs on Bun, compiled single-file binaries and Cloudflare Workers. Sandboxes boot from `ghcr.io/superradcompany/debian:12` with `/workspace` on an NVMe root disk (20 to 64 GB by size). Builder plans allow up to 16 vCPU and 16 GB; 32 vCPU, 32 GB (64 GB disk) requires Teams. The free trial allows 2 vCPU and 1 GB, too little for any size here. Settings pick between **Shared** compute (default: shared CPU with dedicated memory and disk at $0.007/vCPU-hour and $0.000375/GiB-hour) and **Performance** compute (dedicated CPU at $0.048/vCPU-hour and $0.003/GiB-hour); both bill $0.0000625/GiB-hour for the retained root disk, running or stopped. microsandbox Cloud has no memory pause, so sleep stops the sandbox (`POST /v1/sandboxes/{id}/stop`, keeping the root disk) and wake starts it again (`POST /v1/sandboxes/{id}/start`), cold-starting T3 like on Daytona. Stopping a sandbox also transitions its microsandbox Services to `disabled`, so wake re-enables them (`POST /v1/services/{slug}/enable`) after boot. Base snapshots stop the sandbox, capture a managed disk snapshot (`POST /v1/snapshots`, $0.08/GiB-month until deleted) and restart it; restores keep the snapshot's disk while applying the chosen size's CPU and memory. Previews create microsandbox Services (`sbx-<16 hex>-p<port>`) with permanent public HTTPS URLs, deleted when the sandbox is destroyed. Safety net: `idle_timeout_secs` stops an idle VM after 60 minutes if VM Bridge is down.
- **Cubicle**: VM Bridge uses `@cubicle-hq/sdk`, which only calls `fetch`, so the same driver runs on Bun and on Cloudflare Workers. A VM is a Box from the headless `debian-cloud` image, named `vmb-<VM ID>` and labelled with VM Bridge's labels and its key. Sizes are Cubicle's four, each with a fixed disk (40, 40, 80 and 160 GB). The pay-as-you-go plan allows 2 and 4 vCPU, Team adds 8 vCPU and Scale 16 vCPU, and Cubicle refuses a size the plan does not allow. Sleep is a pause that saves memory, so T3 and OpenCode are still running after a wake, and a paused Box costs nothing. On pay as you go, Cubicle deletes a Box that stays paused for 14 days, so a VM asleep that long is gone; Team and Scale keep it. Commands run as the `cubicle` user, who has passwordless sudo. Cubicle keeps each command's arguments for 7 days where every member of the organization can read them (it drops the environment and stdin when the command ends), so VM Bridge sends each command and its environment as a file only the VM's user can read, which removes itself as it starts; the arguments Cubicle keeps are `bash` and that file's path. Command output is kept there for 7 days too, so VM Bridge prints no sign-ins: a Codex sign-in the VM refreshed and T3's session token come back through files only the VM's user can read. Cubicle kills a cancelled command's whole process group. T3 is reached through a preview whose token goes in an `X-Cubicle-Preview-Token` header, which Cubicle removes before the request reaches the VM. The token is given once and making the preview again replaces it, so VM Bridge makes each port's preview once, keeps the token in memory, and makes it again after a sleep, a wake, a restart or an API key change. A token replaced elsewhere, as in Cubicle's dashboard, stops working until then. Cubicle reports a snapshot as complete while it still copies it to durable storage, and until then it refuses to delete the Box it came from (about 5 minutes after a base snapshot in the live run), or while a new Box is still being filled from it, so VM Bridge pauses that Box, which stops its cost, and tries the delete again for up to 15 minutes. The base snapshot can be used meanwhile, and the Box stays on record until it is gone. Two VM Bridge installs on one Cubicle organization must not share a VM, since each would replace the other's token. A request with the token wakes a paused Box, as on boxd. When no Cubicle host has room to start a paused Box (`503 capacity`), VM Bridge keeps trying, holds messages for it, and tells you when it is up, as on AWS. Base snapshots are disk only, taken while the Box runs after a `sync`, and survive the Box; pay as you go keeps 3 snapshots, enough for a base snapshot per allowed size and one being rebuilt. Safety net: Cubicle pauses a Box after 60 minutes without commands, file transfers or preview traffic; VM Bridge's ping on the T3 socket counts as traffic.
- **Railway**: no pause, and Railway's own idle timeout destroys the VM, so VM Bridge sets none. CPU and memory are fixed per client, so VM Bridge opens one client per size. The region picked in Accounts is set there too, for new VMs only: a checkpoint starts in the region it was made in and Railway refuses it any other, so VM Bridge names none when it wakes a VM or starts one from a base snapshot. Hobby allows up to 8 vCPU, 8 GB, and Pro up to 24 vCPU, 24 GB. Railway keeps checkpoints until they are deleted and the SDK has no delete, so VM Bridge deletes them with Railway's own SDK (`Sandbox.checkpoints` to find one by key, then `Sandbox.deleteCheckpoint`): after a wake from the checkpoint, and when a VM asleep as a checkpoint is deleted.
- **bead**: Add a bead organization API key in Accounts. VMs start at 4 vCPU and 8 GB by default, and sizes range from 1 vCPU and 2 GB to 16 vCPU and 32 GB. Sleep pauses a VM and keeps its disk and memory. A bead VM pauses after an hour unless VM Bridge extends its deadline. VM Bridge checks OpenCode activity when it would otherwise sleep or restart the VM. For OpenCode, set bead's idle minutes in Settings well below one hour so the activity check has time to extend the deadline. See [bead pricing](https://bead.run/pricing) for running and retained storage charges. Before switching to a VM Bridge version without bead support, keep the API key configured, delete your bead VMs through VM Bridge, and confirm they are gone from both VM Bridge and your bead account.
- **ComputeSDK**: a router. One key and one prepaid balance reach 34 providers through ComputeSDK's managed accounts; accounts you connected to ComputeSDK yourself are not used (every create sends `byok: "off"`). VM Bridge calls its REST API (`providers/computesdk-native.ts`) rather than the `computesdk` package, which cannot limit the managed providers of one create. **ComputeSDK options** in Accounts holds what the API lets a create choose, and is sent with every create, so your organization's own routing settings are never changed:
  - **Providers**: pick any, with their price at 4 vCPU, 8 GB, or leave it to ComputeSDK, which tries the next one when a provider refuses. Left to ComputeSDK, VM Bridge leaves out the ones that failed when tried live in December 2026: Isorun, Briq and Railway (every snapshot fails), Mosaic and Microsandbox (too little free disk for the tools), Groundbox (its image has 2.7 GB in the home folder, so most saves or wakes take too long), CodeSandbox (a VM can get stuck so that it cannot be deleted, and costs money until its longest run ends), Blaxel and Amber (VMs often stop answering), Miosa, Sandbox0 and SF Compute (do not run VM Bridge's commands). They can still be picked, and the list says what is wrong with each instead of its price.
  - **Choose by** ComputeSDK's ranking, the lowest price, or the order saved in ComputeSDK. **Region**, and whether to start elsewhere when it has no room. A VM saved as a snapshot wakes in the region set at that time. If its provider does not have that region, pick one it has or let VMs start anywhere. A paused VM wakes where it was. **Smallest disk** leaves out every provider that does not say how big its disk is.
  - **When a VM sleeps**: by default its files are saved as a ComputeSDK snapshot and the VM is deleted. A snapshot is an archive of folders, not a disk: VM Bridge saves `/workspace` and the home folder, so packages installed with `apt` are gone after a wake, and on Blaxel and Vercel the home folder is too. The tools (Node packages, agents, T3's runtime, about 2.8 GB) are left out and installed again on the wake, which is quicker than saving them. A VM wakes at the same provider, as its home folder fits that provider's image. ComputeSDK gives up on a save after about 4 minutes: a project of 1.6 GB and 106,000 files took 52 to 73 s, and 3.2 GB in large files still worked. When a save fails, the VM is paused if its provider can, and stays awake if not. **Pause it** keeps the whole disk, and with **programs too** the memory, but only some providers can, and ComputeSDK deletes a VM paused for 7 days. A VM with an hour or less of its longest run left, or whose pause fails, is saved as a snapshot all the same, without its `apt` packages and running programs. Lithosbox always saves instead, as pausing there costs more than running.
  - **Longest run without sleep**: ComputeSDK deletes a VM when its time is up and sets aside the price of all that time at create, so a long one needs more credit. VM Bridge extends the time where the provider allows it. Where it does not, it saves the VM 15 minutes before the end and goes on with it on a new machine, which stops what runs there for a moment, also in terminals. When the save fails, it is tried once more if there is time. After that the VM is paused where the provider can, which stops its time, and opening it tries again. Where it cannot, the VM runs on until it is deleted, and a notice says to push its work. If VM Bridge is off at that time, the VM and what is on it are deleted.
  - **Going back to an older VM Bridge**: a version without ComputeSDK does not start with a ComputeSDK VM on record, or one used that month (checked with 1.1.54), and cannot delete its VMs and snapshots. To be able to go back, stop VM Bridge before you update and copy its data folder (`VMBRIDGE_HOME` if you set it, else `~/.vmbridge`). To go back, push the work on every VM made since the copy, whichever provider it is on, as the older version does not know those VMs and deletes them. Then delete the ComputeSDK VMs in the new version, delete any `VM Bridge` snapshots left in ComputeSDK, stop it, and start the older version with the copy. This does not cover Cloudflare Workers, where the data is not in a folder.
  - **Addresses**: VM Bridge reaches T3 and OpenCode at the provider's own public address where that was seen to work (Agent37, Boat, E2B, Lithosbox, Modal, Novita, Orble, Promigence, Superserve, Tensorlake, Upstash and Vercel), and elsewhere through a tunnel ComputeSDK runs in the VM. A pause can end that tunnel: E2B's was still dead a minute after a wake. At times ComputeSDK starts no new tunnel for a while, and a VM that needs one then takes up to 3 minutes longer to start.
  - **New VMs** have no base snapshot. Saving 2.8 GB of tools ran into the 4 minute limit on every provider tried, and installing them takes 7 to 45 s.

## Checking a driver before a release

The sandbox SDK has its own checks for a provider: commands that run too long or are cancelled, stdin, files, background processes, previews, lookups and deletes. `bun test` runs them on the SSH, boxd (gRPC-web) and bead drivers, with a shell on this computer in place of the VM. To run them on a real account, put the provider's settings in a JSON file, such as `{"apiKey": "..."}`, and run:

```sh
VMBRIDGE_PROVIDER_FILE=key.json bun scripts/live.ts bead --checks
```

It makes about 20 VMs of the default size, one after another, and deletes each. It stops after 60 minutes (`--minutes` changes that) or on Ctrl-C, and then deletes what is left. If it is killed outright, the next run deletes those VMs first, so run it once at a time per account. It names any VM it could not delete. The last check starts a web server with Node, so it fails on an image without Node. On Daytona, the SDK creates VMs in the `us` region unless `DAYTONA_TARGET` names another. AWS is left out, because its VMs are your own machines and the checks delete files in `/workspace`.

`scripts/live.ts <provider>` without `--checks` tests VM Bridge as a whole on that provider: create, clone, sleep, wake and delete.

## Status

All seventeen drivers are built. ComputeSDK ran `scripts/live.ts computesdk` on 2026-12-24 without an agent turn, and OpenCode turns in a separate run (and is verified in `test:workerd`). AWS (experimental) has only run against fakes in unit tests. Docker (experimental) has not passed a full `scripts/live.ts` run: CI makes, uses, sleeps, wakes and deletes real containers with its driver (`apps/server/test/docker-live.test.ts`), without T3. SSH (experimental) has not either: its driver is tested against a real SSH server (`apps/server/test/ssh-machine.test.ts`) and with the SDK's own checks, without T3. All others have passed a full run. Cubicle ran `scripts/live.ts cubicle` on 2026-12-22 without an agent turn (and is verified in `test:workerd`). microsandbox ran `scripts/live.ts microsandbox` on 2026-12-19 without an agent turn (and is verified in `test:workerd`). Agent37 ran `scripts/live.ts agent37` on 2026-12-17 without an agent turn. E2B, Freestyle and Superserve ran `scripts/live.ts <provider> --agent` on 2026-11-21 with the same steps as below. On 2026-11-21, Boat, boxd, Instabox and Railway each ran `scripts/live.ts <provider> --agent` at medium size: create, clone, one short Codex turn, sleep, reads while asleep, a new message that wakes the VM, a second turn, the checkout still there, delete. Daytona was not set up for that round, so its results below are from its own earlier runs without an agent turn.

Verified live:

- Boat accepts `PATCH /sandboxes/{id}` with `ttlSeconds`, and it pushes back auto-stop. After `keepAlive`, Boat's `archiveAfter` (when the VM stops by itself) moved to 12 hours from the call. Boat's API reference says the same: the deadline becomes now plus `ttlSeconds`.
- Railway checkpoints keep the installed T3 runtime under `/workspace/.vmbridge`. After a wake from a checkpoint, the T3 package file still had its modification time from before the sleep, so setup found T3 installed and did not reinstall it.
- Railway checkpoints can be deleted. Over a sleep, wake, sleep, delete cycle, the environment's checkpoints went from 2 to 3, back to 2, to 3, and back to 2.

Still unverified:

- ComputeSDK: Claude Code and Codex turns. Only OpenCode has run there.
- Pick the VM for me: an agent asking for more memory by itself (the live run made the request for it), and picking among several providers' own accounts (only in unit tests, at published prices).
- boxd and Instabox safety-net idle timers do not suspend a VM while an agent turn is running. This needs a turn of 30 to 60 minutes.
- The Agent37, E2B, Freestyle, microsandbox and Superserve safety nets (60 minutes, or 12 hours on Superserve) have not been seen to fire. E2B accepted the timeout update VM Bridge sends on every wake.

### ComputeSDK live results (2026-12-24, 4 vCPU, 8 GB)

`scripts/live.ts computesdk` without `--agent` (the test VM Bridge had no agent sign-ins), with ComputeSDK choosing: it picked Superserve, and every step passed: first VM ready in 22 s, clone, sleep in 13 s, a read while asleep, wake in 26 s, the checkout still there. With Orble and Styne picked in the dashboard, the next VM started on Orble (ready in 19 s, sleep in 9 s, wake in 22 s), and the one asleep on Superserve still woke there.

A VM on Superserve with a longest run of 18 minutes, kept awake as by a program in a terminal, was moved 15 minutes before its end: saved in 13 s and ready on a new machine 25 s later, with its files in `/workspace` and the home folder, and T3 answering. A second one, whose saves were made to fail, was paused instead. After 18 minutes paused it woke in 26 s, and one on E2B in 34 s, both with their files and T3 answering. With **Pause it** and a pause of 5 s, E2B, Superserve, Orble, Promigence, Upstash, Sail, Archil, Daytona and Uno woke in 6 to 37 s, also with their files and the same T3 environment.

OpenCode, with a free model, ran on E2B and Superserve through VM Bridge. It wrote a program, ran it and committed the result. After a sleep, a message woke the VM on a new machine and the agent still knew the conversation. Then the longest run ended in the middle of a turn of 12 commands: VM Bridge moved the VM (79 s on E2B, 51 s on Superserve), and T3 went on with the turn by itself. Each command had run exactly once; the prompt told the agent to check a file for the next one if interrupted. On E2B, a VM with 1 hour got more time while the agent worked, up to about 4 hours in all. Superserve allows no extension.

With **Pick the VM for me** on and only ComputeSDK added, VM Bridge picked Orble out of 21 providers, with a VM ready in 26 s. A request for more memory moved it from 4 vCPU, 8 GB to 8 vCPU, 16 GB in 35 s, with its files, and it kept that size after a sleep. "Use 32 GB" in a first message gave the thread a 16 vCPU, 32 GB VM on Uno in 50 s. "Run this on Modal" could not be done with the test account's credit, so the thread ran on the Orble VM with a note.

Then the driver ran VM Bridge's own setup, T3, sleep and wake on every provider that can run them. Each one below came back with the same T3 environment and an uncommitted file in a repository. On the 16 where T3's databases were also checked after the wake, SQLite found them intact. Times are in seconds, from one run each.

| Provider | New VM (create, set up, start T3) | Sleep | Wake (create, set up, start T3) |
|---|---|---|---|
| Agent37 | 44 | 22 | 37 |
| Archil | 25 | 12 | 29 |
| Beam | 36 | 19 | 84 |
| Boat | 53 | 32 | 68 |
| Cloudflare | 30 | 15 | 38 |
| CodeSandbox | 64 | 31 | 62 |
| Daytona | 22 | 14 | 27 |
| E2B | 47 | 11 | 36 |
| Freestyle | 31 | 11 | 34 |
| Groundbox | 16 | 92 | 48 |
| Lithosbox | 27 | 11 | 21 |
| Modal | 29 | 26 | 20 |
| Namespace | 18 | 12 | 21 |
| Novita | 45 | 18 | 39 |
| Orble | 23 | 9 | 26 |
| Promigence | 21 | 13 | 21 |
| Sail | 30 | 11 | 32 |
| Sprites | 68 | 31 | 83 |
| Styne | 22 | 11 | 24 |
| Superserve | 23 | 15 | 25 |
| Tensorlake | 23 | 14 | 28 |
| Uno | 58 | 22 | 67 |
| Upstash | 28 | 15 | 26 |
| Vercel | 33 | 21 | 46 |

Groundbox passed one run of three: one save was still not done after 5 minutes, and one wake got no answer in 3 minutes. CodeSandbox passed, but its VM could not be deleted afterwards (`409 Sandbox is creating`) and kept costing money. The home folder did not come back on Vercel, as expected.

Setup on Tensorlake's image showed that npm 12 skips install scripts, which left Claude Code without its program. VM Bridge now allows that script by name on every provider.

### Cubicle live results (2026-12-22, medium size: 4 vCPU, 8 GB)

`scripts/live.ts cubicle` without `--agent` (the test VM Bridge had no agent sign-ins), two runs. The first asked for a VM while VM Bridge was still building the base snapshot, which VM Bridge refuses until the base is ready. It also showed that Cubicle refuses to delete the build Box while the new snapshot is still being stored, which left that Box running; the delete is now tried again until Cubicle allows it. The second passed every step: a VM from the base snapshot, clone, sleep, a read while asleep, wake with T3 still running, the checkout still there, delete. Removing the provider then deleted the base snapshot, and the organization was back to no VM Bridge Boxes or snapshots. Not seen in these runs: the 60 minute idle pause, and an agent turn.

| Step | Time |
|---|---|
| Base snapshot (create, install, snapshot) | 41 s |
| First VM ready (Box from the base snapshot, prepare, start T3) | 9.0 s, of which Cubicle's create is 7.8 s |
| Clone and register project | 1.6 s |
| Sleep (pause, memory saved) | 13.0 s |
| Wake (resume, prepare, T3 already running, socket open) | 8.0 s, of which Cubicle's resume is 6.1 s |

| Latency (ms) | p50 | p95 |
|---|---|---|
| Bridge-local `server.getConfig` | 0.7 | 2.4 |
| Bridge-local `GET /api/orchestration/shell` | 0.1 | 0.2 |
| VM `filesystem.browse` | 45 | 63 |
| VM `vcs.refreshStatus` | 166 | 176 |
| VM `vcs.refreshStatus` after the wake | 165 | 244 |
| Asleep: `vcs.refreshStatus` from VM Bridge's copy | 0.1 | 0.5 |

### Agent37 live results (2026-12-17, medium size: 4 vCPU, 8 GB)

`scripts/live.ts agent37` without `--agent` (the test VM Bridge had no agent sign-ins), two runs. The first asked for a VM while VM Bridge was still building the base snapshot, which VM Bridge refuses until the base is ready. The second passed every step: a VM from the base snapshot, clone, sleep, reads while asleep, wake with T3 still running, the checkout still there, delete. Removing the provider then deleted the base snapshot, and the account was back to 0 instances.

| Step | Time |
|---|---|
| Base snapshot (create, install, copy, stop) | 40 s |
| First VM ready (copy of the base snapshot, prepare, start T3) | 13.0 s |
| Clone and register project | 2.1 s |
| Sleep | 2.3 s |
| Wake (resume, prepare, T3 already running, socket open) | 6.0 s, of which Agent37's resume is 2.4 s |

| Latency (ms) | p50 | p95 |
|---|---|---|
| Bridge-local `server.getConfig` | 1.3 | 2.0 |
| Bridge-local `GET /api/orchestration/shell` | 0.2 | 0.2 |
| VM `filesystem.browse` | 281 | 359 |
| VM `vcs.refreshStatus` | 1028 | 1651 |
| VM `vcs.refreshStatus` after the wake | 840 | 1296 |
| Asleep: `vcs.refreshStatus` from VM Bridge's copy | 0.1 | 0.4 |

### Boat live results (2026-11-21, medium size, `base` environment)

`scripts/live.ts boat --agent`, one run. Everything listed under Status passed. `keepAlive` (the `ttlSeconds` PATCH) took 0.4 to 0.6 s.

| Step | Time |
|---|---|
| First VM ready (create, install, start T3) | 23.1 s |
| Clone and register project | 1.8 s |
| First agent turn | 8.6 s |
| Sleep (stop request) | 0.8 s |
| Wake on a new message (resume, prepare, until T3 took the message) | about 20.7 s |
| Second agent turn | 3.7 s |

| Latency (ms) | p50 | p95 |
|---|---|---|
| Bridge-local `server.getConfig` | 1.0 | 2.3 |
| Bridge-local `GET /api/orchestration/shell` | 0.2 | 0.2 |
| VM `filesystem.browse` | 189 | 192 |
| VM `vcs.refreshStatus` | 601 | 924 |
| VM `orchestration.getThreadProjection` | 196 | 198 |
| Asleep: `getThreadProjection` from VM Bridge's copy | 0.5 | 1.5 |

### boxd live results (2026-11-21, medium size)

`scripts/live.ts boxd --agent`, one run. Everything listed under Status passed.

| Step | Time |
|---|---|
| First VM ready (create, install, start T3) | 29.1 s |
| Clone and register project | 1.2 s |
| First agent turn | 8.7 s |
| Sleep (pause) | 0.3 s |
| Wake on a new message (resume, prepare, until T3 took the message) | about 8.5 s |
| Second agent turn | 2.8 s |

| Latency (ms) | p50 | p95 |
|---|---|---|
| Bridge-local `server.getConfig` | 1.1 | 4.2 |
| Bridge-local `GET /api/orchestration/shell` | 0.2 | 0.3 |
| VM `filesystem.browse` | 162 | 207 |
| VM `vcs.refreshStatus` | 827 | 1221 |
| VM `orchestration.getThreadProjection` | 176 | 184 |
| Asleep: `getThreadProjection` from VM Bridge's copy | 0.5 | 3.3 |

### Daytona live results (2026-11-21, `eu` region, medium size)

`scripts/live.ts daytona`, two runs, no agent turn. Create, clone, sleep, a read while asleep, wake, and the checkout survived.

| Step | Time |
|---|---|
| Daytona create (API until `started`) | 1.0 to 1.5 s |
| First VM ready (create, install, start T3) | 16 to 19 s |
| Clone and register project | 1.0 s |
| Sleep (stop request) | 0.3 s (Daytona finishes the stop about 2 s later) |
| Wake (start, prepare, cold-start T3) | 10 to 11 s, of which Daytona start is about 1.8 s |

| Latency (ms) | p50 | p95 |
|---|---|---|
| Bridge-local `server.getConfig` | 0.8 to 1.0 | 1.4 to 3.8 |
| Bridge-local `GET /api/orchestration/shell` | 0.1 | 0.2 to 0.3 |
| VM `filesystem.browse` | 156 to 158 | 160 to 161 |
| VM `vcs.refreshStatus` | 372 to 504 | 520 to 622 |
| Raw Daytona preview GET | 156 | 159 |
| Raw Daytona toolbox command | 203 | 218 |

### E2B live results (2026-11-21, medium size: 4 vCPU, 4 GB)

`scripts/live.ts e2b --agent`, two runs. The first failed in setup: E2B's `base` image has Node 20.9 and T3 needs 20.11, which setup did not check. After the fix, the second run passed everything listed under Status. The `vmbridge-4cpu-4gb` template was built in the first run, so the ready time below does not include a template build. Most of it is setup downloading Node and installing T3 and the agents.

| Step | Time |
|---|---|
| First VM ready (create, install, start T3) | 95.3 s |
| Clone and register project | 1.6 s |
| First agent turn | 8.8 s |
| Sleep (pause) | 1.2 s |
| Wake on a new message (resume, prepare, until T3 took the message) | 16.0 s |
| Second agent turn | 4.1 s |

| Latency (ms) | p50 | p95 |
|---|---|---|
| Bridge-local `server.getConfig` | 0.9 | 2.2 |
| Bridge-local `GET /api/orchestration/shell` | 0.1 | 0.2 |
| VM `filesystem.browse` | 278 | 280 |
| VM `vcs.refreshStatus` | 780 | 1066 |
| VM `orchestration.getThreadProjection` | 531 | 550 |
| Asleep: `getThreadProjection` from VM Bridge's copy | 0.5 | 2.1 |

### Freestyle live results (2026-11-21, 4 vCPU, 8 GB)

`scripts/live.ts freestyle --agent`, two runs. Both passed every step up to the delete. In the first run the delete hit the SDK's 30 s deadline, though Freestyle did delete the VM. The second run, with a 2 minute deadline, deleted it cleanly. The step times are from the second run.

| Step | Time |
|---|---|
| First VM ready (create, install, start T3) | 61.2 s (60.2 s in the first run) |
| Clone and register project | 1.9 s |
| First agent turn | 10.3 s |
| Sleep (pause) | 0.9 s |
| Wake on a new message (resume, prepare, until T3 took the message) | 8.3 s (8.1 s in the first run) |
| Second agent turn | 2.7 s |

| Latency (ms) | p50 | p95 |
|---|---|---|
| Bridge-local `server.getConfig` | 1.1 | 3.1 |
| Bridge-local `GET /api/orchestration/shell` | 0.2 | 0.3 |
| VM `filesystem.browse` | 218 | 233 |
| VM `vcs.refreshStatus` | 965 | 1377 |
| VM `orchestration.getThreadProjection` | 237 | 243 |
| Asleep: `getThreadProjection` from VM Bridge's copy | 0.4 | 2.0 |

### Superserve live results (2026-11-21, 2 vCPU, 4 GB, `superserve/python-3.11`)

`scripts/live.ts superserve --agent`, one run. Everything listed under Status passed.

| Step | Time |
|---|---|
| First VM ready (create, install, start T3) | 55.2 s |
| Clone and register project | 2.1 s |
| First agent turn | 5.7 s |
| Sleep (pause) | 4.6 s |
| Wake on a new message (resume, prepare, until T3 took the message) | 15.7 s |
| Second agent turn | 3.4 s |

| Latency (ms) | p50 | p95 |
|---|---|---|
| Bridge-local `server.getConfig` | 1.0 | 2.0 |
| Bridge-local `GET /api/orchestration/shell` | 0.2 | 0.3 |
| VM `filesystem.browse` | 320 | 323 |
| VM `vcs.refreshStatus` | 655 | 821 |
| VM `orchestration.getThreadProjection` | 331 | 565 |
| Asleep: `getThreadProjection` from VM Bridge's copy | 0.3 | 1.3 |

### Instabox live results (2026-11-21, medium size)

`scripts/live.ts instabox --agent`, two runs. Everything listed under Status passed. The step times below are from the second run, made with the fixed live script. The first run's wake time was estimated from a gap in the log and was wrong. The latencies are from the first run.

| Step | Time |
|---|---|
| First VM ready (create, install, start T3) | 22.1 s |
| Clone and register project | 1.4 s |
| First agent turn | 7.8 s |
| Sleep (pause) | 1.4 s |
| Wake on a new message (resume, prepare, until T3 took the message) | 10.5 s |
| Second agent turn | 1.7 s |

| Latency (ms) | p50 | p95 |
|---|---|---|
| Bridge-local `server.getConfig` | 1.3 | 3.7 |
| Bridge-local `GET /api/orchestration/shell` | 0.2 | 0.2 |
| VM `filesystem.browse` | 229 | 232 |
| VM `vcs.refreshStatus` | 660 | 880 |
| VM `orchestration.getThreadProjection` | 238 | 244 |
| Asleep: `getThreadProjection` from VM Bridge's copy | 0.4 | 0.7 |

### microsandbox live results (2026-12-19, default size: 4 vCPU, 8 GB, 40 GB disk, Shared compute)

`scripts/live.ts microsandbox` without `--agent` (the test VM Bridge had no agent sign-ins), two runs. The first failed after wake while waiting for T3's readiness URL because stopping a microsandbox sandbox transitions its microsandbox Services to `disabled` and starting the sandbox leaves them disabled. After updating `startSandbox` and `previewUrl` to re-enable disabled Services (`POST /v1/services/{slug}/enable`), the second run passed every step: base snapshot build, VM from the base snapshot, clone, sleep, reads while asleep, wake with T3 restarted and the checkout intact, and delete. Removing the provider deleted the base snapshot, leaving 0 test sandboxes, 0 test snapshots and 0 test Services in the account.

| Step | Time |
|---|---|
| Base snapshot (create, install, stop, capture disk snapshot) | 75 s |
| First VM ready (from base snapshot: 16.6 s create + 6.7 s prepare, Service, start T3) | 23.6 s |
| Clone and register project | 1.3 s |
| Sleep (stop request) | 0.4 s |
| Wake (24.3 s start and re-enable Service, 1.1 s prepare, 8.8 s cold-start T3, 0.9 s socket and config) | 35.1 s |

| Latency (ms) | p50 | p95 |
|---|---|---|
| Bridge-local `server.getConfig` | 0.8 | 1.7 |
| Bridge-local `GET /api/orchestration/shell` | 0.1 | 0.2 |
| VM `filesystem.browse` | 113 | 183 |
| VM `vcs.refreshStatus` | 315 | 429 |
| VM `vcs.refreshStatus` after the wake | 322 | 339 |
| Asleep: `vcs.refreshStatus` from VM Bridge's copy | 0.1 | 82.3 |

### Railway live results (2026-11-21, medium size)

`scripts/live.ts railway --agent`, one run, then two sleep, wake, sleep and delete cycles through the dashboard API. Everything listed under Status passed, and every checkpoint those runs made was deleted. In a third cycle the first wake of a new VM failed about 74 s after create. Its error was not captured and it did not happen again in the next two cycles. The failed wake put the VM back to sleep as a checkpoint, and the next wake restored it.

| Step | Time |
|---|---|
| First VM ready (create, install, start T3) | 56 to 80 s (65.2 s in the agent run) |
| Clone and register project | 2.5 s |
| First agent turn | 11.9 s |
| Sleep (checkpoint, then destroy) | 7 to 8.8 s |
| Wake (new VM from the checkpoint, prepare, cold-start T3) | 47 to 65 s (47.4 s in the agent run) |
| Second agent turn | 6.0 s |

| Latency (ms) | p50 | p95 |
|---|---|---|
| Bridge-local `server.getConfig` | 1.3 | 4.4 |
| Bridge-local `GET /api/orchestration/shell` | 0.2 | 0.2 |
| VM `filesystem.browse` | 225 | 230 |
| VM `vcs.refreshStatus` | 1124 | 1688 |
| VM `orchestration.getThreadProjection` | 245 | 265 |
| Asleep: `getThreadProjection` from VM Bridge's copy | 0.5 | 2.1 |

An earlier Railway run (2026-11-21, small size, no agent turn) took 57.2 s to the first VM, 8.8 s to sleep and 45.1 s to wake.

### Vast.ai live results (2026-11-30, small size, GTX 1070 at $0.058 an hour)

`scripts/live.ts vast` without `--agent` (the test VM Bridge had no agent sign-ins), one run: create, T3 installed and started, clone, sleep, reads while asleep, wake, the checkout still there, delete. A separate script drove the driver directly: commands with stdin, environment and a timeout, `nvidia-smi`, file write, read, stat, list and delete, a server inside the VM reached through the SSH tunnel before and after a sleep, files kept across the sleep, and the idle safety-net script running with the container's own key. A third run started OpenCode the way `vb opencode` does, in a new worktree, then created and listed a session through VM Bridge's OpenCode address with the project password (a wrong one got 401). That run used a placeholder OpenCode key, so no agent turn. All the runs together cost about $0.03 of credit.

| Step | Time |
|---|---|
| Rent and boot (cheapest offer to SSH answering) | 35 to 50 s |
| First VM ready after boot (prepare, install, start T3) | 47.6 s |
| Clone and register project | 1.9 s |
| Sleep (stop, until Vast.ai reports it stopped) | 22 to 29 s |
| Wake (start, container boots, T3 answering) | 47 to 65 s |
| OpenCode in a new worktree, from asking to ready, on a new VM | 98 to 101 s |

| Latency (ms) | p50 | p95 |
|---|---|---|
| VM `filesystem.browse` | 264 | 515 |
| VM `vcs.refreshStatus` | 561 | 1068 |
| Asleep: `vcs.refreshStatus` from VM Bridge's copy | 0.6 | 19.2 |

Found live: right after a start, Vast.ai still reports the stopped container's `exited` for up to a minute, so a wake waits through it. A data folder with a long path, such as one under macOS's temporary folder, is too long for SSH's shared connection socket, so there each command opens its own connection. On one RTX 4090 host, sshd refused every key with "bad ownership or modes for file /root/.ssh/authorized_keys": the VM's start script now sets those files' owner and mode, and a VM whose SSH still refuses VM Bridge 3 minutes after it runs is deleted and the next offer rented. The script's fix has not been seen working on that host yet, as it was not for rent again.

## Not supported

Sandboxer is not added yet. The SDK supports it (pause that usually keeps memory, an idle pause of up to 7 days, Boat's machine sizes), but the test account refuses every create with `402 payment_method_required`, even a small VM with default options, so it could not be tested live. Its idle pause would be the safety net, and its default auto-stop one hour after start would need turning off, since it stops a VM mid-turn.
