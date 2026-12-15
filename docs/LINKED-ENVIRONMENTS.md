# Linked environments

An agent in a VM Bridge thread can work on another T3 Code machine. The link belongs to the T3 server running that thread. Other agents on that same VM can also use it, within the access level you grant. Giving a device permission to approve links is separate from granting an agent access to another machine.

## Device permissions

Every paired device can manage linked environments by default, including existing devices when you upgrade. This lets the device approve and remove links and explicitly confirm creating a VM, which may incur charges. Pairing alone never links a machine or creates a VM.

In **Settings > Devices**, turn off **Manage linked environments** when creating a pairing link or on an existing device. The choice stays with that pairing. Every new pairing starts enabled, even if another device had the same name. Turning off management leaves existing links in place and still allows reading linked threads.

On the host, `vmbridge links` lists devices and their permissions. Use `vmbridge links remove <device-id>` to turn management off or `vmbridge links allow <device-id>` to turn it on. A unique device name also works. The server checks each action immediately. Within 30 seconds it asks the affected device to reconnect so T3 refreshes the controls.

## Link from a thread

Ask the agent to link a machine. In the T3 request card, choose a machine and an access level. For a build, start with approval required. Enter any pairing code in T3's private dialog only. After the link succeeds the agent can list linked environments, select the remote project and use T3's remote thread tools.

- **Other T3 servers** can use any address the source VM can reach and T3 accepts.
- **This computer** can use the normal machine picker. If T3 asks for an address, enter `https://local.vmbridge.invalid`. Use a pairing code from this computer's T3 server if T3 cannot supply it automatically. VM Bridge reads the local T3 desktop runtime, checks the selected identity and forwards the link through SSH.
- **A managed VM** has a private address in `vmbridge links`. Enter `https://<vm-id>.vmbridge.invalid` and the confirmation word `LINK` in the code field. This can wake the named VM. VM Bridge asks that VM for a one-time T3 code at the access level selected.
- **A new VM** requires an open request card. Enter `https://new.vmbridge.invalid` and the confirmation word `CREATE`. This can incur charges. VM Bridge uses the configured default provider, size and budget rules. For a registered repository it prepares a fresh checkout and registers the project on the new VM. Uncommitted edits do not follow. Repeated answers to the same card reuse the reservation. If setup fails after creation, check the dashboard for the allocated VM before trying a different card.

The confirmation words are actions available only to authorized devices. They are not credentials. These special addresses are interpreted by VM Bridge and do not require DNS. The AWS provider uses an unused EC2 instance you selected in Accounts. It never launches new EC2 instances. Providers that create machines can provision a new one.

## Prepare a test run before linking

For an active thread on a VM Bridge VM, run `vmbridge links prepare daytona <thread-id>` from a paired terminal. The bridge prefers an idle Daytona machine with the project and prepares the checkout for a registered repository. To allow creation when no VM is available, explicitly pass `--create`. This can incur charges. Without that flag the bridge can wake an existing machine but cannot create one.

The result names the environment and says whether the source VM already has a reachable link. If linked, the agent can use that environment immediately with its existing access. Otherwise use the returned `https://run.vmbridge.invalid` address with `LINK` on the request card from the same run. The bridge retains the machine choice across retries. It refuses to switch providers or replace a lost VM within the same run.

- Omit the provider with `vmbridge links prepare <thread-id>` to pick a provider or a specific machine interactively. The list includes all non-removed VMs. An unavailable selection fails without substituting a different VM.
- On a pending card, `https://daytona.vmbridge.invalid` with `LINK` picks an available Daytona machine. With `CREATE` it can also create one if needed. Substitute another configured provider ID for `daytona`.
- The T3 machine picker lists saved environments and T3 Connect machines. A VM Bridge connection appears there as one environment when it is not the current one. [Upstream builds this list in the client](https://github.com/pingdotgg/t3code/blob/39f58555b65ffd01b9ab11624d13bf430a8c7887/packages/client-runtime/src/linkRequest.ts). The terminal picker belongs to VM Bridge.

## Boundaries

- Private routes require the Bun service and an AWS or Vast.ai source VM that allows SSH reverse forwarding. The destination must support T3 peer links. A managed provider that uses the Authorization header for its own previews cannot carry a separate T3 link bearer.
- The source sees a loopback address. VM Bridge accepts only peer discovery, pairing, MCP and linked-thread routes on that tunnel. The destination enforces T3 access, mode limits and revocation. A different device cannot reuse a source VM's loopback address as a direct connection.
- A request from Settings without a thread uses the home VM. Use the request card to choose a different source. Lists combine awake sources and remembered names. When several VMs link to one destination, management shows a separate entry for each source. A thread URL with only the destination ID prefers a connected source, then sorts by VM ID. A denied read never retries under another grant.
- Use T3's unlink action to remove the link. Verify revocation on the destination if it was offline. Removing a link leaves the machine and its files intact.
- VM Bridge does not itself accept inbound MCP sign-ins as one fleet-wide T3 server. Links are directional. Linking a VM to the Mac does not grant the Mac a reverse link.
