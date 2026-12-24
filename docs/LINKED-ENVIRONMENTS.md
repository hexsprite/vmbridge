# Linked environments

An agent in a VM Bridge thread can work on another T3 Code machine. The link belongs to the T3 server running that thread. Other agents on that same VM can also use it, within the access level you grant. Giving a device permission to approve links is separate from granting an agent access to another machine.

## Device permissions

Every paired device can manage linked environments by default, including existing devices when you upgrade. This lets the device approve and remove links and explicitly confirm creating a VM, which may incur charges. Pairing alone never links a machine or creates a VM.

In **Settings > Devices**, turn off **Manage linked environments** when creating a pairing link or on an existing device. The choice stays with that pairing. Every new pairing starts enabled, even if another device had the same name. Turning off management leaves existing links in place and still allows reading linked threads.

On the host, `vmbridge links` lists devices and their permissions. Use `vmbridge links remove <device-id>` to turn management off or `vmbridge links allow <device-id>` to turn it on. A unique device name also works. The server checks each action immediately. Within 30 seconds it asks the affected device to reconnect so T3 refreshes the controls.

## Link from a thread

Ask the agent to link a machine. In the T3 request card, choose a machine and an access level. For a build, start with approval required. Enter any pairing code in T3's private dialog only. After the link succeeds the agent can list linked environments, select the remote project and use T3's remote thread tools.

- **Other T3 servers** can use any address the source VM can reach and T3 accepts.
- **This computer** can use the normal machine picker. If T3 asks for an address, enter `https://local.vmbridge.invalid`. Use a pairing code from this computer's T3 server if T3 cannot supply it automatically. VM Bridge reads the local T3 desktop runtime, checks the selected identity and forwards the link over a private route.
- **A managed VM** has a private address in `vmbridge links`. Enter `https://<vm-id>.vmbridge.invalid` and the confirmation word `LINK` in the code field. This can wake the named VM. VM Bridge asks that VM for a one-time T3 code at the access level selected.
- **A new VM** requires an open request card. Enter `https://new.vmbridge.invalid` and the confirmation word `CREATE`. This can incur charges. VM Bridge uses the configured default provider, size and budget rules. For a registered repository it prepares a fresh checkout and registers the project on the new VM. Uncommitted edits do not follow. Repeated answers to the same card reuse the reservation. If setup fails after creation, check the dashboard for the allocated VM before trying a different card.

The confirmation words are actions available only to authorized devices. They are not credentials. These special addresses are interpreted by VM Bridge and do not require DNS. The AWS provider uses an unused EC2 instance you selected in Accounts. It never launches new EC2 instances. Providers that create machines can provision a new one.

## Prepare a test run before linking

For an active thread on a VM Bridge VM, run `vmbridge links prepare daytona <thread-id>` from a paired terminal. The bridge prefers an idle Daytona machine with the project and prepares the checkout for a registered repository. To allow creation when no VM is available, explicitly pass `--create`. This can incur charges. Without that flag the bridge can wake an existing machine but cannot create one.

The result names the environment and says whether the source VM already has a reachable link. If linked, the agent can use that environment immediately with its existing access. Otherwise use the returned `https://run.vmbridge.invalid` address with `LINK` on the request card from the same run. The bridge retains the machine choice across retries. It refuses to switch providers or replace a lost VM within the same run.

- Omit the provider with `vmbridge links prepare <thread-id>` to pick a provider or a specific machine interactively. The list includes all non-removed VMs. An unavailable selection fails without substituting a different VM.
- On a pending card, `https://daytona.vmbridge.invalid` with `LINK` picks an available Daytona machine. With `CREATE` it can also create one if needed. Substitute another configured provider ID for `daytona`.
- The T3 machine picker lists saved environments and T3 Connect machines. A VM Bridge connection appears there as one environment when it is not the current one. [Upstream builds this list in the client](https://github.com/pingdotgg/t3code/blob/9399eccfe4076de1f74151ce0f837a3a05ff8f28/packages/client-runtime/src/linkRequest.ts). The terminal picker belongs to VM Bridge.


## Link another computer to VM Bridge

Choose VM Bridge in T3 on the other computer. A device with **Manage linked environments** can approve a code at the chosen access level. One link covers the compatible connected VMs and known sleeping VMs when the code was issued. Lists show connected VMs only. The first targeted call to a sleeping VM checks its identity and obtains its own credential. Pairing does not start a machine. Calls can later wake a linked VM. A new VM or a replacement with a different T3 identity never inherits the old credential.

### Mac mini to Daytona

Choose **VM Bridge** in T3. VM Bridge selects the VM for the job. The T3 picker still shows one destination.

To enable agent preparation, pair the source computer's CLI using `vmbridge login` with a device allowed to manage links. In T3's MCP settings add the installed `vmbridge` executable as a stdio server with the single argument `mcp`. Only enable it for agents you trust to prepare registered repositories and wake VMs. This tool reads the saved CLI pairing. It cannot pair itself.

For a request like “Run the tests on Daytona”, the agent can now follow these steps.

1. Read the local `environmentId` from `t3_environment_links`. Call `vmbridge_prepare_run` with that `senderEnvironmentId`, provider `daytona`, the registered repository, and a unique `runId`. Supply the current `threadId` if T3 did not set it. Preparation prefers an available VM with the repository. A new billable VM requires a separate confirmation in a client supporting MCP forms.
2. If the returned environment is missing, request the link with `t3_environment_link`. Approve VM Bridge at the desired access level. Preparation alone grants no access.
3. Pass the returned `environmentId`, `projectId` and `clientRequestId` to `t3_thread_launch` with the task. The project ID is valid for this source thread for 15 minutes. Repeating preparation with the same run ID renews it. Parallel jobs use distinct run IDs.
4. If the existing link excludes this VM, repeat preparation with the same inputs. Confirm the link extension and retry the launch. This gives the link access to the entire VM at the existing level until the link ends. A read-only link cannot launch work. Without MCP form support the tool declines charges and link extensions.

### Terminal alternative

From a paired terminal, run `vmbridge links prepare daytona <thread-id> --from <mac-environment-id> --project <bridge-project-id> --run <run-id>`. Use the ID of a registered repository. Pass `--create` only to authorize a billable sandbox if no eligible one exists. Repeating the same run ID reuses the reservation.

In the Mac thread, choose **VM Bridge** once. When the link already includes that machine, launch directly. The next launch or import from the same environment and thread for that project in the next 15 minutes uses the prepared checkout. A newer preparation for the same source thread and project replaces the pending choice. The sender information only selects a VM within the existing grant. If a new VM is outside an older grant, a manager must add it explicitly or pair again.

### Manager API

A link manager can use these routes with its device bearer.

- `POST /api/auth/pairing-token` with `purpose` set to `peer-link` and an `access` level returns a one-use credential. Keep it private. An optional `pin` names a prepared `vmId` and `projectId`.
- `GET /api/vmbridge/peer-links` lists pending and active link IDs, access levels and VM IDs.
- `POST /api/vmbridge/peer-links/pin` takes the link `id`, `vmId` and `projectId`. It can add a connected or sleeping VM with that checkout to the link at the existing access level. The next launch for the project uses it. Include both `senderEnvironmentId` and `senderThreadId` to limit the pin to one source thread. Retries with the same T3 request ID stay on the first VM. Existing threads stay with their owner.
- `POST /api/auth/pairing-links/revoke` with the link `id` cancels a code or ends a link. Revocation takes effect at the bridge immediately. Each reachable VM also gets a revocation request.

## Sleep while a linked task runs

An agent on a VM can give a task to a linked machine, end its turn and continue when the task ends. T3 on the VM collects the result, so the VM has to be awake for that.

- **Links VM Bridge carries** (this computer and managed VMs): the VM sleeps as usual. VM Bridge checks the task every 15 seconds and wakes the VM once it ended. If the other machine is offline, the VM stays asleep until it answers.
- **Links the VM opened directly**, such as a Tailscale address: VM Bridge cannot check the task, so the VM stays awake until it ends. It also stays awake if that machine goes offline before the task ends.

When AWS takes a spot instance back, VM Bridge connects to it again once AWS has capacity, and T3 then collects the result. A spent budget that refuses wakes also refuses these.

## Boundaries

- The Bun service uses reverse SSH on AWS and Vast.ai. Other managed sources require T3 preview tunnels for a private loopback helper. Providers that reserve the Authorization header can also receive links over this helper. Signed Git bundle uploads allow 50 MiB through both direct and private routes. Other helper requests are limited to 16 MiB.
- To take a whole VM to another provider, unpushed files and all, use **Move to another provider** in its menu on the dashboard. It needs no link.
- A handoff creates a destination thread and can continue the turn there. Moving between managed workspaces needs an idle parent thread, a writable private link and a Git project with a commit on each side. A scratch or local repository without a remote can use an explicit destination project when T3 allows it. The destination gets a new worktree. Plain folders and exact directory destinations are unsupported. If a reply is lost, retry the same move. VM Bridge checks the recorded handoff and destination worktree before reporting success.
- The source sees a loopback address. VM Bridge accepts only peer discovery, pairing, MCP, signed handoff uploads and linked-thread routes on that tunnel. The destination enforces T3 access, mode limits and revocation. A different device cannot reuse a source VM's loopback address as a direct connection.
- A request from Settings without a thread uses the home VM. Use the request card to choose a different source. Lists combine awake sources and remembered names. When several VMs link to one destination, management shows a separate entry for each source. A thread URL with only the destination ID prefers a connected source, then sorts by VM ID. A denied read never retries under another grant.
- Use T3's unlink action to remove the link. Verify revocation on the destination if it was offline. Removing a link leaves the machine and its files intact.
- Links are directional. Linking a VM to the Mac does not grant the Mac a reverse link. An inbound link can call T3 peer tools and read linked threads. It cannot sign in as a device or manage other links.
