// Stylesheets and browser scripts are imported as text, and large vendored
// scripts are imported as files (giving a path on disk or in $bunfs), never
// executed or bundled here, so each one is typed as the string Bun hands back.
declare module "*.css" {
  const source: string;
  export default source;
}

declare module "*.client.js" {
  const source: string;
  export default source;
}

declare module "*/ace-mode-html.js" {
  const source: string;
  export default source;
}

declare module "*/vendor/xterm.js" {
  const source: string;
  export default source;
}

declare module "*/vendor/addon-fit.js" {
  const source: string;
  export default source;
}

declare module "*/vendor/addon-webgl.js" {
  const source: string;
  export default source;
}

declare module "*.php" {
  const source: string;
  export default source;
}

declare module "*.sh" {
  const source: string;
  export default source;
}
