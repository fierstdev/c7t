// @fierst/c7t/env — Ambient CSS & Asset Module Declarations
declare module "*.css" {
  const content: Record<string, string>;
  export default content;
}

declare module "*.module.css" {
  const classes: { readonly [key: string]: string };
  export default classes;
}
