declare module '*/webcli/desktop-invocation.js' {
  export function desktopInvocation(name: string, original: Record<string, unknown>, writeAuthorized: boolean):
    (Record<string, unknown> & {write: boolean}) | null
}
declare module '*/webcli/desktop-grant.js' {
  export function desktopScreenshotGrant(args: Record<string, unknown>): Record<string, unknown> & {write: boolean}
}
