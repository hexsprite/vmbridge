/** Asks an agent to write a repository's `vb-init.sh`. How the script runs is in the server's vm/init-script.ts. */
export const setupPrompt = (repo: string) => `Write a setup script for ${repo}, so every new VM starts with the tools this repository needs. If it already has a vb-init.sh, bring that up to date.

1. Find out what is needed. Read the README, the CI workflows, the lockfiles and the files that pin tool versions, then install, build and test the project the way they say.

2. Write vb-init.sh in the root of the repository. VM Bridge runs it like this:
- Once, with bash -e, on a new Linux VM, before the repository is cloned. It cannot use the repository's files, stops at the first command that fails, and has 30 minutes.
- Without any sign-ins or environment variables. Never put a password, key or token in it.
- sudo works. Put commands in ~/.local/bin or a system folder such as /usr/local/bin: agents do not see changes to PATH or to shell files.
- Node, npm, git, gh, Claude Code and Codex are already there.
- It is for tools only, such as system packages, language versions, browsers and the package manager. VM Bridge installs the packages of a bun, pnpm, Yarn or npm lockfile itself.
- A service it starts may not be running on a new VM.
Use the versions the repository pins, and keep it short. Running it twice must work.

3. Prove it. Run it from your home folder without your sign-ins:
cd ~ && env -i HOME="$HOME" USER="$(id -un)" PATH="$PATH" CI=1 DEBIAN_FRONTEND=noninteractive bash -e <path to the repository>/vb-init.sh
Then install the project's packages and run its tests. This machine may have tools that somebody installed by hand, so check that the script installs every tool the tests use that is not listed above. If a test fails for another reason, say which one and why.

4. Add this line to the repository's AGENTS.md or CLAUDE.md, whichever it has, or to a new AGENTS.md:
When you install a tool this repository needs and the VM does not have, add it to vb-init.sh too.

5. Open a pull request with these changes. Say what the script installs and show the result of the tests. Do not merge it. VM Bridge uses the script once it is on the default branch.
`;
