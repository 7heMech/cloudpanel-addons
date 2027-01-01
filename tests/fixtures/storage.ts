import type { StorageView } from "../../addons/resource-limits/storage";

/** Storage limits as they are on a new server. */
export const NO_STORAGE: StorageView = { stage: "off", problems: [], job: null, recounting: false, over: [], sites: {} };
