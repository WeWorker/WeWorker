export function createChatRequestStorage(token: string, root?: string): {
  stage(workId: string, body: string): Promise<string>
  consume(workId: string, reference: string): Promise<Record<string, unknown>>
  release(workId: string, reference: string): Promise<void>
  cleanup(): Promise<void>
}
