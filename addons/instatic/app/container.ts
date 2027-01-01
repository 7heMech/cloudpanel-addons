/**
 * What somebody gave a site's container by hand: directories of its own
 * (`data`), or only another version. See "Sites still on Docker" in
 * docs/decisions/instatic.md.
 */
export type ContainerChange = "data" | "version";

/** Removes the container only once its data is saved. */
export const saveAndRemove = (domain: string): string =>
  `docker cp instatic-${domain}:/app ${domain}-saved && docker rm -f instatic-${domain}`;

/** Why a container whose data is not where the record says is left alone, and what to do. The page shows the command by itself. */
export const DATA_ELSEWHERE = "Its container was changed by hand and can have the only copy of the site's data, so nothing here replaces or deletes it. " +
  "To go on, stop the site and run this on the server. Recreate then starts it with the data Instatic CMS has, which can be older, or none.";

export const dataElsewhere = (domain: string): string => `${domain}: ${DATA_ELSEWHERE} ${saveAndRemove(domain)}`;
