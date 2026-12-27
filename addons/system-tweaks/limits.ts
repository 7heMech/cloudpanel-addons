// Shared by the root action and the manager, so it imports nothing.

/** A hung query's guard: dpkg-query, apt-config, apt-cache, systemctl. */
export const COMMAND_MS = 30_000;
/** Everything `install-updates` does, including the state read its reply carries. */
export const INSTALL_DEADLINE_MS = 600_000;
/** The gateway kills the action at this, so it waits past the deadline for start-up and the reply. */
export const INSTALL_GATEWAY_TIMEOUT_MS = INSTALL_DEADLINE_MS + 30_000;
/** A config test, a restart, up to 20 s for the panel to answer, and the same again to undo it. */
export const PANEL_PHP_GATEWAY_TIMEOUT_MS = 90_000;
/** Lock waiting, an FPM config test and reload, 20 s for the panel to answer, and the reload that undoes it. */
export const POOL_GUARD_GATEWAY_TIMEOUT_MS = 90_000 + 4 * COMMAND_MS;
/** A daemon-reload, the nft checks and load, lock waiting and the reply. */
export const PHP_POOLS_GATEWAY_TIMEOUT_MS = 4 * COMMAND_MS + 30_000;
/** MySQL start, stop or restart; queries use COMMAND_MS. */
export const DATABASE_SERVICE_MS = 120_000;
/** Coordinated stop/start, reload and readiness, the same for rollback, queries, lock waiting and the reply. */
export const DATABASE_GATEWAY_TIMEOUT_MS = 2 * (2 * DATABASE_SERVICE_MS + COMMAND_MS + 60_000) + 8 * COMMAND_MS;
/** Nginx validation and reload, a rollback of both, lock waiting and the reply; phpMyAdmin's and Cloudflare visitor IPs' switches use it too. */
export const REAL_IP_GATEWAY_TIMEOUT_MS = 4 * COMMAND_MS + 60_000;
/** The panel nginx's test and reload and their rollback, a fail2ban config test and reload, and the reply. */
export const LOGIN_JAILS_GATEWAY_TIMEOUT_MS = 6 * COMMAND_MS + 30_000;
/** Generating a key pair, Nginx validation and reload, a rollback of both, lock waiting and the reply. */
export const PANEL_CERT_GATEWAY_TIMEOUT_MS = 5 * COMMAND_MS + 60_000;
/** A dpkg version query and a wrapper file swap, with lock waiting and the reply. */
export const CLPCTL_GUARD_GATEWAY_TIMEOUT_MS = 2 * COMMAND_MS + 30_000;
/** Settings lock, package and compressor checks, PHP lint, and the state reply. */
export const BACKUP_COMPRESSION_GATEWAY_TIMEOUT_MS = 90_000;
/** A daemon-reload, two unit queries and the agent's restart, with lock waiting and the reply. */
export const TELEMETRY_GATEWAY_TIMEOUT_MS = 4 * COMMAND_MS + 30_000;
/** `lock-settings`: every lockable switch's change in turn, MySQL's restart included. */
export const LOCK_SETTINGS_GATEWAY_TIMEOUT_MS = COMMAND_MS + 3 * REAL_IP_GATEWAY_TIMEOUT_MS + PANEL_CERT_GATEWAY_TIMEOUT_MS
  + 2 * POOL_GUARD_GATEWAY_TIMEOUT_MS + PHP_POOLS_GATEWAY_TIMEOUT_MS + CLPCTL_GUARD_GATEWAY_TIMEOUT_MS
  + TELEMETRY_GATEWAY_TIMEOUT_MS + LOGIN_JAILS_GATEWAY_TIMEOUT_MS + DATABASE_GATEWAY_TIMEOUT_MS;
/** How long a test from a new sender may take to be accepted by another server. */
export const ACCOUNT_MAIL_TEST_MS = 20_000;
/** How long the notice of a new sender may take to leave through the old one. */
export const ACCOUNT_MAIL_ANNOUNCE_MS = 8_000;
/** How long handing the last emails to Postfix may take before a change, all of them together. */
export const ACCOUNT_MAIL_HANDOVER_MS = 20_000;
/** All of those, the command each may overrun by, SMTP Relay's change to Postfix and its undoing, lock waiting and the reply. */
export const ACCOUNT_MAIL_GATEWAY_TIMEOUT_MS = ACCOUNT_MAIL_TEST_MS + ACCOUNT_MAIL_ANNOUNCE_MS + ACCOUNT_MAIL_HANDOVER_MS + 7 * COMMAND_MS;
