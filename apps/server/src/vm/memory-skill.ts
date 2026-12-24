import type { SkillFile } from "@vmbridge/contracts";
import { root } from "./runtime.ts";
import { skillHash } from "./skills.ts";

/** An agent makes this file to ask for more memory. VM Bridge looks for it with every reading of the VM (see stats.ts). */
export const needMemoryPath = `${root}/need-memory`;

const skillMd = `---
name: vmbridge-memory
description: Moves this session to a machine with more memory. Use when a build, test or install was killed for lack of memory, such as exit code 137, "Killed" or "out of memory", and running fewer jobs at once does not fix it.
---

# Get more memory

A bigger machine costs the user more for as long as it runs, so ask for one only when the work needs it.

1. Run \`free -h\`, and check that memory is what ran out. If fewer parallel jobs would do, use those instead.
2. Save your work to files. Everything running on this machine stops, such as dev servers, in every session on it.
3. Run \`touch ${needMemoryPath}\`, then \`sleep 100\`. The machine restarts with more memory within a few minutes, and this session goes on where it was. Start what you need again.
4. Run \`free -h\` again. If there is no more memory than before, no bigger machine was available: do not ask again, and tell the user.
`;

/** A skill every VM gets that can have more memory (see \`Fleet.canGrow\`), besides the installed ones, as \`screenSkill\` is. */
const files: SkillFile[] = [{ path: "SKILL.md", data: Buffer.from(skillMd).toString("base64") }];
export const memorySkill = { name: "vmbridge-memory", files, hash: skillHash(files) };
