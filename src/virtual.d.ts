declare module "virtual:c7t/routes" {
  export const routeEntries: readonly import("./router.ts").RouteModuleEntry[];
  export const routes: readonly import("./router.ts").CompiledRoute[];
  export default routes;
}
