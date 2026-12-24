import { ArrowRight01Icon, GithubIcon } from "@hugeicons/core-free-icons";
import { HugeiconsIcon } from "@hugeicons/react";
import type { Metadata } from "next";
import Link from "next/link";
import { Footer, Nav } from "@/components/Chrome";
import type { DocsGroup } from "@/components/DocsNav";
import { DocsAside, DocsContents, DocsSection, sectionNumbers } from "@/components/DocsPage";
import { Block, Code, List, Table } from "@/components/Prose";
import { copy } from "@/lib/copy";
import { agent37PricingUrl, deployToRailway, github, install, instaboxSignUpUrl } from "@/lib/data";
import { openGraph } from "@/lib/site";
import { innerPad, primaryButton, railShell, railwayButton, secondaryButton } from "@/lib/styles";

const title = "Deploy VM Bridge on Railway";
const description =
  "Run VM Bridge on Railway from its template: the setup steps, the environment variables, custom domains, updates, and how to set it up without the template.";

export const metadata: Metadata = {
  title: { absolute: title },
  description,
  alternates: { canonical: "/docs/railway" },
  openGraph: { ...openGraph, url: "/docs/railway", title, description },
};

// The same guide for people reading the repository is docs/railway.md: change both.
const groups: DocsGroup[] = [
  {
    label: "Deploy",
    sections: [
      { id: "overview", title: "What you get" },
      { id: "before", title: "Before you start" },
      { id: "deploy", title: "Deploy the template" },
      { id: "setup", title: "Set up VM Bridge" },
    ],
  },
  {
    label: "Reference",
    sections: [
      { id: "variables", title: "Environment variables" },
      { id: "domain", title: "Custom domain" },
      { id: "updates", title: "Updates" },
      { id: "differences", title: "Differences on Railway" },
      { id: "cost", title: "Cost" },
      { id: "manual", title: "Without the template" },
    ],
  },
];

const numbers = sectionNumbers(groups);
const link = "text-foreground underline underline-offset-4";

function Section({ id, title, children }: { id: string; title: string; children: React.ReactNode }) {
  return (
    <DocsSection id={id} number={numbers.get(id)} title={title}>
      {children}
    </DocsSection>
  );
}

function Steps({ children }: { children: React.ReactNode }) {
  return <ol className="list-decimal space-y-2 pl-5">{children}</ol>;
}

/** A variable's name. The longest ones break on the narrowest phones instead of running out of the table. */
function Name({ children }: { children: string }) {
  return (
    <span className="max-sm:[overflow-wrap:anywhere]">
      <Code>{children}</Code>
    </span>
  );
}

/** What a variable does, with the template's value under it: a column of its own would leave the text too narrow. */
function Value({ value, children }: { value: React.ReactNode; children: React.ReactNode }) {
  return (
    <>
      <div>{children}</div>
      <div className="mt-1 text-faint [overflow-wrap:anywhere]">In the template: {value}</div>
    </>
  );
}

function DeployButton() {
  return (
    <a href={deployToRailway} target="_blank" rel="noopener noreferrer" className={railwayButton}>
      {/* eslint-disable-next-line @next/next/no-img-element -- tiny static mark */}
      <img src="/providers/railway.svg" alt="" className="size-4" draggable={false} />
      Deploy on Railway
    </a>
  );
}

export default function RailwayGuide() {
  return (
    <>
      <Nav />
      <div className={railShell}>
        <header className={`${innerPad} py-14 lg:py-20`}>
          <div className="font-mono text-[13px] text-faint">
            <Link href="/docs" className="transition-colors duration-150 hover:text-foreground">
              {copy.docs.eyebrow}
            </Link>{" "}
            <span className="text-white/20">/</span> Railway
          </div>
          <h1 className="display mt-4">{title}</h1>
          <p className="mt-4 max-w-[40rem] text-pretty text-[17px] text-muted-foreground">
            VM Bridge runs your T3 Code and OpenCode agents on cloud VMs that sleep when idle. Its Railway template gives you your own VM Bridge
            on an HTTPS address, with no machine, terminal or tunnel to look after.
          </p>
          <div className="mt-8 flex flex-wrap gap-2">
            <DeployButton />
            <a href={github} className={secondaryButton}>
              <HugeiconsIcon icon={GithubIcon} size={15} />
              {copy.nav.github}
            </a>
          </div>
        </header>

        <div className="border-t border-white/10 lg:grid lg:grid-cols-[15rem_minmax(0,1fr)]">
          <DocsAside groups={groups} />

          <main className="min-w-0 divide-y divide-white/10">
            <DocsContents groups={groups} />

            <Section id="overview" title="What you get">
              <p>The template makes one always-on service in your Railway project:</p>
              <List
                items={[
                  <>
                    <strong>VM Bridge</strong>, built from the Dockerfile in its{" "}
                    <a href={github} className={link}>
                      GitHub repository
                    </a>
                    .
                  </>,
                  <>
                    <strong>An HTTPS address</strong> on <Code>up.railway.app</Code>, for the dashboard, T3 Code and OpenCode.
                  </>,
                  <>
                    <strong>A volume</strong> at <Code>/data</Code>, which keeps VM Bridge&apos;s database across deploys.
                  </>,
                  <>
                    <strong>A dashboard password and an encryption key</strong>, generated for you.
                  </>,
                ]}
              />
              <p>
                The VMs your agents work on don&apos;t run inside this service. VM Bridge creates them at the VM providers you add, and Railway can
                be one of them.
              </p>
            </Section>

            <Section id="before" title="Before you start">
              <List
                items={[
                  "A Railway account.",
                  <>
                    An account with a VM provider. We recommend{" "}
                    <a href={instaboxSignUpUrl} target="_blank" rel="noreferrer" className={link}>
                      Instabox
                    </a>
                    ,{" "}
                    <a href={agent37PricingUrl} target="_blank" rel="noreferrer" className={link}>
                      Agent37
                    </a>{" "}
                    is the cheapest, and{" "}
                    <Link href="/docs#providers" className={link}>
                      the others
                    </Link>{" "}
                    work too.
                  </>,
                  "A sign-in for your agents: ChatGPT for Codex, a Claude account or an OpenCode key.",
                  "T3 Code or OpenCode 2 on your computer.",
                  "A GitHub token, if your agents need private repositories, or should push and open pull requests.",
                ]}
              />
            </Section>

            <Section id="deploy" title="Deploy the template">
              <Steps>
                <li>
                  Open{" "}
                  <a href={deployToRailway} target="_blank" rel="noopener noreferrer" className={link}>
                    the VM Bridge template
                  </a>{" "}
                  and click <strong>Deploy Now</strong>.
                </li>
                <li>
                  Keep the generated password and encryption key, or type your own password of at least 12 characters. The{" "}
                  <a href="#variables" className={link}>
                    other variables
                  </a>{" "}
                  are filled in too. Then deploy.
                </li>
                <li>Wait for the first build, which takes a few minutes.</li>
                <li>
                  In the service&apos;s <strong>Variables</strong> tab, copy <Code>VMBRIDGE_ENCRYPTION_KEY</Code> into a password manager. Without
                  it, no one can read the provider keys and sign-ins VM Bridge saves.
                </li>
              </Steps>
              <DeployButton />
            </Section>

            <Section id="setup" title="Set up VM Bridge">
              <Steps>
                <li>
                  Open the service&apos;s <Code>up.railway.app</Code> address and log in with <Code>VMBRIDGE_PASSWORD</Code> from the{" "}
                  <strong>Variables</strong> tab.
                </li>
                <li>Follow the setup: add a VM provider, sign in your agents and add a GitHub token.</li>
                <li>
                  Under <strong>Settings</strong>, <strong>Devices</strong>, name your device and create a pairing link. Keep{" "}
                  <strong>Public address</strong> selected. The link works once and expires after 15 minutes.
                </li>
                <li>In T3 Code, add a remote environment and paste the link.</li>
              </Steps>
              <p>
                For OpenCode, install VM Bridge on your computer too, which adds the <Code>vb</Code> command:
              </p>
              <Block>{install}</Block>
              <p>
                Then run <Code>vb login</Code> once with a pairing link, and <Code>vb opencode</Code> in a repository:
              </p>
              <Block>{`vb login "<pairing link>"
vb opencode`}</Block>
            </Section>

            <Section id="variables" title="Environment variables">
              <p>The template fills in all five, so you don&apos;t have to type any of them.</p>
              <Table
                head={["Variable", "What it does"]}
                rows={[
                  [
                    <Name key="n">VMBRIDGE_PASSWORD</Name>,
                    <Value key="v" value="generated">
                      The first dashboard password, at least 12 characters. VM Bridge saves it on its first start, and changing the variable later
                      does nothing. Change the password in the dashboard, under <strong>Settings</strong>, <strong>Password</strong>.
                    </Value>,
                  ],
                  [
                    <Name key="n">VMBRIDGE_ENCRYPTION_KEY</Name>,
                    <Value key="v" value="generated">
                      Encrypts provider keys, the GitHub token, agent sign-ins and environment variables. Don&apos;t change it: VM Bridge will not
                      start with a different key.
                    </Value>,
                  ],
                  [
                    <Name key="n">VMBRIDGE_PUBLIC_URL</Name>,
                    <Value key="v" value={<Code>{"https://${{RAILWAY_PUBLIC_DOMAIN}}"}</Code>}>
                      The address VM Bridge puts in pairing links and answers the dashboard on.
                    </Value>,
                  ],
                  [
                    <Name key="n">PORT</Name>,
                    <Value key="v" value={<Code>3774</Code>}>
                      The port VM Bridge listens on. The service&apos;s domain forwards to it.
                    </Value>,
                  ],
                  [
                    <Name key="n">RAILWAY_DEPLOYMENT_DRAINING_SECONDS</Name>,
                    <Value key="v" value={<Code>30</Code>}>
                      How long Railway waits before it ends a service it asked to stop. VM Bridge uses the time to put idle VMs to sleep.
                    </Value>,
                  ],
                ]}
              />
              <p>Three more are optional:</p>
              <List
                items={[
                  <>
                    <Code>VMBRIDGE_OPENCODE_DOMAIN</Code>: a wildcard domain that gives each project{" "}
                    <a href={`${github}#opencode-connections`} className={link}>
                      its own OpenCode address
                    </a>
                    .
                  </>,
                  <>
                    <Code>VMBRIDGE_ENABLE_AWS_PROVIDER</Code>: set it to <Code>1</Code> to use{" "}
                    <a href={`${github}/blob/main/docs/PROVIDERS.md`} className={link}>
                      AWS
                    </a>
                    , which is experimental.
                  </>,
                  <>
                    <Code>VMBRIDGE_ENABLE_SSH_PROVIDER</Code>: set it to <Code>1</Code> to use your own Linux machines over SSH, which is experimental
                    too.
                  </>,
                ]}
              />
            </Section>

            <Section id="domain" title="Custom domain">
              <p>
                Add the domain to the service in Railway, on port <Code>3774</Code>. Then set <Code>VMBRIDGE_PUBLIC_URL</Code> to it, such as{" "}
                <Code>https://bridge.example.com</Code>, and redeploy. The dashboard answers only on the address in that variable, and new pairing
                links use it.
              </p>
            </Section>

            <Section id="updates" title="Updates">
              <p>
                The template follows the repository&apos;s main branch, where every merge is a release. When there is a new one, Railway shows an
                update in your project. Apply it there to build and run the new version. Your data stays on the volume.
              </p>
              <List
                items={[
                  <>
                    The dashboard also says when a release is out, with the command <Code>vmbridge update</Code>. That command is for VM Bridge on
                    your own computer. On Railway, apply the update in Railway.
                  </>,
                  "VM Bridge is offline for a short while during an update, because a service with a volume stops before the new one starts. T3 Code reconnects on its own.",
                ]}
              />
            </Section>

            <Section id="differences" title="Differences on Railway">
              <p>VM Bridge works as it does on your own computer, apart from a few things:</p>
              <List
                items={[
                  "It has one address: Railway's, or your own domain. The container's own addresses, which the dashboard also lists, only work inside it.",
                  <>
                    There is no setup link. The first password comes from <Code>VMBRIDGE_PASSWORD</Code>.
                  </>,
                  <>
                    It can&apos;t read the skills or <Code>AGENTS.md</Code> on your computer. Upload skills, and paste <Code>AGENTS.md</Code> and{" "}
                    <Code>CLAUDE.md</Code>, under <strong>Skills</strong> in the dashboard.
                  </>,
                  "Everyone reaches it through Railway's proxy, so new browsers share one limit on failed logins. A browser that logged in before has its own.",
                ]}
              />
            </Section>

            <Section id="cost" title="Cost">
              <p>
                VM Bridge is free and open source. Railway bills the service for the CPU, memory and volume space it uses, and it runs all the
                time. Your VM providers bill the VMs, which VM Bridge puts to sleep when they are idle.
              </p>
            </Section>

            <Section id="manual" title="Without the template">
              <p>You can make the same setup by hand, for example from your own fork:</p>
              <Steps>
                <li>
                  In a Railway project, deploy the repository from GitHub. Railway finds the <Code>Dockerfile</Code> at its root.
                </li>
                <li>
                  Under <strong>Settings</strong>, <strong>Networking</strong>, generate a domain on port <Code>3774</Code>. Do this before the
                  variables, because <Code>VMBRIDGE_PUBLIC_URL</Code> is made from it.
                </li>
                <li>
                  Add the{" "}
                  <a href="#variables" className={link}>
                    five variables
                  </a>{" "}
                  above. Choose a password, and generate the encryption key with <Code>openssl rand -base64 32</Code>.
                </li>
                <li>
                  Attach a volume mounted at <Code>/data</Code>. Without it, everything VM Bridge saves is lost on the next deploy.
                </li>
                <li>
                  Under <strong>Settings</strong>, <strong>Deploy</strong>, set the healthcheck path to <Code>/dashboard</Code>.
                </li>
              </Steps>
              <p>
                Keep one replica and leave <strong>Serverless</strong> off. VM Bridge holds T3 Code&apos;s connections open and runs the timers that
                put idle VMs to sleep, so it has to stay running.
              </p>
            </Section>

            <section className={`${innerPad} py-12 lg:py-14 xl:grid xl:grid-cols-[minmax(0,15rem)_minmax(0,46rem)] xl:gap-x-12`}>
              <h2 className="title xl:text-[1.75rem]">Next</h2>
              <div className="mt-4 xl:mt-1">
                <p className="text-pretty text-muted-foreground">
                  The docs explain how work reaches a VM, when VMs sleep and wake, and where your keys live. If something doesn&apos;t work, open an
                  issue on GitHub.
                </p>
                <div className="mt-5 flex flex-wrap gap-2">
                  <Link href="/docs" className={`${primaryButton} group`}>
                    {copy.install.docs}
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
