/**
 * Public keys that may sign a release without GitHub, in `ssh-keygen` public
 * key form: `ssh-ed25519 AAAA... comment`. List the next key before retiring
 * the old one so an update can carry the rotation.
 */
export const RELEASE_KEYS: readonly string[] = [
  "ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIIvF20ZVi+b/4YSdzlXUHjgKUmQBlmQw6l32PeTSOnps clp-addons-release",
];
