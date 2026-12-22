import type { AddonTarget } from "../../../lib/addon-target";
import { siteTabTarget } from "../../../lib/site-tab-target";

export const MAINTENANCE_TARGETS: AddonTarget[] = [siteTabTarget("maintenance")];
