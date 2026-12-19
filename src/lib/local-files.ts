// Both template copies and deployment archives must keep developer settings local.
export function isLocalEnv(name: string): boolean {
  return name !== ".env.example" && /^\.env(?:\.|$)/i.test(name);
}
