declare module '*/webcli/call-identity.js' {
  export function fingerprint(value: unknown): string
}

declare module '*/webcli/tool-center.js' {
  export function readToolCenter(): Promise<unknown>
  export function changeToolCenter(request: Record<string, string>): Promise<unknown>
  export function previewTool(request: { revision: string; toolId: string; accountId: string }): Promise<unknown>
}
