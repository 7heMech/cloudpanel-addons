// The storage limits' switch, and a site's storage in the table of sites.
import { esc } from "../../../lib/app-http";
import { jobProgressHtml, plural, settingLineHtml, settingListHtml, titleTipHtml, type SettingLine } from "../../../lib/app-ui";
import type { StorageSiteView, StorageView } from "../storage";
import { gigabytes, usedText } from "../storage-rules";

const word = (text: string, tone: "warn" | "bad") => `<span class="badge tone-${tone}">${esc(text)}</span>`;
const sentence = (text: string) => text.charAt(0).toUpperCase() + text.slice(1);
const line = (html: string) => `<p class="st-status">${html}</p>`;

function status(state: StorageView): Pick<SettingLine, "state" | "action" | "below"> {
  const { stage, job } = state;
  if (stage === "off") {
    if (state.unsupported) return { state: "Not possible here", below: line(`<span>${esc(state.unsupported)}</span>`) };
    return state.failure ? { below: line(`${word("Not switched on", "bad")} <span>${esc(sentence(state.failure))}</span>`) } : {};
  }
  const problems = state.problems.map((problem) => line(`${word("Not held", "warn")} <span>${esc(problem)}</span>`)).join("");
  if (job) return { below: jobProgressHtml(job, state.recounting ? "Counting files again" : "Counting files", false, state.recounting ? "No site is held meanwhile." : "") + problems };
  if (stage === "counting") return { state: "Waiting to count", below: problems };
  if (stage === "review") {
    return {
      state: word(`${plural(state.over.length, "site")} would be full at once`, "warn"), below: problems,
      action: `<button class="text-btn" type="button" id="storage-review" data-over="${esc(JSON.stringify(state.over))}" onclick="reviewStorage(this)">Review</button>`,
    };
  }
  return { below: problems };
}

export function storageCard(state: StorageView): string {
  return settingListHtml({
    title: "Storage limits", bare: true,
    rows: settingLineHtml({
      key: "storage", id: "storage-limits", title: "Storage limits",
      tip: "Holds each site to its category's storage, files and databases together. At 100% it can save no new files, at 110% its databases take no new rows.",
      checked: state.stage !== "off", disabled: state.stage === "off" && !!state.unsupported, onchange: "setStorage(this)", ...status(state),
    }),
  });
}

export const storageShown = (state: StorageView) => state.stage === "on" || state.stage === "review";
export const storageAttention = (state: StorageView): "warn" | undefined =>
  state.problems.length || state.stage === "review" || Object.values(state.sites).some(({ level }) => level !== "ok") ? "warn" : undefined;
export const usedStorage = (site: StorageSiteView | undefined): number => (site?.files ?? 0) + (site?.databases ?? 0);

/** Two cells: what the site uses of its storage, and how much of that is in databases. On a phone they are one line. */
export function storageCells(domain: string, site: StorageSiteView | undefined, counting: boolean): string {
  const known = !!site && site.files !== null && site.databases !== null;
  const reasons = [site?.open, site?.problem && sentence(site.problem)].filter(Boolean).map((why) => `${esc(why!)}.`).join(" ");
  const why = (text: string) => titleTipHtml(`storage-${esc(domain)}`, esc(text), reasons);
  const state = (html: string, tone: "warn" | "bad") => `<span class="badge tone-${tone}">${html}</span>`;
  const text = known ? `${usedText(usedStorage(site), site.limit)}${site.level === "full" ? ", full" : ""}` : "";
  const used = !known ? reasons ? state(why("Not counted"), "warn") : counting ? "Counting" : "Not counted"
    : site.level === "ok" ? esc(text) : word(text, site.level === "full" ? "bad" : "warn");
  const databases = !site || site.databases === null ? ""
    : known && reasons ? `<span class="storage-in">Databases: </span>${state(why(site.open ? "Not blocked" : "Not checked"), "warn")}`
    : site.databases ? `${esc(gigabytes(site.databases))}<span class="storage-in"> in databases</span>${known && site.blocked ? `, ${word("blocked", "bad")}` : ""}` : "";
  return `
    <td class="storage-cell">${used}</td>
    <td class="databases-cell">${databases}</td>`;
}
