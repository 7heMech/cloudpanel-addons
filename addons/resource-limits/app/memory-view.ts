import { STOCK_PROFILE, type PoolSiteState } from "../action";
import { esc } from "../../../lib/app-http";
import { RUN_REPAIR } from "../../../lib/notices";
import { badgeHtml as badge, settingLineHtml, settingListHtml, type SettingLine } from "../../../lib/app-ui";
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
        <div class="mb-bar${over ? " mb-bar-over" : ""}" role="img" aria-label="${esc(`${size(plan.ramMb)} RAM: ${[...parts, { ...php, mb: phpMb }].map((part) => `${part.name} ${size(part.mb)}`).join(", ")}`)}">${blocks}${free}</div>
        <ul class="mb-legend">${legend}</ul>${preview ? `
        <p class="mb-preview">${esc(preview)}</p>` : ""}
        <p class="mb-verdict">${verdict}</p>
      </div>`;
}

const RESTART_BUTTON = `<button class="setting-more" type="button" onclick="restartMysql(this)">Restart MySQL</button>`;

const statusLine = (html: string) => `<p class="st-status">${html}</p>`;

function mysqlMemory(state: Memory): Pick<SettingLine, "state" | "below"> {
  const { plan } = state;
  const numbers = `${size(plan.bufferPoolMb)} buffer pool, up to ${plan.maxConnections} connections`;
  const on = state.settings.mysql;
  if (!on && !state.mysql.installed) return { state: "Not installed here" };
  if (on && !state.mysql.inPlace) return { below: statusLine(`${badge("Not applied", "warn")} <span>${RUN_REPAIR}</span>`) };
  if (!state.mysql.pending) return { state: on ? esc(numbers) : "" };
  return { below: statusLine(`${badge("Pending", "warn")} <span>${on ? `${esc(numbers)} from MySQL's next restart.` : "CloudPanel's values come back at MySQL's next restart."} ${RESTART_BUTTON}</span>`) };
}

function redisMemory(state: Memory): Pick<SettingLine, "state" | "below"> {
  const { redis } = state;
  const on = state.settings.redis;
  if (!on && !redis.installed) return { state: "Not installed here" };
  if (redis.problem) return { below: statusLine(`${badge("Unknown", "warn")} <span>${esc(redis.problem)}</span>`) };
  if (on && !redis.capped) {
    return { below: statusLine(`${badge("Not applied", "warn")} <span>${redis.maxmemoryMb === null ? "Redis is not running; the cap applies when it starts." : RUN_REPAIR}</span>`) };
  }
  if (redis.usedMb === null) return {};
  const limit = on ? ` of ${size(state.plan.redisMb)}` : redis.maxmemoryMb ? `, with Redis's own limit of ${size(redis.maxmemoryMb)}` : ", with no limit";
  return { state: `Using ${size(redis.usedMb)}${limit}` };
}

function oomMemory(state: Memory): Pick<SettingLine, "below"> {
  if (!state.settings.oom) return { below: statusLine("With this off, the kernel usually kills MySQL first, the largest process.") };
  return state.oom.inPlace ? {} : { below: statusLine(`${badge("Not applied", "warn")} <span>${RUN_REPAIR}</span>`) };
}

export function memoryCard(state: ResourceMemoryState, sites: PoolSiteState[]): string {
  if ("error" in state) {
    return `<div class="card lines"><div class="lines-head"><h2>Memory</h2></div><div class="alert" role="alert">${esc(state.error)}</div></div>`;
  }
  const { settings } = state;
  const line = (key: "mysql" | "redis" | "oom", options: Omit<SettingLine, "key">) =>
    settingLineHtml({ key: `memory-${key}`, checked: settings[key], onchange: "setMemory(this)", ...options });
  return settingListHtml({
    title: "Memory",
    actions: `<span class="lines-fact">${esc(size(state.plan.ramMb))} RAM</span>`,
    note: memoryBudget(state, sites),
    rows: `${settingLineHtml({
      key: "memory-profile",
      title: "Memory profile",
      tip: "What Size MySQL and Cap Redis use. The sizes are worked out again when either starts, so a resized server gets new ones at its next boot.",
      control: `<select id="memory-profile" aria-label="Memory profile" data-current="${esc(settings.profile)}" onchange="setMemory(this)">${(Object.keys(PROFILE_NAMES) as MemoryProfile[])
        .map((profile) => `<option value="${profile}"${profile === settings.profile ? " selected" : ""}>${esc(PROFILE_NAMES[profile])}</option>`).join("")}</select>`,
    })}${line("mysql", {
      title: "Size MySQL to this server",
      tip: "CloudPanel allows 512 connections, too many for a small server. The switch does not restart MySQL: new sizes apply at its next restart.",
      note: "More connections at once than its limit get a Too many connections error.",
      disabled: !state.mysql.installed && !settings.mysql,
      ...mysqlMemory(state),
    })}${line("redis", {
      title: "Cap Redis",
      tip: "At the memory profile's share. Applies at once.",
      note: "At the cap, it deletes the keys used least recently. Leave it off if a site keeps data in Redis it cannot lose, such as a job queue.",
      disabled: !state.redis.installed && !settings.redis,
      ...redisMemory(state),
    })}${line("oom", {
      title: "Protect MySQL and nginx when memory runs out",
      tip: "The kernel then kills a site's PHP worker, which fails one request, instead of MySQL or nginx, which takes every site down.",
      ...oomMemory(state),
    })}`,
  });
}
