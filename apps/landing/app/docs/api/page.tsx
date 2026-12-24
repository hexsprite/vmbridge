import type { Metadata } from "next";
import Link from "next/link";
import { Footer, Nav } from "@/components/Chrome";
import type { DocsGroup } from "@/components/DocsNav";
import { DocsAside, DocsContents, DocsSection, sectionNumbers } from "@/components/DocsPage";
import { Block, Code, List, Table } from "@/components/Prose";
import { copy } from "@/lib/copy";
import { openGraph } from "@/lib/site";
import { innerPad, railShell } from "@/lib/styles";

const title = "CI and HTTP API";
const description = "Use VM Bridge from a CI job or a script: make a token, run commands on a VM, and the HTTP routes behind the vb commands.";

export const metadata: Metadata = {
  title: { absolute: `${title} - VM Bridge` },
  description,
  alternates: { canonical: "/docs/api" },
  openGraph: { ...openGraph, url: "/docs/api", title, description },
};

const groups: DocsGroup[] = [
  {
    label: "CI",
    sections: [
      { id: "token", title: "Make a token" },
      { id: "job", title: "Use it in a job" },
    ],
  },
  {
    label: "HTTP",
    sections: [
      { id: "requests", title: "Requests" },
      { id: "vms", title: "VMs" },
      { id: "exec", title: "Run a command" },
      { id: "tokens", title: "Tokens" },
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

export default function ApiGuide() {
  return (
    <>
      <Nav />
      <div className={railShell}>
        <header className={`${innerPad} py-14 lg:py-20`}>
          <div className="font-mono text-[13px] text-faint">
            <Link href="/docs" className="transition-colors duration-150 hover:text-foreground">
              {copy.docs.eyebrow}
            </Link>{" "}
            <span className="text-white/20">/</span> API
          </div>
          <h1 className="display mt-4">{title}</h1>
          <p className="mt-4 max-w-[40rem] text-pretty text-[17px] text-muted-foreground">
            A CI job or a script can make, use and delete VMs with the <Code>vb</Code> commands, or over HTTP.
          </p>
        </header>
        <div className="border-t border-white/10 lg:grid lg:grid-cols-[15rem_minmax(0,1fr)]">
          <DocsAside groups={groups} />
          <main className="min-w-0 divide-y divide-white/10">
            <DocsContents groups={groups} />

            <Section id="token" title="Make a token">
              <p>On the computer VM Bridge runs on, or one signed in with <Code>vb login</Code>:</p>
              <Block>vb token ci</Block>
              <List
                items={[
                  "It prints the token once. VM Bridge keeps only a hash of it.",
                  <>
                    It works for <Code>vb ls</Code>, <Code>new</Code>, <Code>wake</Code>, <Code>sleep</Code>, <Code>rm</Code> and <Code>exec</Code>.
                    It can&apos;t read threads, change settings or make another token.
                  </>,
                  <>
                    <Code>vb exec</Code> runs any command on any VM, and a VM holds your code, your GitHub token and your agent sign-ins. Keep the token as safe as those.
                  </>,
                  "Remove it under Settings, Devices. It also ends after 30 days without use.",
                ]}
              />
            </Section>

            <Section id="job" title="Use it in a job">
              <p>
                Save the token as a secret and set two variables. The job has to reach VM Bridge, so use an address that works from the internet, or join the job to
                your tailnet first.
              </p>
              <Table
                head={["Variable", "Value"]}
                rows={[
                  [<Code key="u">VMBRIDGE_URL</Code>, "The address of VM Bridge, such as https://bridge.example.com"],
                  [<Code key="t">VMBRIDGE_TOKEN</Code>, "The token"],
                ]}
              />
              <Block>vb exec --rm -- bun test</Block>
              <p>
                This runs the command on a new VM, in a checkout of the repository the job is in, deletes the VM, and exits with the command&apos;s exit code. The{" "}
                <Link href="/docs#terminal" className={link}>
                  terminal commands
                </Link>{" "}
                all work the same way.
              </p>
              <p>
                <strong>Check out a branch by name first.</strong> CI services often check out a commit without one, such as GitHub Actions on a pull request, and the command
                then runs on the default branch. In GitHub Actions, give <Code>actions/checkout</Code> this <Code>ref</Code>:
              </p>
              <Block>{`ref: \${{ github.head_ref || github.ref_name }}`}</Block>
            </Section>

            <Section id="requests" title="Requests">
              <p>Send the token as a bearer token, and any body as JSON.</p>
              <Block>{`curl -H "Authorization: Bearer $VMBRIDGE_TOKEN" $VMBRIDGE_URL/api/vmbridge/vms`}</Block>
              <p>
                What takes a while answers with one JSON object per line as it goes on. Empty lines keep the connection open. The status is 200 once the work starts, so
                read the last line: it is the result, or an <Code>error</Code>.
              </p>
              <Table
                head={["Status", "Meaning"]}
                rows={[
                  ["400", "Something in the request is missing or wrong."],
                  ["401", "The token is unknown, removed or expired."],
                  ["403", "The token may not do this."],
                  ["404", "There is no such VM."],
                  [
                    "409",
                    <>
                      It can&apos;t be done now. When something still runs on the VM, <Code key="r">running</Code> names it.
                    </>,
                  ],
                ]}
              />
              <p>Other paths are for T3 Code and the CLI, and can change in any release.</p>
            </Section>

            <Section id="vms" title="VMs">
              <p>
                <Code>{"<vm>"}</Code> is a VM&apos;s name or ID.
              </p>
              <Table
                head={["Request", "What it does"]}
                rows={[
                  [<Code key="1">GET /api/vmbridge/vms</Code>, <>Lists the VMs, in <Code key="v">vms</Code>.</>],
                  [
                    <Code key="2">POST /api/vmbridge/vms</Code>,
                    <>
                      Makes a VM. The body can have a <Code key="p">provider</Code> and a <Code key="s">size</Code>, such as <Code key="x">{'{"provider":"boat","size":"4x8"}'}</Code>.
                    </>,
                  ],
                  [<Code key="3">{"GET /api/vmbridge/vms/<vm>"}</Code>, <>Shows one VM, with what runs on it in <Code key="r">running</Code>.</>],
                  [<Code key="4">{"POST /api/vmbridge/vms/<vm>/wake"}</Code>, "Wakes it."],
                  [<Code key="5">{"POST /api/vmbridge/vms/<vm>/sleep"}</Code>, "Puts it to sleep."],
                  [<Code key="6">{"DELETE /api/vmbridge/vms/<vm>"}</Code>, "Deletes it and its disk."],
                ]}
              />
              <p>
                Making, waking, sleeping and deleting answer in lines: <Code>step</Code> and <Code>detail</Code> say what happens now, and the last one has the{" "}
                <Code>vm</Code>. Sleeping and deleting are refused while something runs, unless you add <Code>?force=1</Code>.
              </p>
            </Section>

            <Section id="exec" title="Run a command">
              <Block>{`curl -N -X POST -H "Authorization: Bearer $VMBRIDGE_TOKEN" \\
  -d '{"command":["bun","test"],"remote":"https://github.com/acme/shop.git","rm":true}' \\
  $VMBRIDGE_URL/api/vmbridge/exec`}</Block>
              <Table
                head={["Field", "Meaning"]}
                rows={[
                  [<Code key="c">command</Code>, "The command, as a list of words. For pipes, run a shell."],
                  [<Code key="r">remote</Code>, "The repository to check out for it."],
                  [<Code key="b">branch</Code>, "The branch to check out. Leave it out for the default one."],
                  [<Code key="v">vm</Code>, "Run on this VM instead, in /workspace."],
                  [<Code key="m">rm</Code>, "Run on a new VM and delete it afterwards."],
                ]}
              />
              <p>
                The answer comes in lines: <Code>stdout</Code> and <Code>stderr</Code> as they are written, then <Code>exit</Code> with the exit code. Closing the connection stops
                the command.
              </p>
            </Section>

            <Section id="tokens" title="Tokens">
              <p>
                <Code>POST /api/vmbridge/tokens</Code> with <Code>{'{"name":"ci"}'}</Code> answers with a new <Code>token</Code>. It needs a device paired with full access, so a token
                can&apos;t make another.
              </p>
            </Section>
          </main>
        </div>
      </div>
      <Footer />
    </>
  );
}
