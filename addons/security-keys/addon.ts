import { handle } from "./app/index";
import { SIGN_IN_PREFIX, handleSignIn } from "./app/sign-in";
import { runSecurityKeysAction } from "./action";
import { SECURITY_KEYS_TARGETS } from "./inject/targets";
import { defineAddon } from "../../lib/addon-definition";
import { SECURITY_KEYS_SETUP } from "./setup";

export const SECURITY_KEYS_ADDON = defineAddon({
  name: "security-keys",
  title: "Security Keys",
  description: "Sign in to CloudPanel with a passkey or a hardware key such as a YubiKey, instead of a password.",
  disabling: ["Passkeys stop working, so everyone signs in with their password. Saved keys are kept."],
  added: "2.0.0",
  targets: SECURITY_KEYS_TARGETS,
  setup: SECURITY_KEYS_SETUP,
  handler: handle,
  action: runSecurityKeysAction,
  // The login page's passkey sign-in: there is no session yet, and the key's
  // signature, checked as root, is the credential.
  preGate: { prefix: SIGN_IN_PREFIX, handle: handleSignIn },
  // Each user's own keys, from CloudPanel's Security page; the gateway reads
  // whose they are from the session itself.
  selfScopedRoutes: ["GET /api/keys", "POST /api/register-options", "POST /api/register", "POST /api/remove"],
});
