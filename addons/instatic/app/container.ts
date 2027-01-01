/** Removes the container only once its data is saved. */
export const saveAndRemove = (domain: string): string =>
  `docker cp instatic-${domain}:/app ${domain}-saved && docker rm -f instatic-${domain}`;

/** Why a container that is not as its site's record says is left alone, and what to do. The page shows the command by itself. */
export const CHANGED_BY_HAND = "Its container was changed by hand and can have the only copy of the site's data, so nothing here replaces or deletes it. " +
  "To go on, stop the site and run this on the server. Recreate then starts the version and data Instatic CMS has, which can be older, or none.";

export const changedByHand = (domain: string): string => `${domain}: ${CHANGED_BY_HAND} ${saveAndRemove(domain)}`;
