import { ArrowRight01Icon, CloudUploadIcon, GithubIcon } from "@hugeicons/core-free-icons";
import { HugeiconsIcon } from "@hugeicons/react";
import type { Metadata } from "next";
import Link from "next/link";
import { Fragment } from "react";
import { Footer, Nav } from "@/components/Chrome";
import { ProviderLogo } from "@/components/brand";
import { Command, CopyPrompt } from "@/components/CopyButton";
import { Block, Code, List, Table } from "@/components/Prose";
import type { DocsGroup } from "@/components/DocsNav";
import { DocsAside, DocsContents, DocsSection, sectionNumbers } from "@/components/DocsPage";
import { Topology } from "@/components/Topology";
import { copy } from "@/lib/copy";
import { agent37PricingUrl, commands, deployToCloudflare, deployToRailway, github, install, instaboxSignUpUrl, providers, vmLatency } from "@/lib/data";
import { agentPrompt } from "@/lib/prompt";
import { openGraph, site } from "@/lib/site";
import { cloudflareButton, innerPad, primaryButton, railShell, railwayButton, secondaryButton } from "@/lib/styles";

const title = "VM Bridge docs: install, providers, sleep and wake";
const description =
  "Install VM Bridge on macOS or Linux, add a cloud provider, then pair T3 Code or run vb opencode. How VMs are shared, sleep and wake, and where your data lives.";

export const metadata: Metadata = {
  title: { absolute: title },
  description,
  alternates: { canonical: "/docs" },
  openGraph: { ...openGraph, url: "/docs", title, description },
};

const groups: DocsGroup[] = [
  {
    label: "Start",
    sections: [
      { id: "overview", title: "Overview" },
      { id: "install", title: "Install" },
      { id: "deploy-cloudflare", title: "Deploy to Cloudflare" },
      { id: "deploy-railway", title: "Deploy on Railway" },
      { id: "run", title: "Run" },
      { id: "setup", title: "Set up the dashboard" },
      { id: "pair", title: "Pair T3 Code" },
      { id: "notifications", title: "Notifications" },
      { id: "opencode", title: copy.opencode.title },
      { id: "terminal", title: "VMs from a terminal" },
      { id: "exec", title: "Run a command on a VM" },
    ],
  },
  {
    label: "How it works",
    sections: [
      { id: "flow", title: "How a request flows" },
      { id: "placement", title: "Where repositories run" },
      { id: "setup-scripts", title: "Setup scripts" },
      { id: "sleep", title: "Sleep and wake" },
      { id: "providers", title: "Providers" },
      { id: "move", title: "Move to another provider" },
    ],
  },
  {
    label: "Agents",
    sections: [
      { id: "sign-in", title: "Agent sign-ins and GitHub" },
      { id: "env", title: "Environment variables" },
      { id: "skills", title: "Skills" },
      { id: "instructions", title: "Instructions" },
    ],
  },
  {
    label: "Network",
    sections: [
      { id: "network", title: "Addresses and Tailscale" },
      { id: "cloudflare", title: "Cloudflare Tunnel" },
    ],
  },
  {
    label: "Security",
    sections: [
      { id: "security", title: "Data and security" },
      { id: "encryption", title: "Encryption" },
    ],
  },
  {
    label: "Help",
    sections: [
      { id: "troubleshooting", title: "Troubleshooting" },
      { id: "develop", title: "Develop" },
    ],
  },
];

const numbers = sectionNumbers(groups);

function Section({ id, title, children }: { id: string; title: string; children: React.ReactNode }) {
  return (
    <DocsSection id={id} number={numbers.get(id)} title={title}>
      {children}
    </DocsSection>
  );
}

export default function Docs() {
  return (
    <>
      <Nav />
      <div className={railShell}>
        <header className={`${innerPad} py-14 lg:py-20 xl:grid xl:grid-cols-12 xl:items-end xl:gap-x-16`}>
          <div className="xl:col-span-6 motion-safe:animate-[rise_600ms_cubic-bezier(0.22,1,0.36,1)_backwards]">
            <div className="font-mono text-[13px] text-faint">
              {copy.docs.eyebrow} <span className="text-white/20">/</span> v{site.version}
            </div>
            <h1 className="display mt-4">{copy.docs.title}</h1>
            <p className="mt-4 max-w-[36rem] text-pretty text-[17px] text-muted-foreground">{copy.docs.body}</p>
          </div>
          <div className="mt-8 min-w-0 xl:col-span-6 xl:mt-0 motion-safe:animate-[rise_600ms_cubic-bezier(0.22,1,0.36,1)_80ms_backwards]">
            <Command text={install} />
            <div className="mt-4 flex flex-wrap gap-2">
              <Link href="/faq" className={`${primaryButton} group`}>
                {copy.docs.faq}
                <HugeiconsIcon icon={ArrowRight01Icon} size={15} className="transition-transform duration-150 group-hover:translate-x-0.5" />
              </Link>
              <CopyPrompt prompt={agentPrompt} />
              <a href={github} className={secondaryButton}>
                <HugeiconsIcon icon={GithubIcon} size={15} />
                {copy.nav.github}
              </a>
            </div>
          </div>
        </header>

        <div className="border-t border-white/10 lg:grid lg:grid-cols-[15rem_minmax(0,1fr)]">
          <DocsAside groups={groups} />

          <main className="min-w-0 divide-y divide-white/10">
            <DocsContents groups={groups} />

            <Section id="overview" title="Overview">
              <p>
                VM Bridge runs <strong>T3 Code</strong> and <strong>OpenCode</strong> agents on cloud VMs. Pair an unchanged T3 Code app with VM
                Bridge once, or run <Code>vb opencode</Code> in a repository. VM Bridge creates, wakes and sleeps VMs on your sandbox provider, and
                sends each repository and thread to the right one.
              </p>
              <List
                items={[
                  "Repositories share VMs. A repository goes on a VM that has room, and VM Bridge makes a new VM only when none does. A busy repository spreads over up to 4 VMs.",
                  "A VM sleeps after it has been idle for a set time, and wakes when you send a message or an OpenCode prompt.",
                  "Several providers at once: Instabox (recommended), Agent37 (cheapest), boxd, Daytona, Boat, Railway, E2B, Freestyle, Superserve, Vast.ai, microsandbox, Cubicle, bead and ComputeSDK. Pick one per repository, or let new VMs use the default.",
                  "Everything is set up from a web dashboard behind one password: provider keys, GitHub, agent sign-ins and device pairing.",
                  "T3 Code needs no changes. To the app, VM Bridge looks like a single T3 server.",
                  "vb opencode opens OpenCode in your terminal while the agent works in its own worktree on a VM.",
                ]}
              />
            </Section>

            <Section id="install" title="Install">
              <p>
                VM Bridge runs on macOS and Linux. You need an account with one of the supported providers (we recommend{" "}
                <a href={instaboxSignUpUrl} target="_blank" rel="noreferrer" className="text-foreground underline underline-offset-4">
                  Instabox
                </a>
                , and{" "}
                <a href={agent37PricingUrl} target="_blank" rel="noreferrer" className="text-foreground underline underline-offset-4">
                  Agent37
                </a>{" "}
                is the cheapest), and T3 Code on the devices you want to
                pair, or OpenCode 2 on the computers you run <Code>vb opencode</Code> from. One command installs the server, the dashboard and the
                command line, as one file in <Code>~/.local/bin</Code> with <Code>vb</Code> as a short name:
              </p>
              <Block>{install}</Block>
              <p>
                Then run <Code>vmbridge</Code> and open the setup link it prints. To update later, run <Code>vmbridge update</Code>. It
                only installs programs that GitHub confirms were built by VM Bridge&apos;s own release workflow.
              </p>
              <p>
                If the new version does not start within about a minute, the version before comes back with its data, and the update says why. The
                version before is kept as <Code>vmbridge.previous</Code>. Before a new version changes the database, it saves a copy in{" "}
                <Code>~/.vmbridge/backups</Code>, and the last three stay there. Don&apos;t put one back yourself once the new version has worked:
                VM Bridge deletes VMs it does not know, so it would delete the ones made since the copy.
              </p>
              <p>To build from source instead, with Bun 1.4.4 or newer:</p>
              <Block>{`git clone https://github.com/vkpdeveloper/vmbridge
cd vmbridge
bun install
bun run compile        # dist/vmbridge
./dist/vmbridge`}</Block>
            </Section>

            <Section id="deploy-cloudflare" title="Deploy to Cloudflare">
              <p>
                No machine of your own? Run VM Bridge on Cloudflare Workers instead. You need a Cloudflare account, and the free Workers plan is
                usually enough. The deploy screen asks for a dashboard password and an encryption key.
              </p>
              <a href={deployToCloudflare} target="_blank" rel="noopener noreferrer" className={cloudflareButton}>
                <HugeiconsIcon icon={CloudUploadIcon} size={15} />
                Deploy to Cloudflare
              </a>
              <p>
                <a href={`${github}/blob/main/docs/cloudflare.md`} className="text-foreground underline underline-offset-4">
                  The Cloudflare guide
                </a>{" "}
                covers the secrets, what gets deployed, limits and cost.
              </p>
            </Section>

            <Section id="deploy-railway" title="Deploy on Railway">
              <p>
                Or run VM Bridge on Railway, as one always-on service with its own HTTPS address. The template generates the dashboard password
                and the encryption key, and keeps VM Bridge&apos;s data on a volume. Railway bills the service for what it uses.
              </p>
              <a href={deployToRailway} target="_blank" rel="noopener noreferrer" className={railwayButton}>
                {/* eslint-disable-next-line @next/next/no-img-element -- tiny static mark */}
                <img src="/providers/railway.svg" alt="" className="size-4" draggable={false} />
                Deploy on Railway
              </a>
              <p>
                <Link href="/docs/railway" className="text-foreground underline underline-offset-4">
                  The Railway guide
                </Link>{" "}
                has the setup steps, the variables, updates and how it differs from running VM Bridge on your own computer.
              </p>
            </Section>

            <Section id="run" title="Run">
              <Table
                head={["Command", "What it does"]}
                rows={commands.map((c) => [
                  <code key="c" className="font-mono text-[13px] sm:whitespace-nowrap">
                    {c.command}{" "}
                    {/* On phones the line wraps between options, never inside one at its hyphens. */}
                    {c.args.split(" [").map((arg, i) => (
                      <Fragment key={i}>
                        {i > 0 ? " " : null}
                        <span className="whitespace-nowrap text-faint">{i > 0 ? `[${arg}` : arg}</span>
                      </Fragment>
                    ))}
                  </code>,
                  c.does,
                ])}
              />
              <p>
                On first start in a terminal, VM Bridge prints a one-time setup link for each address. It opens onboarding, where you choose a{" "}
                <strong>dashboard password</strong> of at least 8 characters. The link only goes to a terminal, never to a log, so for the
                background service set <Code>VMBRIDGE_PASSWORD</Code> for the first start, or run <Code>vmbridge password</Code>.
              </p>
              <p>
                Data lives in <Code>~/.vmbridge</Code>. Set <Code>VMBRIDGE_HOME</Code> to move it. The background service uses launchd on macOS and
                systemd on Linux, and writes its log to <Code>~/.vmbridge/vmbridge.log</Code>.
              </p>
              <Command text="vmbridge service install --port 3774" />
              <p>
                On Linux, the systemd user service runs only while you are logged in. To keep it running after you log out, run{" "}
                <Code>loginctl enable-linger $USER</Code>.
              </p>
            </Section>

            <Section id="setup" title="Set up the dashboard">
              <p>
                Open <Code>/dashboard</Code> on any address VM Bridge printed and log in with your password. Accounts has three tabs.
              </p>
              <List
                items={[
                  <>
                    <strong>Providers.</strong> Add one or more providers and paste their keys. VM Bridge checks each key before saving it. The first one you add is the default.
                  </>,
                  <>
                    <strong>GitHub.</strong> Set a default token and optional tokens for specific repository owners so agents can clone, push and open pull requests. Every VM gets them, so give each an expiry date and only the repositories your VMs work on.
                  </>,
                  <>
                    <strong>Agent sign-in.</strong> Sign in to Codex with ChatGPT and to Claude with your Claude account, or add a token or an OpenCode key.
                  </>,
                ]}
              />
              <p>
                Under <strong>Settings</strong>, <strong>VMs</strong> you choose the size for new VMs (by default each provider&apos;s own default,
                listed under Providers below), how many idle minutes before its VMs sleep (5 by default, 30 on Boat, microsandbox and Vast.ai), and the T3 version to install on VMs. Left
                empty, VMs take each T3 release once it is 3 days old: VM Bridge checks every hour and rebuilds its base snapshots, while new VMs keep
                starting from the previous ones. A version you enter does not wait 3 days, such as one with an urgent fix. Clear it later and VMs stay
                on it until a newer release is 3 days old. A VM updates T3 just before it sleeps, so you never wait for it. When a new model needs a
                newer Claude Code or Codex, VMs update that once their threads stop. New VMs get the Claude Code, Codex and OpenCode versions that came
                with your VM Bridge release, and an agent already on a VM is never moved back. Under{" "}
                <strong>Repositories</strong> you can send a repository to a given provider and VM size, give it a setup script or variables of its own, give each of its threads a new VM, limit what it reaches on the internet, or keep it separate.
              </p>
            </Section>

            <Section id="pair" title="Pair T3 Code">
              <p>
                The last step of onboarding shows a pairing link and its QR code. For more devices, name each one under{" "}
                <strong>Settings</strong>, <strong>Devices</strong> and create a link. In T3 Code, add a remote environment and paste the link.
              </p>
              <List
                items={[
                  "Each link works once and expires after 15 minutes.",
                  "Pairing swaps the link for a token that only that device holds. VM Bridge stores a hash of it.",
                  "Choose full access or view only, for all projects or some. A view only device reads threads and files, but can't send messages, wake VMs or open terminals.",
                  "A device for some projects sees only those, and gets no terminals or VM commands. With full access, its agents can still reach other projects on the same VM.",
                  "Remove a device under Settings, Devices to sign it out right away. To change what it can do, remove it and pair it again.",
                  "Devices also lists the browsers signed in to the dashboard, each with a button to end it, and 90 days of sign-ins, failed sign-ins and changes to devices and secrets.",
                ]}
              />
            </Section>

            <Section id="notifications" title="Notifications">
              <p>
                T3&apos;s own phone alerts do not work through VM Bridge: they need T3 Connect on the machine T3 runs on. Instead, under{" "}
                <strong>Settings</strong>, <strong>Notifications</strong>, give VM Bridge an address. It sends one message when a thread needs an
                approval or an answer, finishes or fails.
              </p>
              <Table
                head={["Send to", "Address"]}
                rows={[
                  ["ntfy, a free phone app", <Code key="n">https://ntfy.sh/your-topic</Code>],
                  ["Slack", "An incoming webhook"],
                  [
                    "Webhook",
                    <>
                      Any address that takes a POST with JSON: <Code key="t">title</Code>, <Code key="x">text</Code> and <Code key="u">url</Code>
                    </>,
                  ],
                ]}
              />
              <p>
                A message holds the project&apos;s name, the thread&apos;s title and a link that opens the thread in T3 Code, on any device paired
                with VM Bridge. Messages and code are never sent. Anyone who knows an ntfy topic can read it, so pick a long, random name. The
                address is encrypted, and the dashboard shows only its host. A message that could not be sent shows up in Logs.
              </p>
            </Section>

            <Section id="opencode" title={copy.opencode.title}>
              <p>{copy.opencode.body}</p>
              <Command text={copy.opencode.run} />
              <List items={[...copy.opencode.runNotes]} />
              <p>{copy.opencode.connect}</p>
              <ol className="list-decimal space-y-2 pl-5">
                {copy.opencode.steps.map((step) => (
                  <li key={step}>{step}</li>
                ))}
              </ol>
              <p>{copy.opencode.terminal}</p>
              <Command text={copy.opencode.command} />
              <List items={[...copy.opencode.notes]} />
            </Section>

            <Section id="terminal" title="VMs from a terminal">
              <p>
                List, make, wake, sleep and delete VMs from any terminal or script signed in to VM Bridge. On the computer VM Bridge runs on, it
                finds VM Bridge on any port and signs itself in. On another, run <Code>vb login</Code> once with a pairing link from Devices.
              </p>
              <Table
                head={["Command", "What it does"]}
                rows={[
                  [<Code key="ls">vb ls</Code>, "Lists the VMs with their state, provider, size and repositories."],
                  [<Code key="new">vb new --provider boat --size 4x8</Code>, "Makes a VM. Leave both out for your default provider and size."],
                  [<Code key="wake">vb wake vm-3f2a1c</Code>, "Wakes a VM and waits until it is ready."],
                  [<Code key="sleep">vb sleep vm-3f2a1c</Code>, "Saves the VM's threads and puts it to sleep."],
                  [<Code key="rm">vb rm vm-3f2a1c</Code>, "Deletes a VM and its disk, after asking. A script adds --yes."],
                  [<Code key="port">vb port 5173</Code>, "Opens a dev server on a VM at localhost:5173 on this computer."],
                  [<Code key="cp">vb cp dump.sql vm-3f2a1c:</Code>, "Copies a file to a VM. The other way round, it copies one from it."],
                  [<Code key="shell">vb shell vm-3f2a1c</Code>, "Opens a shell on a VM, waking it first."],
                ]}
              />
              <List
                items={[
                  <>
                    <Code>--json</Code> prints JSON on stdout and nothing else. Errors go to stderr, and a command that failed exits with 1.
                  </>,
                  <>
                    <Code>vb sleep</Code> and <Code>vb rm</Code> refuse while an agent works on the VM, and name the thread. <Code>--force</Code>{" "}
                    goes ahead anyway.
                  </>,
                  <>
                    <Code>vb port</Code> looks on every awake VM. Add a VM&apos;s name when several have a server on that port. When the port is
                    taken on your computer, put a free one in front, as in <Code>vb port 5174:5173</Code>. An open page does not keep its VM awake.
                  </>,
                  <>
                    <Code>vb cp</Code> starts paths on the VM at <Code>/workspace</Code>, or with <Code>~/</Code> at its home folder. It wakes the
                    VM, keeps the file&apos;s permissions and replaces a file only with <Code>--force</Code>. It copies single files: use Git to move
                    code.
                  </>,
                  "A command in vb shell keeps the VM awake. An idle prompt does not, and the next key wakes the VM again. When the connection drops, the shell ends with what runs in it, as with SSH.",
                  "A VM goes by its name or its ID. When two have the same name, use the ID.",
                  <>
                    A CI job signs in with <Code>VMBRIDGE_URL</Code> and <Code>VMBRIDGE_TOKEN</Code>. <Code>vb token ci</Code> prints a token for these commands only.{" "}
                    <Link href="/docs/api" className="text-foreground underline underline-offset-4">
                      See the page on CI and the HTTP API
                    </Link>
                    .
                  </>,
                  "Every device paired with full access to all projects can do this, so remove the ones you no longer use under Devices.",
                ]}
              />
            </Section>

            <Section id="exec" title="Run a command on a VM">
              <p>
                <Code>vb exec</Code> runs one command on a VM and gives back its output and exit code, so a script can use a VM as if the command ran
                here.
              </p>
              <Command text="vb exec -- bun test" />
              <Table
                head={["Command", "Where it runs"]}
                rows={[
                  [<Code key="repo">vb exec -- bun test</Code>, "On this repository's VM, made when there is none, in a new checkout of your current branch."],
                  [<Code key="vm">vb exec --vm vm-3f2a1c -- df -h</Code>, "On the VM you name, in /workspace."],
                  [<Code key="rm">vb exec --rm -- bun test</Code>, "On a new VM, deleted once the command ends. In a repository it gets a checkout too."],
                ]}
              />
              <List
                items={[
                  "The checkout has your branch as origin has it, so push first. It is removed afterwards, unless the command left changes in it that are not pushed.",
                  <>
                    Everything after <Code>--</Code> reaches the command as you wrote it. For pipes and other shell syntax, run a shell:{" "}
                    <Code>{"vb exec -- sh -c 'bun test | tail'"}</Code>.
                  </>,
                  "The command has the environment variables and sign-ins your agents have there. It gets no input, and its output has to be text.",
                  "Ctrl+C stops it. So does a lost connection, or VM Bridge stopping.",
                  "A command can run for up to 24 hours. Its VM stays awake until it ends, then sleeps after the idle time as usual.",
                  "Exit code 125 means VM Bridge could not run the command, or not to its end. Any other is the command's own.",
                ]}
              />
            </Section>

            <Section id="flow" title="How a request flows">
              <p>
                T3 Code keeps one connection to VM Bridge. VM Bridge keeps one connection to the T3 server on each awake VM, and routes each request
                by its project or thread.
              </p>
              <div className="not-prose my-6 border">
                <Topology stacked />
              </div>
              <List
                items={[
                  <>
                    <strong>Answered by the bridge.</strong> Config, the project list and threads on sleeping VMs come from VM Bridge in about 1 ms.
                  </>,
                  <>
                    <strong>Forwarded to a VM.</strong> Messages, file browsing and Git status go to the thread&apos;s VM, about {vmLatency} away
                    depending on the provider.
                  </>,
                  <>
                    <strong>New projects.</strong> Opening a repository clones it onto a VM with room, as described below, and registers it with T3
                    there. Only when no VM has room does VM Bridge create one, install Node, T3 and the agent CLIs, and start T3. A new VM takes from
                    about 16 seconds on Daytona to 95 on E2B.
                  </>,
                  <>
                    <strong>New threads.</strong> Each goes to the least loaded of its project&apos;s VMs with room, as described below.
                  </>,
                  <>
                    <strong>Running threads stay put.</strong> A thread&apos;s worktree, branch and unpushed changes live on its VM, so it stays there.
                    Branch lists show branches from all of a project&apos;s VMs, and a new thread from a branch only one VM has starts on that VM.
                    Extra VMs sleep like any other. Only one made for a single thread is ever deleted on its own, as described below.
                  </>,
                ]}
              />
            </Section>

            <Section id="placement" title="Where repositories run">
              <p>
                VMs are not tied to one repository. A repository that needs a VM goes on an existing VM of the provider and size it uses, as long
                as that VM has room:
              </p>
              <List items={["fewer than 2 running turns per vCPU", "under 80% of its memory used", "at least 3 GB of disk free"]} />
              <p>
                The least loaded awake VM with room comes first, then a sleeping one with room. VM Bridge creates a new VM only when none has room.
                Each repository gets its own folder on the VM, such as <Code>/workspace/my-app</Code>.
              </p>
              <List
                items={[
                  "New threads and OpenCode worktrees follow the same rules, so a busy repository spreads over up to 4 VMs, including VMs other repositories use.",
                  "If a provider is down or full, a new VM goes to another provider you added, and the thread says so. A repository rule that names a provider is kept to.",
                  "If no VM can be added, the thread runs on the least loaded VM and says it may be slow. VM Bridge tries adding a VM again after 10 minutes.",
                  "A thread's worktree, branch and unpushed changes live on its VM, so a thread stays there unless you move the whole VM. A new thread from a branch only one VM has starts on that VM.",
                  "Give a repository another provider or size under Settings, and its new threads go to a VM like that. Older threads and automations stay on the VM they are on.",
                  "A repository with a setup script gets VMs of its own, and shares one only when no VM can be added.",
                  "Turn on Keep separate for a repository you do not trust. Its new threads get a new VM that no other repository ever joins, without your GitHub token or environment variables, and with one agent sign-in. You can allow the token or every sign-in. If no VM can be added, its threads fail instead of sharing one. Its VMs cannot be linked to others.",
                  "Turn on New VM for each thread for a repository whose threads must not share ports, databases or tools. VM Bridge deletes a thread's VM, with its conversation, once the thread is archived and the VM itself confirms that every commit is pushed and no file is left uncommitted. In doubt it keeps the VM and its card says why. Files Git ignores do not count and go with the VM. OpenCode worktrees, automations and threads in the project's own folder share the repository's VM.",
                  "Limit internet access lets a repository's new VMs reach only GitHub, npm, PyPI, system packages, the agents' own services and the hosts you add. It works on E2B, Superserve and boxd (not when VM Bridge runs on Cloudflare), and VM Bridge asks the provider on every wake whether the limit still holds. It narrows what a tricked agent can send away but does not close it, since GitHub can also receive data. A missing host can make an install fail.",
                  "Give a repository environment variables of its own, and only its VMs get them, on top of the ones every VM gets. Its new threads then go to VMs no other repository uses.",
                  "Deleting a VM on the dashboard names every repository on it first.",
                ]}
              />
            </Section>

            <Section id="setup-scripts" title="Setup scripts">
              <p>
                A setup script installs the tools a repository needs, so its agents do not spend their first turn on it. Add it to the root of the
                repository&apos;s default branch as <Code>vb-init.sh</Code>:
              </p>
              <Block>{`sudo apt-get update
sudo apt-get install -y ffmpeg
npm install -g --prefix ~/.local vercel`}</Block>
              <p>
                Or write one under <strong>Settings</strong>, <strong>Repositories</strong>, which is then used instead of the file. Only
                repositories on GitHub can have one. <strong>Copy prompt</strong> there gives you a prompt for an agent working on the
                repository: it writes the file, tests it, tells later agents to add the tools they miss, and opens a pull request.
              </p>
              <List
                items={[
                  "On providers with snapshots, VM Bridge runs the script once, clones the repository, installs its packages, saves the result, and starts the repository's new VMs from it. A new VM then only fetches newer commits. A snapshot over a week old is made again when the repository next needs a VM, and so is one whose lockfile or vb-warm.sh has since changed on the default branch. On providers without them, such as Vast.ai and AWS, it runs once on each new VM, before the first thread starts.",
                  "It runs before the repository is cloned, so it cannot use its files, and it is not given your sign-ins or environment variables. Leave passwords and keys out of it.",
                  "Packages are installed when the repository has a bun, pnpm, Yarn or npm lockfile in its root and the VM has that package manager, so install bun, pnpm or Yarn in the script. They are left out when the lockfile has changed since. For those, for worktrees and for other languages, use a project script in T3 Code.",
                  "The snapshot holds the repository's code but not your GitHub token, and only this repository's VMs start from it. It is kept in your account at the provider, where members of the same organization may be able to use it.",
                  "It runs with bash, stops at the first command that fails, and has 30 minutes. sudo works on every provider, and agents find what is in ~/.local/bin.",
                  "When it fails, the dashboard shows why, and new VMs start without the tools. When the clone or the packages fail, the snapshot has the tools only. When only the snapshot could not be made, as on a plan with no VM to spare, the script runs on each new VM instead.",
                  "A change to the file is read within the hour, or when the repository next needs a VM. It reaches new VMs, not the ones a repository already has.",
                  "To save build caches too, add a second script as vb-warm.sh. It runs only when the snapshot is made, in the checkout once the packages are installed, also without sign-ins, and has 15 minutes. What it writes to files git ignores is on each new VM until the lockfile changes. When vb-warm.sh fails, Logs shows why, and the code and packages are still saved.",
                ]}
              />
            </Section>

            <Section id="sleep" title="Sleep and wake">
              <p>
                A VM counts as idle when no device has used it and nothing is waiting on it: no running agent turn, queued work, pending approval
                enabled automation or busy OpenCode agent. After the idle minutes you set, VM Bridge saves each thread on that VM and puts it to sleep. The threads stay
                readable in T3 Code while it sleeps.
              </p>
              <p>
                You can also put a VM to sleep in the dashboard. While an agent works on it, <strong>Sleep when done</strong> waits for the work and any
                background tasks to finish.
              </p>
              <p>
                Send a message in a sleeping thread and T3 Code shows <Code>Waking the boxd VM...</Code> until the VM answers. Then the message goes
                through as usual. A prompt or request from OpenCode wakes a sleeping VM the same way.
              </p>
              <p>
                T3 Code&apos;s webhook automations work at VM Bridge&apos;s address, also while their VM sleeps: VM Bridge answers the sender, wakes the
                VM and passes the request on. The sender has to reach that address, so GitHub needs a public one that stays the same, such as a{" "}
                <a href="#cloudflare">Cloudflare Tunnel</a> on your own domain.
              </p>
              <Table
                head={["Provider", "Sleep", "Wake", "Measured wake"]}
                rows={providers.map((p) => [
                  p.name,
                  p.sleep,
                  p.wake,
                  p.measured ? `${p.measured.wakeSeconds[0]}${p.measured.wakeSeconds[1] !== p.measured.wakeSeconds[0] ? ` to ${p.measured.wakeSeconds[1]}` : ""} s` : "Not measured yet",
                ])}
              />
              <p>
                Each provider also has its own idle or time limit as a safety net in case VM Bridge is offline. Railway and Vast.ai have none, so VM
                Bridge never sets one there.
              </p>
            </Section>

            <Section id="providers" title="Providers">
              <div className="grid gap-2 sm:grid-cols-2">
                {providers.map((p) => (
                  <div key={p.id} className="flex items-start gap-3 rounded-md border bg-card p-3">
                    <ProviderLogo provider={p} className="size-9 rounded-md ring-white/10" />
                    <div className="min-w-0 text-sm">
                      <div className="flex items-center gap-2 font-medium text-foreground">
                        {p.name}
                        {p.id === "instabox" && <span className="rounded-full bg-muted px-2 py-0.5 text-xs font-normal">Recommended</span>}
                        {p.id === "agent37" && <span className="rounded-full bg-muted px-2 py-0.5 text-xs font-normal">Cheapest</span>}
                      </div>
                      <div>{p.sizes.join(" · ")}</div>
                      <div className="text-faint">Default size: {p.defaultSize}</div>
                      <div className="text-faint">Reached through: {p.reach}</div>
                      {p.id === "instabox" && (
                        <a href={instaboxSignUpUrl} target="_blank" rel="noreferrer" className={`${secondaryButton} mt-3 h-8`}>
                          Sign up for Instabox
                        </a>
                      )}
                      {p.id === "agent37" && (
                        <a href={agent37PricingUrl} target="_blank" rel="noreferrer" className={`${secondaryButton} mt-3 h-8`}>
                          See Agent37 pricing
                        </a>
                      )}
                    </div>
                  </div>
                ))}
              </div>
              <List
                items={[
                  <>
                    <strong>boxd</strong> wakes a sleeping VM on any request to it, so VM Bridge closes its connection before it puts one to sleep.
                  </>,
                  <>
                    <strong>Daytona</strong> uses container sandboxes, which stop rather than pause. Files stay, and T3 starts fresh on wake.
                  </>,
                  <>
                    <strong>Boat</strong> VMs start in the Boat environment you choose.
                  </>,
                  <>
                    <strong>Railway</strong> has no pause. Sleep saves a checkpoint and removes the VM. Wake creates a new VM from it. Railway needs
                    an account or workspace API token and an environment ID.
                  </>,
                  <>
                    <strong>Instabox</strong> is the one we recommend. It uses the agent-browser template.
                  </>,
                  <>
                    <strong>E2B</strong> fixes CPU and memory per template. VM Bridge builds one template per size in your account the first time
                    you use that size, which takes about 15 s.
                  </>,
                  <>
                    <strong>Vast.ai</strong> rents one NVIDIA GPU per VM from independent hosts, the cheapest verified on-demand machine that fits the size.
                    Sleep stops the VM and you pay only for its disk. A sleeping VM wakes only if its host&apos;s GPU is still free. VM Bridge reaches
                    it over SSH, so it needs the <Code>ssh</Code> command and does not run on Cloudflare Workers.
                  </>,
                  <>
                    <strong>Agent37</strong> is the cheapest, with the lowest hourly price at every size it offers (
                    <a href={agent37PricingUrl} target="_blank" rel="noreferrer" className="text-foreground underline underline-offset-4">
                      pricing
                    </a>
                    ). It saves memory when a VM sleeps, so T3 keeps running through a wake. Its preview address carries your
                    API key in a header that Agent37 removes before the request reaches the VM.
                  </>,
                  <>
                    <strong>microsandbox</strong> runs microVMs on Shared or Performance compute with configurable NVMe root disks and disk snapshots.
                    Sleep stops the VM (keeping its disk) and wake starts it again; commands and files go over the guest-agent WebSocket relay so it
                    runs on Cloudflare Workers too.
                  </>,
                  <>
                    <strong>Cubicle</strong> saves memory when a VM sleeps, so T3 keeps running through a wake, and a sleeping VM costs nothing. Its
                    pay-as-you-go plan deletes a VM left asleep for 14 days. Commands go up as files, so they stay out of Cubicle&apos;s
                    command history.
                  </>,
                  <>
                    <strong>ComputeSDK</strong> reaches 34 providers with one key and one balance. Under ComputeSDK options in Accounts, pick
                    the ones you want or leave the choice to ComputeSDK, and set the region, the disk, how VMs sleep and how long one may
                    run. By default a sleeping VM is saved as files: your repositories and home folder, but not packages installed
                    with apt. On Blaxel and Vercel, only your repositories are saved.
                  </>,
                  <>
                    <strong>Docker</strong> (experimental) runs VMs as containers on the computer VM Bridge runs on, with no account. Start VM Bridge with{" "}
                    <Code>--enable-docker-provider</Code> to see it. It needs Docker 25 or later, and does not run on Cloudflare Workers.
                  </>,
                  <>
                    <strong>SSH</strong> (experimental) runs one VM on each Linux machine you list, with no account. Start VM Bridge with{" "}
                    <Code>--enable-ssh-provider</Code> to see it. Use a machine, or at least a user, you set aside for this: agents can do anything that
                    user can. Sleep stops T3 and OpenCode and leaves the machine on. Deleting the VM removes <Code>/workspace/.vmbridge</Code> and
                    nothing else. It does not run on Cloudflare Workers.
                  </>,
                  <>
                    <strong>Superserve</strong> has one machine size. Some sizes need a paid plan: 8 and 16 vCPU on <strong>Boat</strong> and <strong>Cubicle</strong>, anything above 4 vCPU, 8 GB on <strong>Freestyle</strong>, and any size but 4 vCPU, 8 GB on <strong>Instabox</strong>. The provider refuses a size the plan does not allow.
                  </>,
                ]}
              />
            </Section>

            <Section id="move" title="Move to another provider">
              <p>
                Your agents, on any cloud, and you can leave whenever you like. Right-click a VM and choose <strong>Move to another provider</strong>, or
                open its details, then pick where it goes and its size.
              </p>
              <List
                items={[
                  <>
                    <strong>What moves.</strong> Everything in <Code>/workspace</Code>: threads, repositories, worktrees, uncommitted and untracked
                    files, agent sessions, automations, and OpenCode&apos;s data and passwords. T3 Code and OpenCode stay connected as they were.
                  </>,
                  <>
                    <strong>What stays behind.</strong> Tools and files outside <Code>/workspace</Code>. VM Bridge installs T3 and the agents on the new
                    VM. When its CPU is of another type, <Code>node_modules</Code> folders Git ignores stay behind too, and VM Bridge names the
                    repositories to install again.
                  </>,
                  <>
                    <strong>While it moves.</strong> VM Bridge refuses to start while an agent works on the VM. Terminals and dev servers stop for the
                    copy. Messages you send wait, and go out once the move is done. The files pass through VM Bridge, so its connection sets the pace.
                  </>,
                  <>
                    <strong>Before it switches.</strong> VM Bridge compares every file on both VMs, checks that Git sees the same in each repository and
                    that T3 lists the same threads. If anything fails, or VM Bridge restarts, the old VM goes on as before and the new one is deleted.
                  </>,
                  <>
                    <strong>The old VM.</strong> It stays asleep, unchanged, until you delete it. You pay for both VMs until then. Cubicle&apos;s pay as
                    you go plan deletes a VM that sleeps for 14 days, whatever VM Bridge does.
                  </>,
                ]}
              />
            </Section>

            <Section id="sign-in" title="Agent sign-ins and GitHub">
              <p>
                Agents and git sign in only with what you add in Accounts, never with sign-ins from the VM provider. Each agent sign-in is a profile saved, encrypted, in{" "}
                <Code>~/.vmbridge/main.db</Code>. Each agent uses one profile at a time, and VMs get it when they start.
              </p>
              <Table
                head={["Sign-in", "Set on the VM as"]}
                rows={[
                  ["Codex, signed in with ChatGPT", "auth.json in a private CODEX_HOME"],
                  ["Claude account", <Code key="c">CLAUDE_CODE_OAUTH_TOKEN</Code>],
                  ["Claude auth token", <Code key="a">ANTHROPIC_AUTH_TOKEN, ANTHROPIC_BASE_URL</Code>],
                  ["OpenCode API key", <Code key="o">OPENCODE_API_KEY</Code>],
                  ["Default GitHub token", <Code key="g">GH_TOKEN, GITHUB_TOKEN</Code>],
                ]}
              />
              <p>
                In Accounts → GitHub, keep a default token and choose <strong>Add</strong> for each repository owner
                that needs its own token. Enter the owner from <Code>owner/repo</Code>, even when you created both tokens with the same login.
                Select the matching resource owner on GitHub and grant Contents access. An organization may need to approve the token.
              </p>
              <p>
                VM Bridge and Git match the owner without regard to case. The default applies only to owners without a rule.
                Removing a rule restores that default. All tokens go to every VM, so only connect accounts you trust together.
                For <Code>gh</Code>, the wrapper picks the owner from <Code>--repo owner/repo</Code>, PR/issue URLs,
                <Code>gh api</Code> <Code>repos/</Code> or <Code>orgs/</Code> paths, <Code>gh repo list &lt;owner&gt;</Code>,
                <Code>--org</Code>/<Code>--owner</Code>, <Code>GH_REPO</Code>, or the checkout&apos;s default remote (including forks configured with <Code>gh repo set-default</Code>).
                Passing an explicit <Code>GH_TOKEN</Code> overrides the wrapper. Other commands and tools reading <Code>GH_TOKEN</Code> directly use the default token.
              </p>
              <p>
                Before downgrading to a version without owner rules, disconnect each owner in Accounts, wake sleeping VMs
                and wait for pending credential updates to finish. Revoke the tokens on GitHub to invalidate any copies,
                including those on unreachable VMs. Older releases replace or remove the VM credential file on reconnect.
              </p>
              <p>
                Git commits use the default account&apos;s private noreply email, or the first owner token&apos;s account when no default is set.
                SSH remotes such as <Code>git@github.com:you/app.git</Code> go over HTTPS with the token. The GitHub CLI, <Code>gh</Code>, is
                installed and signed in, so agents can open pull requests.
              </p>
              <p>
                Better than one token on every VM: under <strong>Accounts</strong>, <strong>GitHub</strong>, create your own GitHub App. GitHub asks you
                to confirm it and to choose its repositories. Each VM then gets tokens that last an hour and cover only the repositories on that VM.{" "}
                <Code>git</Code> and <Code>gh</Code> read the current one on each run, and <Code>GH_TOKEN</Code> is no longer set. A tool that needs it
                can use <Code>gh auth token</Code>. Pull requests come from the app, and commits stay yours. An app covers one account, so make another
                for each organization. Until then, a VM with a repository the app does not cover also gets your saved token.
              </p>
              <p>
                VM Bridge renews these tokens while a VM is awake. If VM Bridge itself is off for an hour, running VMs can no longer push until it is
                back.
              </p>
              <p>
                VMs get the Codex sign-in without the token that renews it, so a copy of the file stops working within 10 days. VM Bridge
                renews it and gives it to every awake VM. While VM Bridge is off, Codex keeps working for at least 5 days on a VM left awake.
              </p>
              <p>
                Signing in with your Claude account makes the same one-year token as <Code>claude setup-token</Code>. Approve on claude.ai, then
                paste the code it shows into the dashboard.
              </p>
            </Section>

            <Section id="env" title="Environment variables">
              <p>
                Under <strong>Settings</strong>, <strong>Environment</strong> in the dashboard, add variables every VM gets. T3, the agents and the
                commands they run see them, and so do login and interactive shells on the VM, such as over SSH.
              </p>
              <List
                items={[
                  "An awake VM restarts T3 to apply a change as soon as nothing runs on it. A running turn finishes with the values it started with.",
                  "A sleeping or stopped VM applies it when it wakes, before T3 serves anything.",
                  "A new VM has them before T3 first starts.",
                  "VM cards show Update pending until a VM has the latest values.",
                ]}
              />
              <p>
                Values are kept with VM Bridge&apos;s other secrets and are never shown again: to change one, set it anew. On the VM they live in a
                file only the VM user can read. Names VM Bridge sets itself, or that would break shells, are refused: for example{" "}
                <Code>PATH</Code>, <Code>HOME</Code>, <Code>CLAUDE_CONFIG_DIR</Code>, <Code>CODEX_HOME</Code>, <Code>GH_TOKEN</Code> and anything
                starting with <Code>T3CODE_</Code> or <Code>VMBRIDGE_</Code>.
              </p>
            </Section>

            <Section id="skills" title="Skills">
              <p>
                Under <strong>Skills</strong> in the dashboard, press <strong>Add skill</strong> to install one from skills.sh, or use the{" "}
                <strong>This machine</strong> tab to install one found in{" "}
                <Code>~/.claude/skills</Code>, <Code>~/.agents/skills</Code> or <Code>~/.codex/skills</Code>. Every VM gets every installed skill:
              </p>
              <List
                items={[
                  "Awake VMs get it right away, even during an agent turn, without restarting T3 or the agents.",
                  "A sleeping or stopped VM gets it when it wakes, before T3 starts serving.",
                  "A new VM has every skill before an agent runs on it.",
                  "Edits to a skill on this machine reach the VMs within a few seconds. A skills.sh skill changes only when you press Update.",
                  "Removing a skill takes it off every VM. Skills put on a VM some other way, and a skill with the same name already there, are left alone.",
                ]}
              />
              <p>
                Switch on <strong>Sync all</strong> to install every skill in those folders. New skills there follow within a few seconds, and one
                deleted here comes off the VMs. When two folders hold the same skill name, the first in the order above wins, and skills over 5 MB
                are skipped. Turning it off keeps what it installed until you remove it. skills.sh skills are not affected.
              </p>
              <p>
                Every VM also has a built-in skill, <Code>vmbridge-vm</Code>. It tells agents that their VM sleeps, what that ends, how to wait for
                a long job, and to show visible changes with a screenshot or recording. What it says about the VM comes from <Code>/workspace/.vmbridge/vm.json</Code>, which VM Bridge keeps up to date. To
                replace it, install your own skill named <Code>vmbridge-vm</Code>.
              </p>
              <Table
                head={["Agent", "Reads skills from"]}
                rows={[
                  ["Claude Code", <Code key="c">$CLAUDE_CONFIG_DIR/skills</Code>],
                  ["Codex", <Code key="x">~/.agents/skills</Code>],
                ]}
              />
              <p>
                Claude Code picks up new skills in a running session. Codex notices changes on its own; if a skill does not show, start a new
                thread. skills.sh skills download as text files.
              </p>
            </Section>

            <Section id="instructions" title="Instructions">
              <p>
                The Instructions tab of the Skills page lists each agent&apos;s global file found on this machine. Switch one on and every VM gets it, at
                the path that agent reads, on the same terms as skills: awake VMs right away, sleeping VMs before they serve anything on wake, new
                VMs at setup, and edits here within a few seconds.
              </p>
              <Table
                head={["Agent", "On this machine", "On each VM"]}
                rows={[
                  ["Claude Code", <Code key="c">~/.claude/CLAUDE.md</Code>, <Code key="cv">$CLAUDE_CONFIG_DIR/CLAUDE.md</Code>],
                  ["Codex", <Code key="x">~/.codex/AGENTS.md</Code>, <Code key="xv">$CODEX_HOME/AGENTS.md</Code>],
                  ["OpenCode", <Code key="o">~/.config/opencode/AGENTS.md</Code>, <Code key="ov">~/.config/opencode/AGENTS.md</Code>],
                ]}
              />
              <p>
                Only files that exist here are copied, so an agent without one gets none. Switching a file off, or deleting it here, takes it off
                the VMs. VM Bridge only replaces or removes a file it wrote: a file a VM already had, or one edited on the VM, is left alone. The
                files stay in memory on this machine and are never logged.
              </p>
            </Section>

            <Section id="network" title="Addresses and Tailscale">
              <p>
                VM Bridge answers on this machine and on Tailscale by default. Your local network is off until you turn it on under Settings,
                Addresses, or start with <Code>--host 0.0.0.0</Code> for every network. <Code>--host 127.0.0.1</Code> keeps it on this machine.
              </p>
              <Table
                head={["Address", "Example"]}
                rows={[
                  ["This machine", <Code key="1">http://127.0.0.1:3774</Code>],
                  ["Local network, once turned on", <Code key="2">http://192.168.1.20:3774</Code>],
                  ["Tailscale IP", <Code key="3">http://100.101.102.103:3774</Code>],
                  ["Tailscale name", <Code key="4">http://mac-mini.tail.ts.net:3774</Code>],
                  ["Tailscale HTTPS", <Code key="5">https://mac-mini.tail.ts.net</Code>],
                  ["Cloudflare Tunnel", <Code key="6">https://bridge.example.com</Code>],
                ]}
              />
              <p>Turn on Tailscale HTTPS under Settings, Addresses to reach VM Bridge from anywhere on your tailnet with a certificate.</p>
            </Section>

            <Section id="cloudflare" title="Cloudflare Tunnel">
              <p>
                Cloudflare Tunnel gives VM Bridge an HTTPS address on the public internet, so you can reach it from anywhere without opening a port.
                It runs through <Code>cloudflared</Code>, Cloudflare&apos;s free tool. Install it, and the switch shows up under{" "}
                <strong>Settings</strong>, <strong>Addresses</strong>:
              </p>
              <Block>{`brew install cloudflared`}</Block>
              <p>
                The tunnel is off until you turn it on, because anyone on the internet can then reach your login page. Turning it on asks for your
                password, which has to have at least 12 characters. Your dashboard password,
                pairing links and the one-time setup link still protect everything behind it. Once it is on, its address appears with the others:
                in Settings, in the links <Code>vmbridge run</Code> prints and in pairing links.
              </p>
              <Table
                head={["Mode", "How to set it up", "Address"]}
                rows={[
                  ["Free address", "Leave the domain empty. No Cloudflare account needed.", "A random trycloudflare.com address that changes every time VM Bridge restarts"],
                  [
                    "Your own domain",
                    <>
                      Run <Code key="l">cloudflared tunnel login</Code> once, then type a hostname on a domain in your Cloudflare account.
                    </>,
                    "The hostname you typed",
                  ],
                  [
                    "Dashboard tunnel",
                    "Make a tunnel in the Cloudflare dashboard, paste its token and type the hostname you gave it there.",
                    "The hostname you typed",
                  ],
                ]}
              />
              <List
                items={[
                  <>
                    With your own domain, VM Bridge makes a tunnel named <Code>vmbridge-</Code> plus the first 8 characters of its ID, and adds the DNS
                    record for your hostname. It never replaces a record you already have.
                  </>,
                  <>
                    Its config and the tunnel&apos;s credentials live in <Code>~/.vmbridge/cloudflared</Code>. A dashboard tunnel&apos;s token is kept with
                    your other secrets.
                  </>,
                  <>
                    cloudflared connects to VM Bridge on a port of its own on this machine, picked the first time you turn the tunnel on and kept after
                    that. Settings shows it: point a dashboard tunnel&apos;s hostname at <Code>http://localhost:</Code> plus that port. If another app
                    takes the port, VM Bridge picks a new one, and you update the dashboard tunnel to match.
                  </>,
                  "Free addresses cannot stream live updates, so the dashboard refreshes every 5 seconds there. Your own domain and dashboard tunnels update live.",
                  "VM Bridge only believes the visitor address and HTTPS details Cloudflare adds when they arrive on the tunnel's port from this machine. Failed logins are counted per visitor, so one person cannot lock everyone out.",
                  "While it is on, the tunnel starts and stops with VM Bridge, including when you close its terminal. If cloudflared stops on its own, VM Bridge starts it again after a second, waiting longer after each failure, up to a minute. Its warnings and errors go to the VM Bridge log with tokens hidden.",
                ]}
              />
            </Section>

            <Section id="security" title="Data and security">
              <List
                items={[
                  <>
                    Everything is in <Code>~/.vmbridge/main.db</Code>, readable only by your user. On Cloudflare it is in the Durable Object&apos;s storage instead.
                  </>,
                  "The dashboard API never returns a saved secret. You can replace a key, not read it back.",
                  "Logs record which call went where and how long it took. They never hold message contents or tokens.",
                  "Each T3 server on a VM requires its own session token on every request, and only VM Bridge holds it. Public preview URLs show nothing without it.",
                  "Requests to VMs refuse redirects, so a token can never be sent to another site.",
                ]}
              />
              <p>
                If an agent ran something you don&apos;t trust, choose <strong>I don&apos;t trust this VM</strong> in the VM&apos;s menu. VM Bridge
                stops the VM, never wakes it and sends it nothing more. It then lists every token, sign-in and variable the VM held, by name, with
                where to revoke each one and a field for the new value. Nothing on the VM is deleted. On your own machine over SSH, it stops T3 and
                OpenCode, and the machine stays on.
              </p>
            </Section>

            <Section id="encryption" title="Encryption">
              <p>
                VM Bridge encrypts the secrets and conversations it saves with AES-256-GCM and a key that only your install has. That protects a
                copy of the database file alone. It does not protect against someone who has your whole data folder, or who can run programs as you.
              </p>
              <List
                items={[
                  <>
                    <strong>Encrypted:</strong> provider keys, GitHub tokens, your GitHub Apps&apos; private keys, environment variables for VMs, each VM&apos;s T3 token, installed
                    skill files, agent sign-ins and the conversations saved from VMs.
                  </>,
                  <>
                    <strong>Not encrypted:</strong> thread titles, images and files from chats, OpenCode&apos;s last prompts, file lists, changes waiting
                    for a sleeping VM, logs and settings. They stay in files only your user can read.
                  </>,
                ]}
              />
              <p>
                On first start VM Bridge makes a random key and saves it in <Code>~/.vmbridge/encryption.key</Code>, readable only by your user. To
                use your own key, set <Code>VMBRIDGE_ENCRYPTION_KEY</Code> to 32 random bytes in base64. It takes the place of the file.
              </p>
              <Command text="openssl rand -base64 32" />
              <p>
                The key file sits next to your data, so a copy of the whole folder holds both. Keeping the key outside the folder, in{" "}
                <Code>VMBRIDGE_ENCRYPTION_KEY</Code>, is stronger.
              </p>
              <p>
                <strong>Back up the key</strong> somewhere apart from your data, such as a password manager: the contents of{" "}
                <Code>encryption.key</Code>, or the value you set. To restore it, put the file back or set the variable again.
              </p>
              <p>
                <Code>vmbridge backup</Code> saves the database and this key together in one file only you can read, also while VM Bridge runs. It
                leaves out the SSH keys for Vast.ai and AWS VMs, which stay in <Code>~/.vmbridge/vast</Code> and{" "}
                <Code>~/.vmbridge/aws</Code>. Anyone with the file can open everything in it. There is no restore command yet: VM Bridge deletes
                VMs it does not know, so one started from an old backup would delete the VMs made since.
              </p>
              <p>
                VM Bridge will not start with the wrong key or without its key, so it never overwrites what you saved. If the key is lost, no one
                can read those values again, you included: start with a new data folder and add your provider keys, agent sign-ins, environment
                variables and GitHub token again.
              </p>
              <p>
                Updating from a version without encryption encrypts your saved data on first start. After that, older versions can&apos;t read it,
                so don&apos;t go back to one. Conversations saved before they were encrypted are encrypted in the background after the update.
                Copies in <Code>~/.vmbridge/backups</Code> from before then still hold them as they were, until newer copies replace them.
              </p>
            </Section>

            <Section id="troubleshooting" title="Troubleshooting">
              <Table
                head={["What you see", "What to do"]}
                rows={[
                  ["An agent shows as signed out on a VM", "Add its sign-in under Accounts, or in your provider's dashboard if it supplies them."],
                  ["The pairing link does not work", "Links work once and expire after 15 minutes. Create a new one."],
                  ["The T3 server on a VM did not answer", "The VM may be busy or the provider slow. Check the VM on the dashboard, then retry."],
                  ["Waking takes longer than usual", "Stopped VMs (Daytona, Boat, Vast.ai) start T3 cold, which adds a few seconds over a paused VM."],
                  ["You forgot the dashboard password", <>Run <Code key="k">vmbridge password</Code> on the machine to set a new one.</>],
                ]}
              />
            </Section>

            <Section id="develop" title="Develop">
              <Block>{`bun run dev        # server and dashboard, restarted on change
bun run check      # typecheck and tests`}</Block>
              <List
                items={[
                  <>
                    <Code>apps/server</Code>: the T3 gateway, the fleet of VMs, providers and the dashboard API.
                  </>,
                  <>
                    <Code>apps/web</Code>: the dashboard.
                  </>,
                  <>
                    <Code>apps/cli</Code>: the <Code>vmbridge</Code> command.
                  </>,
                  <>
                    <Code>apps/landing</Code>: this site.
                  </>,
                  <>
                    <Code>packages/contracts</Code>: types shared by the server and the dashboard.
                  </>,
                ]}
              />
            </Section>

            <section className={`${innerPad} py-12 lg:py-14 xl:grid xl:grid-cols-[minmax(0,15rem)_minmax(0,46rem)] xl:gap-x-12`}>
              <h2 className="title xl:text-[1.75rem]">{copy.docs.stuck}</h2>
              <div className="mt-4 xl:mt-1">
                <p className="text-pretty text-muted-foreground">{copy.docs.stuckBody}</p>
                <div className="mt-5 flex flex-wrap gap-2">
                  <Link href="/faq" className={`${primaryButton} group`}>
                    {copy.docs.faq}
                    <HugeiconsIcon icon={ArrowRight01Icon} size={15} className="transition-transform duration-150 group-hover:translate-x-0.5" />
                  </Link>
                  <a href={`${github}/issues/new`} className={secondaryButton}>
                    <HugeiconsIcon icon={GithubIcon} size={15} />
                    {copy.docs.issue}
                  </a>
                </div>
              </div>
            </section>
          </main>
        </div>
      </div>
      <Footer />
    </>
  );
}
