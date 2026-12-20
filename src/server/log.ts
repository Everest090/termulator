function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

export function logError(scope: string, error: unknown): void {
  console.error(`${scope}: ${errorMessage(error)}`)
}
