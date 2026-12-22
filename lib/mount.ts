export const ADDONS_BASE_PATH = "/addons";

export function mountPath(addon: string): string {
  return `${ADDONS_BASE_PATH}/${addon}`;
}

export function splitMount(path: string, addons: string[]): { addon: string; rest: string } | null {
  if (!path.startsWith("/")) return null;
  const body = path.startsWith(`${ADDONS_BASE_PATH}/`) ? path.slice(ADDONS_BASE_PATH.length) : path;
  if (body.length <= 1 || !body.startsWith("/")) return null;
  const slash = body.indexOf("/", 1);
  const name = slash === -1 ? body.slice(1) : body.slice(1, slash);
  if (!addons.includes(name)) return null;
  if (slash === -1) return { addon: name, rest: "/" };
  let end = body.length;
  while (end > slash && body.charCodeAt(end - 1) === 47) end--;
  return { addon: name, rest: end === slash ? "/" : body.slice(slash, end) };
}
