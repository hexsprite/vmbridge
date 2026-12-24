# T3 Code compatibility

This reference covers the methods and routes an unmodified T3 Code client can use through VM Bridge.

Checked against T3 Code `v0.1.17-nightly.20261214.6183`, commit `9399eccfe407`. Its orchestration protocol is version 2, the one VM Bridge's `/ws` accepts. The scores describe [VM Bridge 1.1.33](https://github.com/vkpdeveloper/vmbridge/tree/17093a8) with the following changes applied together. These results describe the tested combination, ahead of a release.

- [#190](https://github.com/vkpdeveloper/vmbridge/pull/190) searches saved conversations.
- [#192](https://github.com/vkpdeveloper/vmbridge/pull/192) provides terminals and the permission required by preview tunnels.
- [#193](https://github.com/vkpdeveloper/vmbridge/pull/193) routes thread and pull request actions, handles cancellation and reports capabilities.
- [#194](https://github.com/vkpdeveloper/vmbridge/pull/194) routes MCP apps, tool discovery and inline images.
- [#195](https://github.com/vkpdeveloper/vmbridge/pull/195) supports no-project threads, scratch projects and workspace management.
- [#196](https://github.com/vkpdeveloper/vmbridge/pull/196) discovers local servers and relays preview tunnels.
- [Linked environments](LINKED-ENVIRONMENTS.md) covers both directions, approvals, preparing a VM for one run and the limits of the native picker.
- [#200](https://github.com/vkpdeveloper/vmbridge/pull/200) through [#206](https://github.com/vkpdeveloper/vmbridge/pull/206) add source-specific links, terminal viewers, handoff, cancellation, the MCP gateway, preview profiles and private routes. [#207](https://github.com/vkpdeveloper/vmbridge/pull/207) accepts inbound peer connections.
- The current stack adds persistent draft terminals, 50 MiB signed handoffs, sleeping VM approvals, prepared launches, MCP routing, provider cancellation, handoff recovery and cross-VM previews.

On the released 1.1.33 baseline against nightly 6120, 51 of 274 RPC methods were compatible, 65 partial and 158 unsupported. Of 100 HTTP and media routes, 13 were compatible, 3 partial and 84 unsupported.

## Totals

<!-- t3-compat:totals:start -->
| Surface | Compatible | Partial | Unsupported | Total |
| --- | --- | --- | --- | --- |
| RPC methods | 92 | 93 | 90 | 275 |
| HTTP and media routes | 13 | 21 | 66 | 100 |

- RPC methods: 92 of 275 compatible (33%), 185 of 275 at least partly (67%).
- HTTP and media routes: 13 of 100 compatible (13%), 34 of 100 at least partly (34%).
<!-- t3-compat:totals:end -->

The first percentage counts compatible methods or routes. The second includes partial support. Every entry has the same weight, so the score does not measure how much of a typical session works.

T3's own phone alerts do not arrive through VM Bridge: they need T3 Connect, whose routes it refuses. VM Bridge sends its own instead, to the address under Settings, Notifications.

These ratings describe how the gateway handles a request. The client may hide a feature when a capability flag is missing. Live command output and PR checks require support from every reporting VM. Force stop, side chats and fresh context are checked again on the target VM. The checker verifies names and totals. It does not run each method or assign its rating.

## Verification

The inventory was checked against nightly 6183. Isolated 6183 servers verified a prepared launch and retry, plus Git handoff recovery after dropped replies. Cross-VM browser routing, cancellation and sleeping VM behavior used local fixtures. Isolated nightly 6171 servers exercised native peer pairing and revocation, thread launches, terminal viewers, Git handoff, preview uploads and MCP sign-in. Provider transport used local fixtures. The following tests used earlier nightlies. The combined checkout passed typecheck, the full local test suite with one provider test skipped, and the local Cloudflare Workers checks. Two isolated upstream nightly servers verified merged thread metadata, ordinary stop, opening and closing a terminal, tool discovery, image persistence and scratch ownership through the gateway. A media ticket opened a tunnel to a discovered local service through the nightly server. These tests used a local fleet fixture. They did not exercise paid cloud instances or every method listed here.

## Reading the tables

| Status | Meaning |
| --- | --- |
| Compatible | VM Bridge gets the request to the T3 server that owns it, waking that VM if it sleeps, or answers it itself the way T3 would, including while the VM sleeps. |
| Partial | It works with a limit the note names: only while the VM is awake, a reduced or stand-in answer, or only some forms of the request. |
| Unsupported | VM Bridge refuses it, cannot tell which VM it is for, or gives a fixed answer that does not do what the method does. |

Terms the notes use:

- **Wakes**: VM Bridge starts the VM if it sleeps, then forwards the request.
- **Awake only**: forwarded to the VM that owns it, but while that VM sleeps it fails with "This VM is asleep. Sending a message wakes it."
- **Refused**: fails with "VM Bridge does not support '&lt;method&gt;'."
- **Saved copy**: what VM Bridge stored from the VM, used while it sleeps.
- **Unroutable**: VM Bridge picks the VM from `threadId`, `parentThreadId`, `sourceThreadId`, `projectId`, `runId` or a path field such as `cwd`. Some methods handle lists such as `threadIds` or `projectIds` explicitly. A request with none of these fails with "VM Bridge cannot tell which VM this request is for."

### Scope

- **RPC methods**: every method in T3's `WsRpcGroup` (`packages/contracts/src/rpc.ts`), the group T3's server answers on `/ws`. `orchestration.dispatchCommand` is one row although it carries many command types.
- **HTTP and media routes**: every route T3's environment server mounts: the endpoints of its `EnvironmentHttpApi` (`packages/contracts/src/environmentHttp.ts`), the routes its server code adds with `HttpRouter.add`, and the agents' MCP server at `/mcp`.
- **Not counted**: the CLI's sign-in callback (`GET /callback`), which runs on its own listener for one sign-in, and T3's hosted relay, which is a separate service.

Forwarding a prefix is not support. VM Bridge forwards whole prefixes such as `orchestration.`, `projects.` and `pullRequests.` to VMs, but a method under one counts as compatible only when it reaches the right VM and behaves as on T3, including while that VM sleeps. A forwarded method that cannot be routed is Unsupported, and one that fails while its VM sleeps is Partial.

## Updating

1. For a new T3 Code tag, put the tag and its commit (`git ls-remote https://github.com/pingdotgg/t3code.git refs/tags/<tag>`) in the line at the top.
2. Run `bun scripts/t3-compat.ts`. It clones that tag, lists every method and route T3 registers, and names the ones with no row here and the rows T3 no longer registers. `--source <dir>` uses a T3 Code checkout on disk instead.
3. Add or remove those rows. When VM Bridge changes how it answers something, change that row's status and note, reading `apps/server/src/gateway/rpc.ts` and `http.ts` rather than the prefix lists, and update the VM Bridge version at the top.
4. Run `bun scripts/t3-compat.ts --write` to recount the totals. `bun test` checks offline that the totals match the rows.

## RPC methods

### Orchestration

| Method | Status | Notes |
| --- | --- | --- |
| `orchestration.dispatchCommand` | Partial | Side chats follow their source VM. Fresh context and side chats require support there. Ordinary stop is advertised when the fleet supports it. VM Bridge can acknowledge metadata changes and messages before replaying them on wake. A later rejection can appear as a reverted change. |
| `orchestration.launchThread` | Partial | Honors root on the primary VM. A managed repository defaults to a worktree when no strategy is supplied. Scratch threads stay on the home VM. |
| `orchestration.subscribeShell` | Compatible | Answered by VM Bridge with every VM's projects and threads merged: a full snapshot, then only what changed, at most twice a second. Resume cursors are not used. |
| `orchestration.subscribeThread` | Compatible | Live from the VM while it is awake, the saved copy while it sleeps. |
| `orchestration.getThreadProjection` | Partial | Asleep: the saved copy, which ignores `fields` and `subagentId`. |
| `orchestration.getArchivedShellSnapshot` | Compatible | Answered by VM Bridge from the merged shell. |
| `orchestration.getThreadTitles` | Compatible | Answered by VM Bridge from the merged shell. |
| `orchestration.searchThreads` | Partial | Merges live results with saved copies from disconnected VMs. Missing copies and differences in ranking can change the results. |
| `orchestration.searchThread` | Partial | Uses the saved transcript while asleep. Markdown and accent matching can differ. Requires a saved copy. |
| `orchestration.searchThreadStream` | Partial | Uses the saved transcript while asleep. Markdown and accent matching can differ. Requires a saved copy. |
| `orchestration.getThreadFamily` | Partial | Awake only. VM Bridge does not advertise `shellThreadFamilies`, so clients do not ask. |
| `orchestration.getWorktreeThreadIds` | Partial | Awake only. |
| `orchestration.getOlderSettledThreads` | Unsupported | Unroutable: it names projects only in `projectIds`. VM Bridge does not advertise `shellOlderSettled`, so clients do not ask. |
| `orchestration.getThreadLinkMetadata` | Compatible | Resolves IDs across active and archived threads on all VMs. |
| `orchestration.getTurnDiff` | Partial | Awake only. |
| `orchestration.getFullThreadDiff` | Partial | Awake only. |
| `orchestration.getTurnItem` | Partial | Awake only. |
| `orchestration.getWorkflowScript` | Partial | Awake only. |
| `orchestration.getNativeChildWork` | Partial | Awake only. |
| `orchestration.subscribeCommandOutput` | Partial | Streams on an awake VM. A sleeping VM needs a saved copy containing the finished command. |
| `orchestration.subscribePromptSuggestion` | Partial | Awake only. |
| `orchestration.stopWorkflow` | Compatible | Wakes. |
| `orchestration.forceStopThread` | Compatible | Wakes the owner and checks that it supports force stop. |

### Server

| Method | Status | Notes |
| --- | --- | --- |
| `server.probe` | Compatible | Answered by VM Bridge with `{}`; T3's `serverTime` is optional. |
| `server.getConfig` | Compatible | VM Bridge's fleet config. |
| `server.getSettings` | Compatible | VM Bridge's fleet settings. |
| `server.updateSettings` | Partial | Applies supported fleet settings. An MCP patch must target one owner. New definitions go to the home VM. |
| `server.upsertKeybinding` | Compatible | Kept by VM Bridge. |
| `server.removeKeybinding` | Compatible | Kept by VM Bridge. |
| `server.refreshProviders` | Compatible | Refreshes the agents across the fleet. |
| `server.updateProvider` | Compatible | Updates the agent on every VM with an older version, waking those VMs. |
| `server.discoverSourceControl` | Partial | Answered by VM Bridge: Git and GitHub only. |
| `server.getProviderRuntimeModeLimits` | Partial | Awake only. |
| `server.reportClientActivity` | Unsupported | Acknowledged and dropped. VMs never hear that the user is active, which T3 uses to decide when background work runs. |
| `server.acceptAcpRegistryUrlAuth` | Unsupported | Refused. |
| `server.checkOtlpEndpoint` | Unsupported | Refused. |
| `server.checkSecretSource` | Unsupported | Refused. |
| `server.commitDesktopUpdate` | Unsupported | Refused. |
| `server.deleteAcpRegistrySession` | Unsupported | Refused. |
| `server.disableAcpRegistryProvider` | Unsupported | Refused. |
| `server.getDatabaseStorage` | Unsupported | Refused. |
| `server.getHostResources` | Unsupported | Refused. |
| `server.getNpmRelease` | Unsupported | Refused. |
| `server.getProcessDiagnostics` | Unsupported | Refused. |
| `server.getProcessResourceHistory` | Unsupported | Refused. |
| `server.getResourceTelemetryHistory` | Unsupported | Refused. |
| `server.getStorageCleanupReport` | Unsupported | Refused. |
| `server.getTraceDiagnostics` | Unsupported | Refused. |
| `server.getUsageSummary` | Unsupported | Refused. |
| `server.importAcpRegistrySession` | Unsupported | Refused. |
| `server.listAcpRegistryProviders` | Unsupported | Refused. |
| `server.listAcpRegistrySessions` | Unsupported | Refused. |
| `server.listTextGeneratorModels` | Unsupported | Refused. |
| `server.logoutAcpRegistry` | Unsupported | Refused. |
| `server.prepareAcpRegistryAgent` | Unsupported | Refused. |
| `server.prepareTriage` | Unsupported | Refused. |
| `server.reclaimDatabaseSpace` | Unsupported | Refused. |
| `server.refreshUsageRates` | Unsupported | Refused. |
| `server.retryResourceTelemetry` | Unsupported | Refused. |
| `server.runStorageCleanup` | Unsupported | Refused. |
| `server.searchAcpRegistry` | Unsupported | Refused. |
| `server.setAcpRegistryProvider` | Unsupported | Refused. |
| `server.signalProcess` | Unsupported | Refused. |
| `server.uninstallAcpRegistryManagedBinary` | Unsupported | Refused. |
| `server.updateServer` | Unsupported | Refused. |
| `server.updateServerWithProgress` | Unsupported | Refused. |

### Subscriptions

| Method | Status | Notes |
| --- | --- | --- |
| `subscribeServerConfig` | Compatible | VM Bridge's fleet config. |
| `subscribeWorktreeSetup` | Compatible | Also reports VM Bridge's own steps: finding a VM and starting it. |
| `subscribePreviewEvents` | Compatible | Merged from the VMs. |
| `subscribeVcsBranch` | Compatible | |
| `subscribeVcsStatus` | Partial | Asleep: a stand-in with no working tree changes and no remote. |
| `subscribeProjectClones` | Compatible | VM Bridge's clone flow. |
| `subscribeDiscoveredLocalServers` | Partial | Merges connected VMs and routes configured URLs using stable port mappings. |
| `subscribeAuthAccess` | Unsupported | Refused. |
| `subscribeDeviceState` | Unsupported | Refused. |
| `subscribeHtmlPreviewTheme` | Unsupported | Refused. |
| `subscribeResourceTelemetry` | Unsupported | Refused. |
| `subscribeServerLifecycle` | Unsupported | Refused. |
| `subscribeTerminalMetadata` | Compatible | Combines terminal lists from awake VMs and updates them as VMs sleep and reconnect. |

### Projects and clones

| Method | Status | Notes |
| --- | --- | --- |
| `projects.listEntries` | Partial | Awake only. |
| `projects.listIgnoredFiles` | Partial | Awake only. |
| `projects.readFile` | Partial | Awake only. |
| `projects.searchContents` | Partial | Awake only. |
| `projects.searchEntries` | Partial | Asleep: searched in the file list the VM saved as it went to sleep, or in GitHub's tree for the branch, and the VM starts waking. Fails when neither is available. |
| `projects.writeFile` | Compatible | Wakes. |
| `projects.mutate` | Partial | Shared repository settings follow the primary VM. Removal reaches all owners. A managed checkout cannot change folders and a new project needs a routable location. |
| `projects.createFromThread` | Compatible | Wakes the thread's VM. |
| `projects.createNew` | Compatible | Creates the project on the same VM used for scratch threads. Wakes it if needed. |
| `projects.ensureScratch` | Compatible | Creates or finds the scratch project on the oldest configured VM, waking it if needed. |
| `projectClone.start` | Partial | VM Bridge's own clone flow. `destinationPath`, `subdirectory` and `protocol` are not used; projects live at `/projects/<id>/<name>`. |
| `projectClone.retry` | Compatible | |
| `projectClone.cancel` | Partial | Stops pending placement and active setup before registration. Provider creation and submitted registrations can finish. Completed checkouts are kept. |

### Version control and review

| Method | Status | Notes |
| --- | --- | --- |
| `vcs.pull` | Compatible | Wakes. |
| `vcs.createRef` | Compatible | Wakes. |
| `vcs.switchRef` | Compatible | Wakes. |
| `vcs.createWorktree` | Compatible | Wakes. |
| `vcs.removeWorktree` | Compatible | Wakes. |
| `vcs.refreshBranch` | Compatible | Asleep: `null`. |
| `vcs.refreshStatus` | Partial | Asleep: the same stand-in as `subscribeVcsStatus`. |
| `vcs.listRefs` | Partial | Merges branches from every VM with the project. Asleep: branches come from the remote, so local-only branches are missing. |
| `vcs.init` | Compatible | Wakes the VM for the target path. |
| `worktreeSetup.cancel` | Compatible | Cancels a pending launch during placement, VM startup or file transfer. Shared wakes continue. After handoff the VM decides whether setup can still be cancelled. |
| `git.preparePullRequestThread` | Compatible | Wakes. |
| `git.runStackedAction` | Compatible | Wakes. |
| `git.resolvePullRequest` | Partial | Awake only. |
| `review.getDiffPreview` | Partial | A project with no awake checkout answers with no sources. |
| `review.getBranchCommits` | Partial | Awake only. |
| `review.getDiffFileContents` | Partial | Awake only. |

### Files and source control

| Method | Status | Notes |
| --- | --- | --- |
| `filesystem.browse` | Partial | `/` and `/projects` are listed by VM Bridge; inside a project only while its VM is awake. |
| `filesystem.getMetadata` | Partial | Paths on a sleeping VM come back `null`; at most 64 paths. |
| `sourceControl.lookupRepository` | Partial | GitHub is answered by VM Bridge; other providers are unroutable. |
| `sourceControl.publishRepository` | Compatible | Wakes the VM at `cwd`. |
| `sourceControl.appAccess` | Unsupported | GitHub always answers `signed-out`; other providers are unroutable. |
| `sourceControl.cloneRepository` | Unsupported | Unroutable: a destination under `/projects` matches no project. Clones go through `projectClone.start`. |
| `sourceControl.signInStart` | Unsupported | Unroutable. |
| `sourceControl.signInWait` | Unsupported | Unroutable. |
| `sourceControl.signInCancel` | Unsupported | Unroutable. |
| `sourceControl.star` | Unsupported | Unroutable. |
| `sourceControl.starred` | Unsupported | Unroutable. |

### Pull requests

| Method | Status | Notes |
| --- | --- | --- |
| `pullRequests.list` | Partial | Merged across awake VMs; projects on sleeping VMs are listed as errors. |
| `pullRequests.listStats` | Partial | Merges the results from awake owners. Skips sleeping VMs. |
| `pullRequests.filterOptions` | Partial | Merges and deduplicates options. Marks the result truncated when some projects cannot be read. |
| `pullRequests.invalidate` | Compatible | Clears the awake VMs' caches; a sleeping VM reads the host again when it wakes. |
| `pullRequests.subscribeRefreshes` | Compatible | Merged from every VM. |
| `pullRequests.subscribeLinkedThreadRefreshes` | Compatible | Merges signals from live VMs and changes to links in the saved thread list. |
| `pullRequests.detail` | Compatible | Wakes. |
| `pullRequests.activity` | Compatible | Wakes. |
| `pullRequests.checks` | Compatible | Wakes. |
| `pullRequests.reviewGuide` | Compatible | Wakes. |
| `pullRequests.changeBreakdown` | Compatible | Wakes. |
| `pullRequests.filesViewed` | Compatible | Wakes. |
| `pullRequests.threadComments` | Compatible | Wakes. |
| `pullRequests.diffFileContents` | Compatible | Wakes. |
| `pullRequests.summary` | Partial | Awake only. |
| `pullRequests.routing` | Partial | Awake only. |
| `pullRequests.stack` | Partial | Awake only. |
| `pullRequests.linkedThreads` | Partial | Uses live results for awake VMs and matches cached links by host, repository and number while asleep. Repository spelling can affect matches. |
| `pullRequests.preview` | Partial | Awake only. |
| `pullRequests.generateReviewGuide` | Compatible | Wakes the owning VM and keeps it awake until T3 replies. |
| `pullRequests.reviewerCandidates` | Partial | Awake only. |
| `pullRequests.labelCandidates` | Partial | Awake only. |
| `pullRequests.runAction` | Compatible | Wakes the owning VM and keeps it awake until T3 replies. |
| `pullRequests.update` | Compatible | Wakes the owning VM and keeps it awake until T3 replies. |
| `pullRequests.comment` | Compatible | Wakes the owning VM and keeps it awake until T3 replies. |
| `pullRequests.updateComment` | Compatible | Wakes the owning VM and keeps it awake until T3 replies. |
| `pullRequests.submitReview` | Compatible | Wakes the owning VM and keeps it awake until T3 replies. |
| `pullRequests.replyToThread` | Compatible | Wakes the owning VM and keeps it awake until T3 replies. |
| `pullRequests.setThreadResolution` | Compatible | Wakes the owning VM and keeps it awake until T3 replies. |
| `pullRequests.setReaction` | Compatible | Wakes the owning VM and keeps it awake until T3 replies. |
| `pullRequests.setFilesViewed` | Compatible | Wakes the owning VM and keeps it awake until T3 replies. |
| `pullRequests.requestReviewers` | Compatible | Wakes the owning VM and keeps it awake until T3 replies. |
| `pullRequests.setLabels` | Compatible | Wakes the owning VM and keeps it awake until T3 replies. |
| `pullRequests.reportState` | Partial | Broadcasts to awake VMs. Others read the host when they wake. |
| `pullRequests.routingIdentity` | Partial | Uses the first awake VM that answers for the host. Fails if none can answer. |

### Issues

| Method | Status | Notes |
| --- | --- | --- |
| `issues.list` | Partial | Merged from the awake primary VMs. Projects on sleeping VMs are listed as errors. |
| `issues.summaries` | Partial | Awake only. |
| `issues.detail` | Partial | Awake only, as T3 reads it for every linked issue its sidebar shows. A refresh someone asks for wakes. |
| `issues.comments` | Compatible | Wakes. |
| `issues.templates` | Compatible | Wakes. |
| `issues.candidates` | Partial | Awake only. |
| `issues.linkedThreads` | Compatible | Live results for awake VMs, and the links in the saved thread list for sleeping ones. |
| `issues.create` | Compatible | Wakes the owning VM and keeps it awake until T3 replies. |
| `issues.comment` | Compatible | Wakes the owning VM and keeps it awake until T3 replies. |
| `issues.update` | Compatible | Wakes the owning VM and keeps it awake until T3 replies. |
| `issues.setState` | Compatible | Wakes the owning VM and keeps it awake until T3 replies. |
| `issues.react` | Compatible | Wakes the owning VM and keeps it awake until T3 replies. |
| `issueTrackers.list` | Partial | Answers with none: trackers with their own sign-in, such as Linear, cannot be connected through VM Bridge. |

### Preview

| Method | Status | Notes |
| --- | --- | --- |
| `preview.list` | Compatible | Asleep: no tabs. |
| `preview.close` | Compatible | Asleep: no tabs to close. |
| `preview.open` | Partial | A discovered mapped port can open a new tab on another connected VM. Existing Chromium tabs cannot switch VMs. |
| `preview.resize` | Partial | Awake only. |
| `preview.adjust` | Partial | Awake only. |
| `preview.reportProfiles` | Partial | Combines client catalogs across multiple T3 connections when needed and restores the saved catalog after reconnect. |
| `preview.clearProfile` | Partial | Records clears before sending. Disconnected owners retry on reconnect. |
| `preview.reportStatus` | Partial | Forwards to the thread owner while awake. Otherwise acknowledges without forwarding. |
| `preview.stopLocalServer` | Compatible | Requires `terminal:operate`. Stops only the process matching both the mapped port and the reported PID on the owning VM. |

### Attachments, requests and schedules

| Method | Status | Notes |
| --- | --- | --- |
| `attachments.createUploadUrl` | Compatible | VM Bridge takes the upload and hands it to the VM with the message that sends it. |
| `attachments.delete` | Compatible | |
| `assets.createUrl` | Partial | Asleep: only uploads VM Bridge still holds, thread images it kept and project icons. |
| `assets.persistChatAttachments` | Compatible | Persists inline images on the owner or holds them under native IDs for up to 24 hours until a message assigns them to a VM. |
| `secrets.answerRequest` | Compatible | A sleeping VM's run has ended, so it answers `agent_stopped`, as T3 does. |
| `agentFeedback.answerRequest` | Compatible | Wakes. |
| `scheduledTasks.subscribe` | Compatible | Every VM's schedules, merged. |
| `scheduledTasks.upsert` | Compatible | Wakes. |
| `scheduledTasks.setEnabled` | Compatible | Wakes. |
| `scheduledTasks.delete` | Compatible | Wakes. |
| `scheduledTasks.runNow` | Compatible | Wakes. |
| `scheduledTasks.rotateWebhookToken` | Compatible | Wakes. |
| `scheduledTasks.listWebhookDeliveries` | Compatible | Wakes. Shows requests once they reached the VM. |
| `scheduledTasks.getWebhookDelivery` | Compatible | Wakes. |

### Terminals

| Method | Status | Notes |
| --- | --- | --- |
| `terminal.open` | Compatible | Wakes the owner. The original VM of a draft terminal survives a bridge restart. |
| `terminal.attach` | Compatible | First attach wakes the owner. A resumed stream waits for reconnection and uses its last output position. |
| `terminal.observe` | Compatible | Waits across disconnects. Ends on VM removal. |
| `terminal.write` | Partial | Requires a connection. Offline writes start a wake and fail immediately so keystrokes are never replayed. |
| `terminal.resize` | Partial | Connected viewers use separate T3 sessions so native sizing and terminal query ownership apply. |
| `terminal.clear` | Partial | Requires a connection. |
| `terminal.close` | Partial | Wakes the owner. Close-all includes draft terminals on other VMs, even after restart. |

### Workspaces

| Method | Status | Notes |
| --- | --- | --- |
| `threads.moveWorkspace` | Partial | Cross-VM moves need an idle parent, a writable private link and Git repositories with commits. Local and scratch repositories can use explicit destination projects when T3 permits. Plain folders cannot move. |
| `workspace.listFolders` | Partial | Reads folders and paths from the owning VM while connected. |
| `workspace.scanFolders` | Partial | Reads folders and paths from the owning VM while connected. |
| `workspace.taskFolder` | Partial | Reads folders and paths from the owning VM while connected. |
| `workspace.addTaskFolderRepository` | Compatible | Wakes the owner and translates workspace paths. |
| `workspace.layoutCommands` | Partial | Reads folders and paths from the owning VM while connected. |
| `workspace.approveLayoutCommands` | Compatible | Wakes the owner and translates workspace paths. |

### MCP apps and tools

| Method | Status | Notes |
| --- | --- | --- |
| `mcpApps.callTool` | Compatible | Uses the live agent session on the thread owner. Returns session-stopped when that VM is asleep. |
| `mcpApps.toolInfo` | Compatible | Uses the live agent session on the thread owner. Returns session-stopped when that VM is asleep. |
| `mcpApps.readResource` | Compatible | Uses the live agent session on the thread owner. Returns session-stopped when that VM is asleep. |
| `mcpApps.updateModelContext` | Compatible | Wakes the thread owner. The conversation must be on the same VM. |
| `tools.list` | Partial | Wakes the owner of the thread or project. Session-specific tools still require a live session. |
| `tools.agentMcpServers` | Partial | Combines live and cached discovery. Sleeping results require a prior report in this bridge process. |
| `mcpGateway.servers` | Partial | Includes saved server configurations while asleep. Duplicate names are qualified by VM. Runtime status can be stale. |
| `mcpGateway.serverIcons` | Partial | Uses live icons or the last cached icon for a sleeping owner. |
| `mcpGateway.signIn.start` | Partial | Wakes the owner of the selected server. Ambiguous unqualified names are refused. |
| `mcpGateway.signIn.complete` | Partial | Requires the original device and VM connection. Restart sign-in after a reconnect. |
| `mcpGateway.signOut` | Partial | Wakes the selected owner. Removal from a project uses that project’s owner. |
| `provider.mcpSignIn.start` | Partial | Uses the thread owner and requires provider thread context. |
| `provider.mcpSignIn.complete` | Partial | Only the initiating device and original connection can complete the sign-in. |

### Linked environments

| Method | Status | Notes |
| --- | --- | --- |
| `peerLinks.list` | Partial | Lists reachable, expired and unreachable links reported by connected source VMs. |
| `peerLinks.names` | Partial | Includes the last names saved from sleeping sources. Duplicate environment IDs appear once. |
| `peerLinks.link` | Partial | Direct links use the home VM. Private links require a manager and a working SSH or T3 tunnel. |
| `peerLinks.unlink` | Partial | Revokes only the selected source link. Duplicate destinations have separate management IDs. |
| `peerLinks.answerRequest` | Partial | Uses the requesting thread’s VM. A manager can approve, reuse or decline. Private links require a working SSH or T3 tunnel. |
| `peerLinks.subscribeThread` | Partial | Streams from the selected source, preferring a connected source for a native thread URL. Interrupts reach that source. |
| `peerLinks.threadHistoryPage` | Partial | Uses the link’s source, even when a local thread ID matches. |
| `peerLinks.threadItem` | Partial | Uses the selected source. A native thread URL prefers a connected source. |
| `peerLinks.pairClient` | Partial | A trusted device can request native pairing. A private tunnel address is local to the source VM. |
| `peerLinks.pairLink` | Partial | Native access and pairing rules apply. The new source must be able to reach the target. |
| `threadHandoff.options` | Partial | Wakes the source and translates managed project choices. Requires native peer support. |
| `threadHandoff.start` | Partial | Signed Git bundles up to 50 MiB work on direct and private routes. Managed handoffs can recover lost replies by checking the recorded import and destination worktree. |
| `threadHandoff.cancel` | Partial | Forwards the handoff ID to the owner. T3 decides whether import can still be cancelled. |
| `threadHandoff.adopt` | Partial | Routes adoption to the thread owner when its linked environment policy permits it. |

### Refused

The gateway refuses the methods below, including device management and workflow automation.

| Method | Status | Notes |
| --- | --- | --- |
| `agentSessions.scan` | Unsupported | Refused. |
| `agentSessions.import` | Unsupported | Refused. |
| `cloud.getRelayClientStatus` | Unsupported | Refused. |
| `cloud.installRelayClient` | Unsupported | Refused. |
| `device.configure` | Unsupported | Refused. |
| `device.list` | Unsupported | Refused. |
| `device.testHost` | Unsupported | Refused. |
| `device.easAccount` | Unsupported | Refused. |
| `device.simlockIdentity` | Unsupported | Refused. |
| `device.open` | Unsupported | Refused. |
| `device.close` | Unsupported | Refused. |
| `device.shutdown` | Unsupported | Refused. |
| `device.detail` | Unsupported | Refused. |
| `device.action` | Unsupported | Refused. |
| `guestShare.create` | Unsupported | Refused. |
| `issueTrackers.connect` | Unsupported | Refused. |
| `issueTrackers.bindProject` | Unsupported | Refused. |
| `provider.consumeResetCredit` | Unsupported | Refused. |
| `provider.auth.start` | Unsupported | Refused. |
| `provider.auth.complete` | Unsupported | Refused. |
| `provider.auth.respond` | Unsupported | Refused. |
| `provider.auth.cancel` | Unsupported | Refused. |
| `provider.auth.removeMethod` | Unsupported | Refused. |
| `provider.auth.logout` | Unsupported | Refused. |
| `provider.auth.subscribe` | Unsupported | Refused. |
| `provider.chatgpt.reconnect-profile` | Unsupported | Refused. |
| `provider.chatgpt.import-profile` | Unsupported | Refused. |
| `provider.chatgpt.handoff.subscribe` | Unsupported | Refused. |
| `provider.install.start` | Unsupported | Refused. |
| `provider.install.cancel` | Unsupported | Refused. |
| `provider.install.subscribe` | Unsupported | Refused. |
| `provider.install.remove` | Unsupported | Refused. |
| `provider.uploadFeedback` | Unsupported | Refused. |
| `shell.openInEditor` | Unsupported | Refused. |
| `workflows.subscribe` | Unsupported | Refused. |
| `workflows.counts` | Unsupported | Refused. |
| `workflows.get` | Unsupported | Refused. |
| `workflows.about` | Unsupported | Refused. |
| `workflows.answer` | Unsupported | Refused. |
| `workflows.resume` | Unsupported | Refused. |
| `workflows.cancel` | Unsupported | Refused. |
| `workflows.getDefinition` | Unsupported | Refused. |
| `workflows.saveDefinition` | Unsupported | Refused. |
| `workflows.deleteDefinition` | Unsupported | Refused. |

## HTTP and media routes

Unrecognized routes handled by the T3 gateway return 404 (`unsupported_bridge_route`), or 401 without a token. Other paths may be handled by the dashboard.

### Served

| Route | Status | Notes |
| --- | --- | --- |
| `GET /.well-known/t3/environment` | Compatible | VM Bridge's own descriptor. |
| `GET /api/auth/session` | Compatible | |
| `POST /oauth/token` | Partial | Exchanges a pairing token for a bearer token. The nightly also accepts [renewal with a DPoP proof](https://github.com/pingdotgg/t3code/blob/5637ac704f4a/packages/contracts/src/auth.ts#L231-L249). VM Bridge does not advertise or accept that request. |
| `POST /api/auth/websocket-ticket` | Compatible | |
| `POST /api/auth/websocket-ticket/:use` | Compatible | `rpc` and `media`, the uses T3 defines. |
| `GET /ws` | Compatible | Orchestration protocol 2, with a ticket, as on T3. |
| `GET /api/orchestration/shell` | Compatible | The merged shell. |
| `GET /api/orchestration/threads/:threadId` | Compatible | The saved copy while the VM sleeps. |
| `GET /api/orchestration/threads/:threadId/transcript` | Compatible | The saved copy while the VM sleeps. |
| `GET /api/orchestration/threads/:threadId/bounded` | Compatible | The saved copy while the VM sleeps. |
| `GET /api/orchestration/threads/:threadId/history` | Compatible | The saved copy while the VM sleeps. |
| `GET /api/projects` | Compatible | The merged project list. |
| `POST /api/projects/mutate` | Partial | Uses the same routing and folder restrictions as projects.mutate. |
| `POST /api/pull-requests/diff` | Compatible | Wakes. |
| `POST /api/attachments/upload/*` | Compatible | VM Bridge holds the upload until a message sends it to a VM. |
| `GET /api/assets/*` | Partial | A link to a sleeping VM's file answers 404, except uploads VM Bridge holds, thread images it kept and project icons. |
| `GET /api/preview-stream/*` | Partial | Only a tab's stream (`/api/preview-stream/ws`) is relayed, to the VM that owns the tab's thread. |
| `GET /api/preview/tunnel` | Partial | Requires `terminal:operate` and a media ticket. Routes only to ports currently reported by connected VMs. An unreachable listed service can produce 503. |
| `POST /api/auth/pairing-token` | Partial | Managers can approve compatible connected and known sleeping VMs. Credentials for sleepers are issued on first use. |
| `POST /api/auth/pairing-links/revoke` | Partial | Revokes bridge peer grants immediately. Remote cleanup requires a reachable owner. |
| `POST /oauth/mcp/register` | Partial | T3 peer client registration only. |
| `POST /oauth/mcp/decision` | Partial | Peer pairing codes only. Checks the approved access level and PKCE challenge. |
| `POST /oauth/mcp/token` | Partial | Exchanges a peer authorization code with PKCE and stores separate encrypted grants per VM. |
| `POST /oauth/mcp/revoke` | Partial | Revokes the peer bearer and closes its streams. |
| `* /mcp` | Partial | Peer POST requests for linked T3 sessions. General MCP clients are outside this endpoint’s scope. |
| `* /mcp/up/*` | Partial | Requires a connected session owner. Providers that reserve Authorization need a verified private tunnel. |
| `GET /api/links/thread/stream` | Partial | Requires an active grant covering the thread owner. |
| `GET /api/links/thread/history` | Partial | Requires an active grant covering the thread owner. |
| `GET /api/links/thread/item` | Partial | Requires an active grant covering the thread owner. |
| `POST /api/preview-stream/upload` | Partial | Forwards to the current picker on the connected owner and rejects stale pickers. |

### Not served

Devices pair with VM Bridge from its own Settings, so T3's pairing and session routes have no counterpart.

| Route | Status | Notes |
| --- | --- | --- |
| `POST /api/auth/browser-session` | Unsupported | |
| `POST /api/auth/clients/revoke` | Unsupported | |
| `POST /api/auth/clients/revoke-others` | Unsupported | |
| `POST /api/auth/connect-devices/approve` | Unsupported | |
| `POST /api/auth/connect-devices/revoke` | Unsupported | |
| `GET /.well-known/oauth-protected-resource` | Unsupported | MCP sign-in. |
| `GET /.well-known/oauth-protected-resource/mcp` | Unsupported | MCP sign-in. |
| `GET /.well-known/oauth-authorization-server` | Unsupported | MCP sign-in. |
| `GET /oauth/mcp/authorize` | Unsupported | MCP sign-in. |
| `POST /oauth/mcp/approval` | Unsupported | MCP sign-in. |
| `GET /api/voice/synthesis/:provider/models` | Unsupported | Voice. |
| `POST /api/voice/synthesis/:provider/stream` | Unsupported | Voice. |
| `POST /api/voice/synthesis/timings` | Unsupported | Voice. |
| `POST /api/voice/synthesis/math` | Unsupported | Voice. |
| `POST /api/voice/synthesis/local/prepare` | Unsupported | Voice. |
| `POST /api/voice/synthesis/local/models/download` | Unsupported | Voice. |
| `POST /api/voice/synthesis/local/models/cancel` | Unsupported | Voice. |
| `POST /api/voice/synthesis/local/models/link` | Unsupported | Voice. |
| `POST /api/voice/synthesis/local/models/remove` | Unsupported | Voice. |
| `GET /api/voice/synthesis/audio` | Unsupported | Voice. |
| `GET /api/voice/cloud/keys` | Unsupported | Voice. |
| `POST /api/voice/cloud/:provider/key` | Unsupported | Voice. |
| `POST /api/voice/cloud/:provider/transcribe` | Unsupported | Voice. |
| `POST /api/voice/cloud/openrouter/sign-in` | Unsupported | Voice. |
| `POST /api/voice/cloud/openrouter/sign-in/code` | Unsupported | Voice. |
| `POST /api/voice/cloud/openrouter/sign-in/status` | Unsupported | Voice. |
| `GET /api/voice/cloud/openrouter/callback` | Unsupported | Voice. |
| `GET /api/voice/cloud/openrouter/models` | Unsupported | Voice. |
| `GET /api/voice/status` | Unsupported | Voice. |
| `GET /api/voice/models` | Unsupported | Voice. |
| `POST /api/voice/models/prepare` | Unsupported | Voice. |
| `POST /api/voice/models/unload` | Unsupported | Voice. |
| `POST /api/voice/models/download` | Unsupported | Voice. |
| `POST /api/voice/models/select` | Unsupported | Voice. |
| `POST /api/voice/models/cancel` | Unsupported | Voice. |
| `POST /api/voice/models/remove` | Unsupported | Voice. |
| `POST /api/voice/models/link` | Unsupported | Voice. |
| `POST /api/voice/acceleration` | Unsupported | Voice. |
| `POST /api/voice/model-unload-timeout` | Unsupported | Voice. |
| `POST /api/voice/transcribe` | Unsupported | Voice. |
| `POST /api/voice/post-process` | Unsupported | Voice. |
| `GET /ws/voice` | Unsupported | Voice. |
| `POST /api/connect/link-proof` | Unsupported | T3 Connect. |
| `POST /api/connect/relay-config` | Unsupported | T3 Connect. |
| `GET /api/connect/link-state` | Unsupported | T3 Connect. |
| `POST /api/connect/reachability` | Unsupported | T3 Connect. |
| `POST /api/connect/unlink` | Unsupported | T3 Connect. |
| `POST /api/connect/preferences` | Unsupported | T3 Connect. |
| `POST /api/connect/live-activity-preference` | Unsupported | T3 Connect. |
| `POST /api/t3-connect/health` | Unsupported | T3 Connect. |
| `POST /api/t3-connect/mint-credential` | Unsupported | T3 Connect. |
| `POST /api/peer-link/client-pairing` | Unsupported | Peer links. |
| `GET /api/hooks/:hookId/:token` | Partial | Kept, answered with 202, then passed to the VM, which wakes. Workflow hooks are not served. |
| `POST /api/hooks/:hookId/:token` | Partial | Kept, answered with 202, then passed to the VM, which wakes. Workflow hooks are not served. |
| `PUT /api/hooks/:hookId/:token` | Partial | Kept, answered with 202, then passed to the VM, which wakes. Workflow hooks are not served. |
| `PATCH /api/hooks/:hookId/:token` | Partial | Kept, answered with 202, then passed to the VM, which wakes. Workflow hooks are not served. |
| `POST /api/guest/redeem` | Unsupported | Guest shares. |
| `POST /api/guest/messages` | Unsupported | Guest shares. |
| `GET /api/guest/stream` | Unsupported | Guest shares. |
| `GET /api/guest/session` | Unsupported | Guest shares. |
| `GET /api/guest/render` | Unsupported | Guest shares. |
| `GET /api/guest/item` | Unsupported | Guest shares. |
| `GET /api/guest/history` | Unsupported | Guest shares. |
| `GET /api/guest/command-output` | Unsupported | Guest shares. |
| `GET /api/guest/attachment` | Unsupported | Guest shares. |
| `GET /api/guest/media` | Unsupported | Guest shares. |
| `* /api/device-hub/*` | Unsupported | Devices. |
| `GET /.well-known/t3/desktop-readiness` | Unsupported | |
| `POST /api/observability/v1/traces` | Unsupported | |
| `GET *` | Unsupported | T3's bundled web app. |
