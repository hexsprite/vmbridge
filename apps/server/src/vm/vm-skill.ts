import type { SkillFile } from "@vmbridge/contracts";
import { root } from "./runtime.ts";
import { skillHash } from "./skills.ts";

/** Where an agent finds what is true of its VM now (see `VmFacts`). */
export const vmFactsPath = `${root}/vm.json`;

const skillMd = `---
name: vmbridge-vm
description: How the cloud VM you run on behaves. It sleeps when no agent works, which can end servers and background jobs. Read this before you start a server or a long job, before you plan something for later, when a process, server or disk space is gone, and before you finish a change people can see in a browser.
---

# The VM you run on

VM Bridge runs this VM and puts it to sleep when no agent works on it. The user is on another computer. \`cat ${vmFactsPath}\` shows what holds now:

- \`sleepsAfterIdleMinutes\`: how long after work ends the VM sleeps.
- \`memorySurvivesSleep\`: when true, processes stop during sleep and go on after it. When false, sleep ends every process and only files stay.
- \`size\`: its vCPUs and memory. \`df -h /workspace\` shows the disk.
- \`usersOwnMachine\`: when it is there, this is the user's own computer and not a VM made for you. It stays on when the VM sleeps. Change and delete only what you made, and ask before you install system packages, change system settings or restart it.
- \`budget\`: the user's budget for all VMs this month and what is left of it, in dollars. Null when none is set.

## Work that takes long

Only agents keep the VM awake: a running turn, or a question or approval waiting for the user. A background process does not, however you started it, and neither does \`t3_background_wait\`.

- Wait for a long job inside your turn, until it ends. If your turn ends first, the VM can sleep in the middle of the job.
- For something later or repeated, use T3 Code's \`schedule_task\`. The VM wakes for it. A process that waits, or cron, would sleep with the VM.
- In a new turn, check that a server you started before still runs. Start it again if not.

## Showing a page

\`localhost\` links do not open on the user's computer. To show a page this VM serves, open its port with T3 Code's \`preview_open\`, passing \`target\` instead of \`url\`.

After a change people can see in a browser, let the user see it without running it:

1. Open the page and go through what you changed.
2. Take a screenshot with \`preview_snapshot\` and \`save=true\`. When it moves or takes several steps, record it with \`preview_recording_start\` and \`preview_recording_stop\`.
3. Put it in your last message as a Markdown image with the file's absolute path.

If the browser does not start on this VM, say that you could not look at the page.

## Disk

All repositories and worktrees on this VM share one disk, and a VM with less than 3 GB free gets no new threads. Remove build output and downloads you made once you no longer need them. Leave what you did not make.
`;

/** A skill every VM gets besides the installed ones. It is not in the skills list, as the user did not install it. */
const files: SkillFile[] = [{ path: "SKILL.md", data: Buffer.from(skillMd).toString("base64") }];
export const vmSkill = { name: "vmbridge-vm", files, hash: skillHash(files) };
