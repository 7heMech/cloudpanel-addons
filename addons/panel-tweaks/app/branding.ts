import { esc } from "../../../lib/app-http";
import { dialogHeaderHtml, dialogSubmitHtml, settingLineHtml, type SettingLine } from "../../../lib/app-ui";
import { mountPath } from "../../../lib/mount";
import type { Branding, LogoSlot } from "../branding";

const BASE = mountPath("panel-tweaks");

interface Tile {
  slot: LogoSlot;
  title: string;
  dark?: boolean;
  /** What CloudPanel shows while the slot is empty. */
  fallback: string;
}

const TILES: Tile[] = [
  { slot: "headerLight", title: "Header, light", fallback: "/assets/images/logo.svg" },
  { slot: "headerDark", title: "Header, dark", dark: true, fallback: "/assets/images/logo-dark.svg" },
  { slot: "markLight", title: "Phone and login, light", fallback: "/assets/images/cloudpanel-cloud.svg" },
  { slot: "markDark", title: "Phone and login, dark", dark: true, fallback: "/assets/images/cloudpanel-cloud.svg" },
  { slot: "favicon", title: "Favicon", fallback: "/assets/images/favicon.svg" },
];

function tile({ slot, title, dark, fallback }: Tile, branding: Branding): string {
  const name = branding.logos[slot];
  return `
          <li class="branding-tile${dark ? " is-dark" : ""}" data-slot="${slot}" data-fallback="${esc(fallback)}">
            <label><input class="visually-hidden" type="file" accept="image/svg+xml,image/png,${slot === "favicon" ? "image/x-icon" : "image/jpeg"}"
              aria-label="${title}: choose a file" onchange="uploadLogo(this)"><span><img src="${esc(name ? `${BASE}/branding/${name}` : fallback)}" alt=""></span>${title}<b>Choose file</b></label>
            <button class="text-btn is-danger" type="button" aria-label="Reset ${title}" onclick="resetLogo(this)"${name ? "" : " hidden"}>Reset</button>
          </li>`;
}

function line(key: "customLogo" | "customCss" | "showFooter", title: string, branding: Branding, options: Partial<SettingLine>): string {
  return settingLineHtml({ key, title, checked: branding[key], onchange: "setBrandingSwitch(this)", sub: true, ...options });
}

const editButton = (what: string, dialog: string) => `<button class="text-btn" type="button" aria-label="Edit ${what}" aria-haspopup="dialog" onclick="openDialog('${dialog}')">Edit</button>`;

/** Under the Theme & Branding switch, and shown only while it is on. */
export function brandingLines(branding: Branding): string {
  return `${line("customLogo", "Custom logo", branding, {
    tip: "Up to 512 KB each: SVG, PNG or JPG, and ICO instead of JPG for the favicon. An empty one keeps CloudPanel's own.",
    below: `<ul class="branding-tiles">${TILES.map((one) => tile(one, branding)).join("")}
        </ul>`,
  })}${line("customCss", "Custom CSS", branding, { action: editButton("custom CSS", "branding-css") })}${line("showFooter", "Show footer", branding, {
    tip: "Off hides CloudPanel's footer on every page. Your own items replace its links; the language selector stays.",
    action: editButton("the footer", "branding-footer"),
  })}`;
}

function editor(id: string, name: "css" | "footerHtml", title: string, value: string, placeholder: string, hint: string, submit: string): string {
  return `
    <dialog id="${id}" class="dialog-wide" aria-labelledby="${id}-title"><form onsubmit="saveBrandingText(event)">
      ${dialogHeaderHtml(`${id}-title`, title, "Close")}
      <textarea name="${name}" aria-labelledby="${id}-title" aria-describedby="${id}-hint" class="branding-code" rows="12" spellcheck="false" autofocus
        placeholder="${esc(placeholder)}">${esc(value)}</textarea>
      <p class="hint" id="${id}-hint">${hint}</p>
      ${dialogSubmitHtml(submit)}
    </form></dialog>`;
}

export function brandingDialogs(branding: Branding): string {
  return editor("branding-css", "css", "Custom CSS", branding.css, "body {\n  /* Your styles */\n}", "Loaded after CloudPanel's own styles.", "Save CSS")
    + editor("branding-footer", "footerHtml", "Footer content (HTML)", branding.footerHtml,
      '<li><a href="https://example.com/support">Support</a></li>\n<li>© Example Hosting</li>',
      "Use <code>&lt;li&gt;</code> items to match the footer's design. Leave empty to keep CloudPanel's own links.", "Save footer");
}
