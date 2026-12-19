// Every verb `clp-addons action maintenance` takes, and who may ask root for it from the web.
// Keep runtime imports out of this file; type-only imports are erased at build time.
import type {
  GlobalMaintenanceStatus, MaintenanceBulkToggleResult, MaintenanceFleetResult, MaintenancePageView,
  MaintenanceStatus, MaintenanceTemplateResult,
} from "./action";

export const MAINTENANCE_VERBS = {
  sites: { web: "admin" },
  "enable-many": { web: "admin" },
  "disable-many": { web: "admin" },
  status: { web: "delegated-read" },
  enable: { web: "delegated-write" },
  disable: { web: "delegated-write" },
  "get-template": { web: "delegated-read" },
  "set-template": { web: "delegated-write" },
  "reset-template": { web: "delegated-write" },
  "set-bypass": { web: "delegated-write" },
  "global-status": { web: "admin" },
  "global-enable": { web: "admin" },
  "global-disable": { web: "admin" },
  "global-set-bypass": { web: "admin" },
  "get-default-template": { web: "admin" },
  "set-default-template": { web: "admin" },
  "reset-default-template": { web: "admin" },
} as const;

export interface MaintenanceVerbResults extends Record<keyof typeof MAINTENANCE_VERBS, unknown> {
  sites: MaintenanceFleetResult;
  "enable-many": MaintenanceBulkToggleResult;
  "disable-many": MaintenanceBulkToggleResult;
  status: MaintenanceStatus;
  enable: MaintenanceStatus;
  disable: MaintenanceStatus;
  "get-template": MaintenanceTemplateResult;
  "set-template": MaintenanceTemplateResult;
  "reset-template": MaintenanceTemplateResult;
  "set-bypass": MaintenanceStatus;
  "global-status": GlobalMaintenanceStatus;
  "global-enable": { ok: true; global: boolean };
  "global-disable": { ok: true; global: boolean };
  "global-set-bypass": GlobalMaintenanceStatus;
  "get-default-template": MaintenancePageView;
  "set-default-template": MaintenancePageView;
  "reset-default-template": MaintenancePageView;
}
