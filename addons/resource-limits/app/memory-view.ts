import { STOCK_PROFILE, type PoolSiteState } from "../action";
import { esc } from "../../../lib/app-http";
import { RUN_REPAIR } from "../../../lib/notices";
import { badgeHtml as badge, settingRowHtml as settingRow } from "../../../lib/app-ui";
import { CONNECTION_MB, type MemoryProfile } from "../memory";
import type { ResourceMemoryState } from "../memory-settings";

type Memory = Exclude<ResourceMemoryState, { error: string }>;

const PROFILE_NAMES: Record<MemoryProfile, string> = { balanced: "Balanced", database: "Database-heavy", cache: "Cache-heavy" };

export function size(mb: number): string {
  if (mb < 1024) return `${mb} MB`;
  const gb = mb / 1024;
  return `${gb >= 10 ? Math.round(gb) : Math.round(gb * 10) / 10} GB`;
}

/**
 * One bar the size of RAM: what the profile gives each service, then PHP's
 * worst case, every site's worker limit × memory_limit at once, which runs off
 * the end when it does not fit. MySQL and Redis are counted at the profile's
 * sizes even while their switch is off.
 */
function memoryBudget(state: Memory, sites: PoolSiteState[]): string {
  const { plan } = state;
  const parts = [
    { name: "MySQL", tone: "s1", mb: state.mysql.installed ? plan.bufferPoolMb + plan.tempTableRamMb + plan.maxConnections * CONNECTION_MB : 0 },
    { name: "Redis", tone: "s2", mb: state.redis.installed ? plan.redisMb : 0 },
    { name: "Varnish", tone: "s3", mb: state.varnishMb ?? 0 },
    { name: "Memcached", tone: "s4", mb: state.memcachedMb ?? 0 },
  ].filter((part) => part.mb > 0);
  const servicesMb = parts.reduce((sum, part) => sum + part.mb, 0);
  const leftMb = Math.max(plan.ramMb - servicesMb, 0);
  const counted = sites.filter((site) => site.memoryLimitMb !== null && site.memoryLimitMb > 0);
  const worst = (site: PoolSiteState) => site.current.maxChildren * site.memoryLimitMb!;
  const phpMb = counted.reduce((sum, site) => sum + worst(site), 0);
  const overMb = servicesMb + phpMb - plan.ramMb;
  const over = overMb > 0;
  const php = { name: "PHP worst case", tone: "php", mb: over ? leftMb : phpMb };
  const blocks = [...parts, php].filter((part) => part.mb > 0).map((part) => `<span class="mb-part mb-${part.tone}${part === php && over ? " mb-over" : ""}" style="flex-grow:${part.mb / plan.ramMb}" title="${esc(`${part.name}: ${size(part === php ? phpMb : part.mb)}`)}"></span>`).join("");
  const free = over ? "" : `<span class="mb-part mb-free" style="flex-grow:${(leftMb - phpMb) / plan.ramMb}" title="${esc(`Free: ${size(leftMb - phpMb)}`)}"></span>`;
  const legend = [...parts, { ...php, mb: phpMb }].map((part) => `<li><i class="mb-${part.tone}"></i>${esc(part.name)} <b>${esc(size(part.mb))}</b></li>`).join("");
  const stock = counted.filter((site) => (site.categoryId === null || site.drifted) && site.current.maxChildren === STOCK_PROFILE.maxChildren);
  const loose = stock.filter((site) => site.categoryId === null).length;
  const stockMb = stock.reduce((sum, site) => sum + worst(site), 0);
  const fix = loose === stock.length ? "give them a category" : loose ? "give them a category, or put them back in theirs," : "put them back in their category";
  const categoryTotals = new Map<string, number>();
  for (const site of counted) {
    if (stock.includes(site)) continue;
    const name = site.categoryName ?? "";
    categoryTotals.set(name, (categoryTotals.get(name) ?? 0) + worst(site));
  }
  let biggestName = "";
  let biggestMb = -1;
  for (const [name, total] of categoryTotals) {
    if (total > biggestMb) { biggestName = name; biggestMb = total; }
  }
  const biggest = biggestMb >= 0 ? ([biggestName, biggestMb] as const) : undefined;
  const why = servicesMb >= plan.ramMb
    ? esc("The services alone take more than RAM: choose another profile, or give Varnish or Memcached less.")
    : stock.length
    ? `${esc(`${size(stockMb)} of it is ${stock.length === 1 ? "1 site" : `${stock.length} sites`} on CloudPanel's ${STOCK_PROFILE.maxChildren} workers: ${stock.length === 1 ? fix.replace("them", "it").replace("their", "its") : fix}`)} in <a href="#sites">PHP sites</a>.`
    : biggest?.[0] ? esc(`Lower ${biggest[0]}'s worker limit, or its sites' memory_limit.`)
    : biggest ? `Give the sites without a category one in <a href="#sites">PHP sites</a>.` : "";
  const uncounted = sites.length - counted.length;
  const unknown = `${uncounted} ${uncounted === 1 ? "site has" : "sites have"} an unlimited or unreadable memory_limit and ${uncounted === 1 ? "is" : "are"} not counted.`;
  const verdict = over
    ? `${badge(`${size(overMb)} over`, "warn")} <span>${why}${uncounted ? ` ${esc(unknown)}` : ""}</span>`
    : uncounted
      ? `${badge("Unknown", "warn")} <span>${esc(unknown)}</span>`
      : "Every PHP worker at its memory_limit fits in RAM.";
  const off = [state.mysql.installed && !state.settings.mysql ? "MySQL" : "", state.redis.installed && !state.settings.redis ? "Redis" : ""].filter(Boolean);
  const preview = off.length === 2 ? "MySQL and Redis are shown at the profile's sizes, but both switches below are off."
    : off.length ? `${off[0]} is shown at the profile's size, but its switch below is off.` : "";
  return `
      <div class="mb" id="memory-budget">
        <div class="mb-head"><span>Memory budget</span><b>${esc(size(plan.ramMb))} RAM</b></div>
        <div class="mb-bar${over ? " mb-bar-over" : ""}" role="img" aria-label="${esc(`${size(plan.ramMb)} RAM: ${[...parts, { ...php, mb: phpMb }].map((part) => `${part.name} ${size(part.mb)}`).join(", ")}`)}">${blocks}${free}</div>
        <ul class="mb-legend">${legend}</ul>${preview ? `
        <p class="mb-preview">${esc(preview)}</p>` : ""}
        <p class="mb-verdict">${verdict}</p>
      </div>`;
}

const RESTART_BUTTON = `<button class="btn btn-sm mysql-restart" type="button" onclick="restartMysql(this)">Restart MySQL</button>`;

function mysqlMemoryLine(state: Memory): string {
  const { plan } = state;
  const numbers = `${size(plan.bufferPoolMb)} buffer pool, up to ${plan.maxConnections} connections`;
  if (!state.mysql.installed && !state.settings.mysql) return "MySQL is not installed here.";
  if (state.settings.mysql && !state.mysql.inPlace) return `${badge("Not applied", "warn")} <span>${RUN_REPAIR}</span>`;
  if (state.settings.mysql && state.mysql.pending) {
    return `${badge("Pending", "warn")} <span>${esc(numbers)} from MySQL's next restart.</span> ${RESTART_BUTTON}`;
  }
  if (state.settings.mysql) return `${esc(numbers)}.`;
  if (state.mysql.pending) return `${badge("Pending", "warn")} <span>CloudPanel's values come back at MySQL's next restart.</span> ${RESTART_BUTTON}`;
  return "";
}

function redisMemoryLine(state: Memory): string {
  const redis = state.redis;
  if (!redis.installed && !state.settings.redis) return "Redis is not installed here.";
  if (redis.problem) return `${badge("Unknown", "warn")} <span>${esc(redis.problem)}</span>`;
  const used = redis.usedMb === null ? "" : `Using ${size(redis.usedMb)}`;
  if (state.settings.redis && redis.capped) return `${esc(used)} of ${esc(size(state.plan.redisMb))}.`;
  if (state.settings.redis) return `${badge("Not applied", "warn")} <span>${redis.maxmemoryMb === null ? "Redis is not running; the cap applies when it starts." : RUN_REPAIR}</span>`;
  if (redis.maxmemoryMb === null) return "";
  return `${esc(used)}${redis.maxmemoryMb ? `, with Redis's own limit of ${esc(size(redis.maxmemoryMb))}` : ", with no limit"}.`;
}

function oomLine(state: Memory): string {
  if (state.oom.inPlace && state.settings.oom) return "";
  if (state.settings.oom) return `${badge("Not applied", "warn")} <span>${RUN_REPAIR}</span>`;
  return "With this off, the kernel usually kills MySQL first, the largest process.";
}

const statusLine = (html: string) => html ? `<p class="st-status">${html}</p>` : "";

export function memoryCard(state: ResourceMemoryState, sites: PoolSiteState[]): string {
  if ("error" in state) {
    return `
    <div class="card">
      <div class="card-header"><h2>Memory</h2></div>
      <div class="alert st-alert" role="alert">${esc(state.error)}</div>
    </div>`;
  }
  const select = `
            <select id="memory-profile" aria-label="Memory profile" data-current="${esc(state.settings.profile)}" onchange="setMemory(this)">${(Object.keys(PROFILE_NAMES) as MemoryProfile[])
    .map((profile) => `<option value="${profile}"${profile === state.settings.profile ? " selected" : ""}>${esc(PROFILE_NAMES[profile])}</option>`).join("")}</select>`;
  return `
    <div class="card">
      <div class="card-header"><h2>Memory</h2></div>
      <div class="tweak-list">${settingRow({
        key: "memoryProfile",
        title: "Memory profile",
        description: [
          "Database-heavy gives MySQL more of this server's RAM, Cache-heavy gives Redis more. Used by Size MySQL and Cap Redis below.",
          "Sizes are worked out again when MySQL or Redis starts, so a resized server gets new ones at its next boot.",
        ],
        control: select,
        extra: memoryBudget(state, sites),
      })}${settingRow({
        key: "memory-mysql",
        title: "Size MySQL to this server",
        description: [
          "With this on, the profile sets its buffers and connection limit. CloudPanel allows 512 connections of up to 34 MB each, too many for a small server.",
          "Applies at MySQL's next restart; the switch does not restart it. Connections over the limit get a Too many connections error.",
        ],
        checked: state.settings.mysql,
        disabled: !state.mysql.installed && !state.settings.mysql,
        onchange: "setMemory(this)",
        extra: statusLine(mysqlMemoryLine(state)),
      })}${settingRow({
        key: "memory-redis",
        title: "Cap Redis",
        description: [
          "With this on, Redis stops at the profile's share. When full, it deletes the keys used least recently instead of using up the server's memory.",
          "Applies at once. Leave it off if a site keeps data in Redis it cannot lose, such as a job queue.",
        ],
        checked: state.settings.redis,
        disabled: !state.redis.installed && !state.settings.redis,
        onchange: "setMemory(this)",
        extra: statusLine(redisMemoryLine(state)),
      })}${settingRow({
        key: "memory-oom",
        title: "Protect MySQL and nginx when memory runs out",
        description: "With this on, the kernel kills a site's PHP worker, which fails one request, instead of MySQL or nginx, which takes every site down.",
        checked: state.settings.oom,
        onchange: "setMemory(this)",
        extra: statusLine(oomLine(state)),
      })}
      </div>
    </div>`;
}
