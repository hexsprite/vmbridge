import type { ProviderId, VmSize } from "@vmbridge/contracts";
import type { Sql } from "./sql.ts";

export type LegacySize = "small" | "medium" | "large";

/**
 * What each size was on each provider when sizes were small, medium and large everywhere, before each provider listed
 * its own. The migration below and the settings (see settings.ts) move to these. Never change it.
 */
export const legacySizes: Readonly<Partial<Record<ProviderId | "kubi", Record<LegacySize, VmSize>>>> = {
  agent37: { small: "2x4", medium: "4x8", large: "4x16" },
  aws: { small: "instance", medium: "instance", large: "instance" },
  boat: { small: "2x4", medium: "4x8", large: "8x16" },
  boxd: { small: "1x4", medium: "2x8", large: "4x16" },
  daytona: { small: "1x1", medium: "2x4", large: "4x8" },
  e2b: { small: "2x2", medium: "4x4", large: "8x8" },
  freestyle: { small: "4x8", medium: "4x8", large: "4x8" },
  instabox: { small: "2x4", medium: "4x8", large: "8x16" },
  kubi: { small: "4x8", medium: "4x8", large: "4x8" },
  railway: { small: "1x2", medium: "2x4", large: "4x8" },
  superserve: { small: "2x4", medium: "2x4", large: "2x4" },
  vast: { small: "4x8", medium: "8x16", large: "16x32" },
};

/**
 * Moves every stored size to `legacySizes`. Where several became one, as all of Freestyle's were the same machine, the
 * newest base snapshot among them stays and the others are retired, so the provider deletes them.
 */
function moveLegacySizes() {
  const moves = Object.entries(legacySizes).flatMap(([provider, sizes]) =>
    Object.entries(sizes).map(([old, size]) => `('${provider}', '${old}', '${size}')`),
  );
  const move = (table: string) => `
  UPDATE ${table} SET size = (SELECT new FROM size_moves m WHERE m.provider = ${table}.provider AND m.old = ${table}.size)
    WHERE EXISTS (SELECT 1 FROM size_moves m WHERE m.provider = ${table}.provider AND m.old = ${table}.size);`;
  return `
  CREATE TABLE size_moves (provider TEXT NOT NULL, old TEXT NOT NULL, new TEXT NOT NULL, PRIMARY KEY (provider, old));
  INSERT INTO size_moves (provider, old, new) VALUES ${moves.join(", ")};
  ${["vms", "vm_usage", "snapshot_usage", "vm_events"].map(move).join("")}
  CREATE TABLE base_moves AS
    SELECT b.rowid AS id, b.provider, b.snapshot, b.builder, m.new,
      ROW_NUMBER() OVER (PARTITION BY b.provider, m.new ORDER BY b.snapshot IS NULL, b.created_at DESC) AS rank
    FROM base_snapshots b JOIN size_moves m ON m.provider = b.provider AND m.old = b.size;
  INSERT OR IGNORE INTO retired_snapshots (provider, snapshot)
    SELECT provider, snapshot FROM base_moves WHERE rank > 1 AND snapshot IS NOT NULL;
  -- A build VM a stop cut short stays on record on the row that stays, so \`reap\` deletes it.
  UPDATE base_snapshots SET builder = (
      SELECT o.builder FROM base_moves k JOIN base_moves o ON o.provider = k.provider AND o.new = k.new
      WHERE k.id = base_snapshots.rowid AND o.builder IS NOT NULL ORDER BY o.rank LIMIT 1)
    WHERE rowid IN (SELECT id FROM base_moves WHERE rank = 1);
  DELETE FROM base_snapshots WHERE rowid IN (SELECT id FROM base_moves WHERE rank > 1);
  UPDATE base_snapshots SET size = (SELECT new FROM base_moves WHERE id = base_snapshots.rowid)
    WHERE rowid IN (SELECT id FROM base_moves);
  DROP TABLE base_moves;
  DROP TABLE size_moves;
  `;
}

// Append only. Entry N (from 1) runs once and is then recorded in the migrations table.
export const migrations = [
  `
  CREATE TABLE settings (key TEXT PRIMARY KEY, value TEXT NOT NULL);
  CREATE TABLE secrets (name TEXT PRIMARY KEY, value TEXT NOT NULL);

  CREATE TABLE admin_sessions (
    token_hash TEXT PRIMARY KEY,
    created_at INTEGER NOT NULL,
    expires_at INTEGER NOT NULL
  );

  CREATE TABLE pairing_links (
    id TEXT PRIMARY KEY,
    name TEXT NOT NULL,
    token_hash TEXT NOT NULL UNIQUE,
    created_at INTEGER NOT NULL,
    expires_at INTEGER NOT NULL,
    redeemed_at INTEGER
  );

  CREATE TABLE clients (
    id TEXT PRIMARY KEY,
    name TEXT NOT NULL,
    token_hash TEXT NOT NULL UNIQUE,
    created_at INTEGER NOT NULL,
    expires_at INTEGER NOT NULL,
    last_seen_at INTEGER,
    revoked_at INTEGER
  );

  CREATE TABLE vms (
    id TEXT PRIMARY KEY,
    provider TEXT NOT NULL,
    sandbox_id TEXT,
    name TEXT NOT NULL,
    size TEXT NOT NULL,
    state TEXT NOT NULL,
    error TEXT,
    endpoint TEXT,
    t3_token TEXT,
    t3_version TEXT,
    checkpoint TEXT,
    created_at INTEGER NOT NULL,
    last_activity_at INTEGER,
    last_connected_at INTEGER,
    last_slept_at INTEGER
  );

  CREATE TABLE projects (
    id TEXT PRIMARY KEY,
    url TEXT NOT NULL,
    branch TEXT,
    title TEXT NOT NULL,
    vm_id TEXT REFERENCES vms(id) ON DELETE SET NULL,
    checkout_path TEXT,
    created_at INTEGER NOT NULL
  );

  CREATE TABLE threads (
    id TEXT PRIMARY KEY,
    vm_id TEXT NOT NULL REFERENCES vms(id) ON DELETE CASCADE
  );

  CREATE TABLE commands (
    id TEXT PRIMARY KEY,
    vm_id TEXT NOT NULL REFERENCES vms(id) ON DELETE CASCADE,
    fingerprint TEXT NOT NULL,
    thread_id TEXT
  );

  CREATE TABLE vm_snapshots (
    vm_id TEXT PRIMARY KEY REFERENCES vms(id) ON DELETE CASCADE,
    shell TEXT,
    config TEXT,
    scheduled_tasks TEXT
  );

  CREATE TABLE projections (
    thread_id TEXT PRIMARY KEY,
    vm_id TEXT NOT NULL REFERENCES vms(id) ON DELETE CASCADE,
    updated_at TEXT,
    data TEXT NOT NULL
  );

  CREATE TABLE clones (
    project_id TEXT PRIMARY KEY REFERENCES projects(id) ON DELETE CASCADE,
    snapshot TEXT NOT NULL
  );
  `,
  `
  CREATE TABLE held_commands (
    id TEXT PRIMARY KEY,
    vm_id TEXT NOT NULL REFERENCES vms(id) ON DELETE CASCADE,
    payload TEXT NOT NULL,
    created_at INTEGER NOT NULL
  );
  `,
  // One active provider became a list of added providers with a default.
  `
  INSERT INTO settings (key, value) SELECT 'providers', json_array(json(value)) FROM settings WHERE key = 'activeProvider' AND value != 'null';
  INSERT INTO settings (key, value) SELECT 'defaultProvider', value FROM settings WHERE key = 'activeProvider';
  DELETE FROM settings WHERE key = 'activeProvider';
  `,
  `ALTER TABLE vms ADD COLUMN t3_credentials TEXT;`,
  `
  CREATE TABLE skills (
    name TEXT PRIMARY KEY,
    source TEXT NOT NULL,
    ref TEXT NOT NULL,
    description TEXT,
    hash TEXT NOT NULL,
    files TEXT NOT NULL,
    installed_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL
  );
  ALTER TABLE vms ADD COLUMN skills TEXT;
  `,
  // A project can live on several VMs. The first one added is its primary. The old projects.vm_id and
  // projects.checkout_path columns stay behind unused: SQLite cannot drop a column a foreign key uses.
  `
  CREATE TABLE project_vms (
    project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
    vm_id TEXT NOT NULL REFERENCES vms(id) ON DELETE CASCADE,
    checkout_path TEXT,
    added_at INTEGER NOT NULL,
    PRIMARY KEY (project_id, vm_id)
  );
  INSERT INTO project_vms (project_id, vm_id, checkout_path, added_at)
    SELECT id, vm_id, checkout_path, created_at FROM projects WHERE vm_id IS NOT NULL;
  UPDATE projects SET vm_id = NULL, checkout_path = NULL;
  `,
  // The local branches each of a project's VMs had when last read, for while it sleeps.
  `ALTER TABLE project_vms ADD COLUMN branches TEXT;`,
  // The snapshot new VMs of each provider and size start from (see vm/bases.ts), the VM building the next one, and
  // replaced snapshots still to delete.
  `
  CREATE TABLE base_snapshots (
    provider TEXT NOT NULL,
    size TEXT NOT NULL,
    snapshot TEXT,
    stamp TEXT,
    created_at INTEGER,
    builder TEXT,
    PRIMARY KEY (provider, size)
  );
  CREATE TABLE retired_snapshots (
    provider TEXT NOT NULL,
    snapshot TEXT NOT NULL,
    PRIMARY KEY (provider, snapshot)
  );
  `,
  // The latest background failures (see traffic.ts), kept across restarts. `resolved` is set once the same operation
  // works again for the same VM or provider.
  `
  CREATE TABLE errors (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    at INTEGER NOT NULL,
    kind TEXT NOT NULL,
    operation TEXT NOT NULL,
    reason TEXT,
    vm_id TEXT,
    provider TEXT,
    resolved INTEGER NOT NULL DEFAULT 0
  );
  `,
  // Usage for cost estimates (see usage.ts). No foreign keys: the history outlives the VMs and snapshots.
  `
  CREATE TABLE vm_usage (
    id INTEGER PRIMARY KEY,
    vm_id TEXT NOT NULL,
    name TEXT NOT NULL,
    provider TEXT NOT NULL,
    size TEXT NOT NULL,
    state TEXT NOT NULL,
    repos TEXT NOT NULL,
    started_at INTEGER NOT NULL,
    ended_at INTEGER NOT NULL,
    open INTEGER NOT NULL
  );
  CREATE INDEX vm_usage_time ON vm_usage (ended_at, started_at);
  CREATE TABLE snapshot_usage (
    id INTEGER PRIMARY KEY,
    provider TEXT NOT NULL,
    kind TEXT NOT NULL,
    snapshot TEXT NOT NULL,
    size TEXT,
    vm_id TEXT,
    started_at INTEGER NOT NULL,
    ended_at INTEGER NOT NULL,
    open INTEGER NOT NULL
  );
  CREATE INDEX snapshot_usage_time ON snapshot_usage (ended_at, started_at);
  `,
  // VM lifecycle and agent turns for analytics (see analytics.ts). No foreign keys, like usage. Turns hold no
  // message content: only which thread, run, repository, agent and model.
  `
  CREATE TABLE vm_events (
    id INTEGER PRIMARY KEY,
    at INTEGER NOT NULL,
    vm_id TEXT NOT NULL,
    provider TEXT NOT NULL,
    size TEXT NOT NULL,
    kind TEXT NOT NULL,
    duration_ms INTEGER
  );
  CREATE INDEX vm_events_at ON vm_events (at);
  CREATE TABLE turns (
    thread_id TEXT NOT NULL,
    run_id TEXT NOT NULL,
    at INTEGER NOT NULL,
    vm_id TEXT NOT NULL,
    provider TEXT NOT NULL,
    repo TEXT,
    agent TEXT,
    model TEXT,
    PRIMARY KEY (thread_id, run_id)
  );
  CREATE INDEX turns_at ON turns (at);
  `,
  // Agent sign-ins, which used to be files under `<data dir>/auths` (see bun/auth-files.ts). Both values are sealed
  // with the contexts the files used, `auths/<id>/profile.json` and `auths/<id>/auth.json`, so they move unchanged.
  `
  CREATE TABLE agent_profiles (
    id TEXT PRIMARY KEY,
    profile TEXT NOT NULL,
    codex_auth TEXT
  );
  `,
  // Sign-in fingerprints were plain SHA-256 hashes, which a copy of the database could check guessed secrets
  // against. Now they are keyed (see `credentialsFingerprint`): a VM with an old one counts as behind on sign-ins, so
  // it restarts T3 with the current ones, as after any sign-in change.
  `UPDATE vms SET t3_credentials = 'unkeyed' WHERE t3_credentials IS NOT NULL;`,
  // AGENTS.md and CLAUDE.md pasted in the dashboard, sealed with the context `instructions:<name>`.
  `
  CREATE TABLE instructions (
    name TEXT PRIMARY KEY,
    text TEXT NOT NULL,
    updated_at INTEGER NOT NULL
  );
  `,
  // A link to watch a VM's screen live (see watch/links.ts), one per VM. The token is sealed with the context
  // `watch:<vmId>`, so VM Bridge can give it to the VM again, and looked up by its hash. A row without a token is a
  // link the user turned off, which VM Bridge then does not make again.
  `
  CREATE TABLE watch_links (
    vm_id TEXT PRIMARY KEY REFERENCES vms(id) ON DELETE CASCADE,
    token_hash TEXT UNIQUE,
    token TEXT,
    created_at INTEGER NOT NULL
  );
  `,
  // Files a T3 client uploaded for a message not sent yet (see gateway/attachments.ts). The bytes are in 1 MB chunks,
  // under Durable Object SQL's 2 MB limit, and are dropped once the thread's VM has them. No foreign key to vms: a
  // row outlives a deleted VM only until it expires.
  `
  CREATE TABLE attachment_uploads (
    id TEXT PRIMARY KEY,
    token_hash TEXT NOT NULL UNIQUE,
    client_id TEXT,
    type TEXT NOT NULL,
    name TEXT NOT NULL,
    mime_type TEXT NOT NULL,
    size_bytes INTEGER NOT NULL,
    state TEXT NOT NULL,
    vm_id TEXT,
    vm_attachment_id TEXT,
    expires_at INTEGER NOT NULL
  );
  CREATE TABLE attachment_chunks (
    upload_id TEXT NOT NULL REFERENCES attachment_uploads(id) ON DELETE CASCADE,
    seq INTEGER NOT NULL,
    data BLOB NOT NULL,
    PRIMARY KEY (upload_id, seq)
  );
  `,
  // Each project's files on GitHub at the refs searched while its VM slept (see gateway/files.ts), one path per line,
  // split over rows to stay under Durable Object SQL's 2 MB value limit.
  `
  CREATE TABLE file_trees (
    project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
    ref TEXT NOT NULL,
    seq INTEGER NOT NULL,
    paths TEXT NOT NULL,
    truncated INTEGER NOT NULL,
    fetched_at INTEGER NOT NULL,
    PRIMARY KEY (project_id, ref, seq)
  );
  `,
  // When each device's RPC WebSocket was last open, so the dashboard can say how long one has been away.
  `ALTER TABLE clients ADD COLUMN last_connected_at INTEGER;`,
  // A saved thread is now its whole history, which can pass Durable Object SQL's 2 MB value limit: `projections.data`
  // holds its first part and `projection_parts` the rest, in order. `stamp` is the thread's shell row as it was when
  // the copy was taken (see `threadStamp`), so a sleeping VM's changed threads can be told from unchanged ones.
  `
  ALTER TABLE projections ADD COLUMN stamp TEXT;
  CREATE TABLE projection_parts (
    thread_id TEXT NOT NULL REFERENCES projections(thread_id) ON DELETE CASCADE,
    seq INTEGER NOT NULL,
    data TEXT NOT NULL,
    PRIMARY KEY (thread_id, seq)
  );
  `,
  // The files each checkout and worktree on a VM had as it went to sleep, untracked and unpushed ones too (see
  // gateway/files.ts), keyed by the path on the VM and split over rows like file_trees.
  `
  CREATE TABLE vm_file_lists (
    project_id TEXT NOT NULL,
    vm_id TEXT NOT NULL,
    path TEXT NOT NULL,
    seq INTEGER NOT NULL,
    paths TEXT NOT NULL,
    captured_at INTEGER NOT NULL,
    PRIMARY KEY (vm_id, path, seq),
    FOREIGN KEY (project_id, vm_id) REFERENCES project_vms(project_id, vm_id) ON DELETE CASCADE
  );
  `,
  // The logo T3 finds in each project's repository, kept from when a VM holding it was last awake (see gateway/icons.ts).
  `
  CREATE TABLE project_icons (
    project_id TEXT PRIMARY KEY REFERENCES projects(id) ON DELETE CASCADE,
    content_type TEXT NOT NULL,
    data BLOB NOT NULL,
    revision TEXT NOT NULL,
    name TEXT NOT NULL,
    fetched_at INTEGER NOT NULL
  );
  CREATE INDEX project_icons_revision ON project_icons (revision);
  `,
  // Passwords, both encrypted, for OpenCode (see gateway/opencode.ts): the one each VM's own server takes, and the one a
  // project's OpenCode clients give VM Bridge.
  `
  ALTER TABLE vms ADD COLUMN opencode_password TEXT;
  ALTER TABLE projects ADD COLUMN opencode_password TEXT;
  `,
  // The worktrees `vmbridge opencode` made and has not removed, so `vmbridge opencode resume` can list them without
  // waking a VM (see gateway/opencode-launch.ts). The gateway notes each one's last use and OpenCode session.
  `
  CREATE TABLE opencode_worktrees (
    project_id TEXT NOT NULL,
    vm_id TEXT NOT NULL,
    name TEXT NOT NULL,
    branch TEXT NOT NULL,
    base TEXT,
    session_id TEXT,
    last_prompt TEXT,
    created_at INTEGER NOT NULL,
    last_used_at INTEGER NOT NULL,
    PRIMARY KEY (project_id, name),
    FOREIGN KEY (project_id, vm_id) REFERENCES project_vms(project_id, vm_id) ON DELETE CASCADE
  );
  `,
  // Prices of each VM's own machine, for providers that have no price per size (AWS, see Driver.machine), and the rate
  // each usage interval was billed at, so a later price change leaves past costs as they were.
  `
  ALTER TABLE vms ADD COLUMN machine TEXT;
  ALTER TABLE vms ADD COLUMN running_hourly REAL;
  ALTER TABLE vms ADD COLUMN asleep_hourly REAL;
  ALTER TABLE vm_usage ADD COLUMN machine TEXT;
  ALTER TABLE vm_usage ADD COLUMN hourly REAL;
  `,
  // How AWS rates its spot capacity for each spot VM's instance, for the chance it takes the VM back (see spot-risk.ts).
  `
  ALTER TABLE vms ADD COLUMN spot_capacity TEXT;
  `,
  // Images threads show, kept for while their VMs sleep (see gateway/kept-images.ts). `key` is the resource as clients
  // name it, `id` names the copy in its URL, and `answer` is the rest of what T3 said about it. The bytes are in 1 MB
  // chunks, under Durable Object SQL's 2 MB limit. A copy unused for a day is deleted.
  `
  CREATE TABLE kept_images (
    key TEXT PRIMARY KEY,
    id TEXT NOT NULL UNIQUE,
    name TEXT NOT NULL,
    content_type TEXT NOT NULL,
    disposition TEXT,
    revision TEXT,
    answer TEXT NOT NULL,
    used_at INTEGER NOT NULL
  );
  CREATE INDEX kept_images_used_at ON kept_images (used_at);
  CREATE TABLE kept_image_chunks (
    image_id TEXT NOT NULL REFERENCES kept_images(id) ON DELETE CASCADE,
    seq INTEGER NOT NULL,
    data BLOB NOT NULL,
    PRIMARY KEY (image_id, seq)
  );
  `,
  // Images a client sent inline for a thread whose VM was not connected (see gateway/chat-attachments.ts), under the
  // IDs T3 gives them. `batch_id` is the request that sent them and `position` each one's place in it. The bytes are in
  // 1 MB chunks and are dropped once the thread's VM has them (`vm_id`).
  `
  CREATE TABLE chat_attachments (
    id TEXT PRIMARY KEY,
    batch_id TEXT NOT NULL,
    position INTEGER NOT NULL,
    thread_id TEXT NOT NULL,
    message_id TEXT NOT NULL,
    name TEXT NOT NULL,
    mime_type TEXT NOT NULL,
    size_bytes INTEGER NOT NULL,
    vm_id TEXT,
    vm_attachment_id TEXT,
    expires_at INTEGER NOT NULL
  );
  CREATE INDEX chat_attachments_batch ON chat_attachments (batch_id, position);
  CREATE TABLE chat_attachment_chunks (
    attachment_id TEXT NOT NULL REFERENCES chat_attachments(id) ON DELETE CASCADE,
    seq INTEGER NOT NULL,
    data BLOB NOT NULL,
    PRIMARY KEY (attachment_id, seq)
  );
  `,
  // All existing devices and unused links start enabled. Only an explicit opt-out changes a pairing.
  `
  ALTER TABLE pairing_links ADD COLUMN manage_links INTEGER NOT NULL DEFAULT 1;
  ALTER TABLE clients ADD COLUMN manage_links INTEGER NOT NULL DEFAULT 1;
  DELETE FROM settings WHERE key = 'linkManagers';
  `,
  `ALTER TABLE vm_snapshots ADD COLUMN opencode_due TEXT;`,
  moveLegacySizes(),
  // Kubi closed and is no longer supported. Its VMs go as if deleted in the dashboard: their projects stay and get a VM
  // elsewhere when next used. Usage history stays, at Kubi's price ($20 a month, awake or asleep), now that no list has it.
  // T3's config is kept when only Kubi VMs had one (see `Hub.forget`), or opening T3 would create a VM just to read it.
  // Watch links and `workerOrigin` served only the live view of a Kubi VM's screen.
  `
  UPDATE vm_usage SET open = 0, hourly = COALESCE(hourly, 20.0 / 730) WHERE provider = 'kubi';
  UPDATE snapshot_usage SET open = 0 WHERE provider = 'kubi';
  INSERT INTO settings (key, value)
    SELECT 'fallbackConfig', json_object('vmId', s.vm_id, 'config', json(s.config))
      FROM vm_snapshots s JOIN vms v ON v.id = s.vm_id
      WHERE v.provider = 'kubi' AND s.config IS NOT NULL
        AND NOT EXISTS (SELECT 1 FROM vm_snapshots o JOIN vms w ON w.id = o.vm_id WHERE w.provider != 'kubi' AND o.config IS NOT NULL)
      ORDER BY v.last_connected_at DESC LIMIT 1
    ON CONFLICT (key) DO UPDATE SET value = excluded.value;
  DELETE FROM vms WHERE provider = 'kubi';
  DELETE FROM base_snapshots WHERE provider = 'kubi';
  DELETE FROM retired_snapshots WHERE provider = 'kubi';
  DELETE FROM secrets WHERE name LIKE 'provider.kubi.%';
  UPDATE settings SET value = (SELECT json_group_array(p.value) FROM json_each(settings.value) p WHERE p.value != 'kubi') WHERE key = 'providers';
  UPDATE settings SET value = COALESCE((SELECT json_quote(json_extract(p.value, '$[0]')) FROM settings p WHERE p.key = 'providers'), 'null')
    WHERE key = 'defaultProvider' AND value = '"kubi"';
  UPDATE settings SET value = json_remove(value, '$.kubi') WHERE key IN ('providerOptions', 'vmSizes');
  UPDATE settings SET value = (
      SELECT json_group_array(json(CASE WHEN json_extract(r.value, '$.provider') = 'kubi' THEN json_set(r.value, '$.provider', NULL, '$.size', NULL) ELSE r.value END))
      FROM json_each(settings.value) r)
    WHERE key = 'repoRules';
  DROP TABLE IF EXISTS watch_links;
  DELETE FROM settings WHERE key = 'workerOrigin';
  `,
  // How long each step of a create, first start or wake took, as JSON (see `StartStep`), and why a failed one failed.
  `
  ALTER TABLE vm_events ADD COLUMN steps TEXT;
  ALTER TABLE vm_events ADD COLUMN error TEXT;
  `,
  // The name of each failure's VM, for once the VM is deleted. Usage history has the names of those deleted already.
  `
  ALTER TABLE errors ADD COLUMN vm_name TEXT;
  UPDATE errors SET vm_name = COALESCE(
    (SELECT vms.name FROM vms WHERE vms.id = errors.vm_id),
    (SELECT vm_usage.name FROM vm_usage WHERE vm_usage.vm_id = errors.vm_id ORDER BY vm_usage.ended_at DESC LIMIT 1));
  `,
  // Requests to webhook automations that wait for their VM (see gateway/webhooks.ts). `request` is the method, query and
  // headers, sealed with the context `webhook:<vm_id>:<task_id>`. `sent_at` is set just before one goes to the VM.
  `
  CREATE TABLE webhook_requests (
    seq INTEGER PRIMARY KEY AUTOINCREMENT,
    vm_id TEXT NOT NULL REFERENCES vms(id) ON DELETE CASCADE,
    task_id TEXT NOT NULL,
    request TEXT NOT NULL,
    body BLOB NOT NULL,
    received_at INTEGER NOT NULL,
    sent_at INTEGER
  );
  `,
  // Each VM's highest memory and CPU reading of each day, for its highest over the last week (see vm/stats.ts). `day`
  // counts days since the epoch.
  `
  CREATE TABLE IF NOT EXISTS vm_peaks (
    vm_id TEXT NOT NULL REFERENCES vms(id) ON DELETE CASCADE,
    day INTEGER NOT NULL,
    memory_used INTEGER,
    memory_total INTEGER,
    cpu REAL,
    PRIMARY KEY (vm_id, day)
  );
  `,
  // Saved threads are encrypted now. These still have their old text, until `Store.sealProjections` gets to them.
  `
  CREATE TABLE IF NOT EXISTS unsealed_projections (thread_id TEXT PRIMARY KEY);
  INSERT OR IGNORE INTO unsealed_projections (thread_id) SELECT thread_id FROM projections;
  `,
  // VMs asked to sleep once their work is done (see gateway/sleep.ts).
  `ALTER TABLE vms ADD COLUMN sleep_when_done INTEGER NOT NULL DEFAULT 0;`,
  // Whether the user gave a VM its name, which its repositories and AWS then leave alone.
  `ALTER TABLE vms ADD COLUMN named INTEGER NOT NULL DEFAULT 0;`,
  // The lasting record of sign-ins, devices and secrets (see auth/access-log.ts), and which browser each dashboard
  // session is, so one can be ended by its ID. No secrets, and no foreign keys: it outlives what it names.
  `
  CREATE TABLE access_log (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    at INTEGER NOT NULL,
    action TEXT NOT NULL,
    subject TEXT,
    device TEXT,
    address TEXT,
    count INTEGER NOT NULL DEFAULT 1
  );
  CREATE INDEX access_log_at ON access_log (at);
  ALTER TABLE admin_sessions ADD COLUMN id TEXT;
  ALTER TABLE admin_sessions ADD COLUMN browser TEXT;
  ALTER TABLE admin_sessions ADD COLUMN address TEXT;
  ALTER TABLE admin_sessions ADD COLUMN last_used_at INTEGER;
  UPDATE admin_sessions SET id = lower(hex(randomblob(16)));
  `,
  // What each device may do (see gateway/device-access.ts): its level, and the IDs of the projects it is limited to as
  // JSON, or null for all. Devices and links from before this keep full access.
  `
  ALTER TABLE pairing_links ADD COLUMN access TEXT NOT NULL DEFAULT 'full';
  ALTER TABLE pairing_links ADD COLUMN projects TEXT;
  ALTER TABLE clients ADD COLUMN access TEXT NOT NULL DEFAULT 'full';
  ALTER TABLE clients ADD COLUMN projects TEXT;
  `,
  // VMs moving to another provider (see moves.ts). `new_vm_id` is the VM being filled, until its machine becomes the moving
  // VM's. `old_vms` has the VMs left with an old machine, which nothing may wake while the VM that has their work exists.
  `
  CREATE TABLE IF NOT EXISTS vm_moves (
    vm_id TEXT PRIMARY KEY REFERENCES vms(id) ON DELETE CASCADE,
    new_vm_id TEXT REFERENCES vms(id) ON DELETE SET NULL,
    provider TEXT NOT NULL,
    size TEXT NOT NULL,
    step TEXT NOT NULL,
    note TEXT,
    started_at INTEGER NOT NULL
  );
  CREATE TABLE IF NOT EXISTS old_vms (
    vm_id TEXT PRIMARY KEY REFERENCES vms(id) ON DELETE CASCADE,
    moved_to TEXT NOT NULL REFERENCES vms(id) ON DELETE CASCADE
  );
  `,
  // VMs the user said they do not trust (see `Fleet.distrust`), kept once trusted again, as what was opened to them
  // before must stay closed. And what each VM was given that works outside it.
  // `fingerprint` is keyed, so it tells whether a value is still the saved one without holding it.
  `
  CREATE TABLE IF NOT EXISTS distrusted_vms (
    vm_id TEXT PRIMARY KEY REFERENCES vms(id) ON DELETE CASCADE,
    at INTEGER NOT NULL,
    trusted_at INTEGER
  );
  CREATE TABLE IF NOT EXISTS vm_credentials (
    vm_id TEXT NOT NULL REFERENCES vms(id) ON DELETE CASCADE,
    kind TEXT NOT NULL,
    name TEXT NOT NULL,
    method TEXT,
    fingerprint TEXT NOT NULL,
    PRIMARY KEY (vm_id, kind, name, fingerprint)
  );
  `,
  // `vmbridge codex` and `vmbridge claude` make worktrees too. Those from before are all OpenCode's.
  `ALTER TABLE opencode_worktrees ADD COLUMN agent TEXT NOT NULL DEFAULT 'opencode';`,
  // Whether its VM last said that nobody prompted an agent in it and it holds no work, so `vmbridge resume` leaves it out.
  `ALTER TABLE opencode_worktrees ADD COLUMN unused INTEGER NOT NULL DEFAULT 0;`,
  // Base snapshots can also be one repository's, with its tools installed (see vm/init-script.ts). '' is any VM's.
  // `repo_init_files` keeps each repository's vb-init.sh as last read from GitHub, null when it has none.
  `
  CREATE TABLE new_base_snapshots (
    provider TEXT NOT NULL,
    size TEXT NOT NULL,
    repo TEXT NOT NULL DEFAULT '',
    snapshot TEXT,
    stamp TEXT,
    created_at INTEGER,
    builder TEXT,
    PRIMARY KEY (provider, size, repo)
  );
  INSERT INTO new_base_snapshots (provider, size, snapshot, stamp, created_at, builder)
    SELECT provider, size, snapshot, stamp, created_at, builder FROM base_snapshots;
  DROP TABLE base_snapshots;
  ALTER TABLE new_base_snapshots RENAME TO base_snapshots;
  CREATE TABLE repo_init_files (repo TEXT PRIMARY KEY, script TEXT, checked_at INTEGER NOT NULL);
  `,
  // The one repository a VM was made for and may hold, as JSON (see `OwnVm`). Null: any may join it.
  `ALTER TABLE vms ADD COLUMN own TEXT;`,
  // Checkpoints a sleep has not finished, to delete when it is cut short.
  `ALTER TABLE vm_snapshots ADD COLUMN unfinished_checkpoint TEXT;`,
  // For picking VMs (see picker.ts): which provider behind ComputeSDK each event was at, why VM Bridge picked a VM,
  // and the most memory each project was seen to use, by UTC day.
  `
  ALTER TABLE vm_events ADD COLUMN machine TEXT;
  ALTER TABLE vms ADD COLUMN reason TEXT;
  CREATE TABLE project_memory (
    project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
    day TEXT NOT NULL,
    peak_bytes INTEGER NOT NULL,
    PRIMARY KEY (project_id, day)
  );
  `,
];

/**
 * Brings the schema up to date. `legacyVersion` is the `PRAGMA user_version` older versions tracked migrations with:
 * on the first start with a migrations table, the ones it counts are recorded as done instead of run again. All of them
 * run in one transaction, so when one fails the database stays as the version before left it, which can still use it.
 */
export function migrate(db: Sql, legacyVersion = 0) {
  db.exec("CREATE TABLE IF NOT EXISTS migrations (version INTEGER PRIMARY KEY, applied_at INTEGER NOT NULL)");
  const done = () => db.one<{ version: number | null }>("SELECT MAX(version) AS version FROM migrations")?.version ?? 0;
  if (done() === 0 && legacyVersion > 0) {
    db.transaction(() => {
      for (let version = 1; version <= Math.min(legacyVersion, migrations.length); version++) {
        db.run("INSERT INTO migrations (version, applied_at) VALUES (?, ?)", version, Date.now());
      }
    });
  }
  const first = done();
  if (first >= migrations.length) return;
  db.transaction(() => {
    for (let next = first; next < migrations.length; next++) {
      db.exec(migrations[next]!);
      db.run("INSERT INTO migrations (version, applied_at) VALUES (?, ?)", next + 1, Date.now());
    }
  });
}
