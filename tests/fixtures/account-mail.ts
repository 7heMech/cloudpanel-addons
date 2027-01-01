import type { AccountMailState } from "../../addons/system-tweaks/account-mail";

export const NO_ACCOUNT_MAIL: AccountMailState = {
  password: true, twoFactor: true, admins: true, signIns: false, updates: true, from: "", profileId: null, profiles: [], testTo: {}, running: false, leftover: false, problem: "", mail: [],
};
