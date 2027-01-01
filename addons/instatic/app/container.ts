/**
 * What somebody gave a site's container by hand: directories of its own
 * (`data`), or only another version. See "Sites still on Docker" in
 * docs/decisions/instatic.md.
 */
export type ContainerChange = "data" | "version";

/** What the operator reads, on the page and from the action, of a container whose data is not where the record says. */
export function dataElsewhere(domain: string): string {
  return `The container of ${domain} keeps its data in a place of its own, so it is not updated, recreated, moved or deleted. ` +
    `To change that, save its data on the server: docker cp instatic-${domain}:/app ${domain}-saved. ` +
    `Then remove the container: docker rm -f instatic-${domain}. ` +
    "Then choose Recreate or Delete. Recreate starts the site with the data Instatic CMS has, which can be older, or none.";
}
