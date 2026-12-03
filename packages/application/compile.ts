import { compileResult, example } from '../contracts/compile.ts'
import type { CompileRequest, CompileResult } from '../contracts/compile.ts'

const compilerUrl =
  'http://127.0.0.1:' + (process.env.CONTOUR_COMPILER_PORT ?? '8765')

export async function compilerReady(): Promise<boolean> {
  try {
    return (
      await fetch(compilerUrl + '/healthz', {
        signal: AbortSignal.timeout(1000),
      })
    ).ok
  } catch {
    return false
  }
}

export async function compileContour(
  request: CompileRequest,
): Promise<CompileResult> {
  try {
    const response = await fetch(compilerUrl + '/solve', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ request, basis: example }),
      signal: AbortSignal.timeout(4000),
    })
    if (response.ok) {
      const result = compileResult.safeParse(await response.json())
      if (
        result.success &&
        result.data.revision === request.revision &&
        result.data.snapshotId === request.snapshotId
      ) {
        return result.data
      }
    }
  } catch {
    // The user can retry the same study if the solver times out or restarts.
  }

  return {
    schemaVersion: 1,
    revision: request.revision,
    snapshotId: request.snapshotId,
    purpose: 'evaluation-only',
    status: 'unavailable',
    reason: 'Compiler unavailable. Try compiling again.',
  }
}
