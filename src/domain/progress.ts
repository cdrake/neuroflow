// Progress messages from neuroflow-mcp (notifications/progress `message`):
//   "step <i>/<n>: <stepId> (<toolId>)"            as a step starts
//   "step <i>/<n>: <stepId> (<toolId>): <stage>"   as the step reports a stage
//   "done"                                         when the run is over
// Pure, so both the desktop host and @medview/neuroflow-react can use it.

export interface ProgressMessage {
  /** 1-based step number. */
  index: number
  total: number
  stepId: string
  toolId?: string
  /** What the step is doing now (e.g. a recon-all stage), when it reports one. */
  stage?: string
}

export function parseProgressMessage(message: string): ProgressMessage | null {
  const match = /^step (\d+)\/(\d+): (\S+)(?: \(([^()]*)\))?(?:: (.+))?$/.exec(message.trim())
  if (!match) return null
  const parsed: ProgressMessage = { index: Number(match[1]), total: Number(match[2]), stepId: match[3] }
  if (match[4]) parsed.toolId = match[4]
  if (match[5]?.trim()) parsed.stage = match[5].trim()
  return parsed
}

export type StepRunStatus = 'pending' | 'running' | 'succeeded' | 'failed' | 'skipped'

/** One step's state in a run, as the run panel and the diagram show it. */
export interface StepRunState {
  status: StepRunStatus
  /** What a running step is doing now, when its tool reports stages (e.g. a recon-all stage). */
  stage?: string
}

function resolveStepOrder(workflow: { steps?: Record<string, { inputs?: Record<string, unknown> }> }): {
  order: string[]
  cycle: string[]
} {
  const steps = workflow.steps ?? {}
  const ids = Object.keys(steps)
  const known = new Set(ids)
  const deps = new Map(ids.map((id) => {
    const set = new Set<string>()
    for (const binding of Object.values(steps[id]?.inputs ?? {})) {
      const ref = (binding as { ref?: unknown } | null)?.ref
      const parts = typeof ref === 'string' ? ref.split('.') : []
      if (parts.length === 4 && parts[0] === 'steps' && parts[2] === 'outputs' && known.has(parts[1])) {
        set.add(parts[1])
      }
    }
    return [id, set]
  }))
  const done: string[] = []
  const doneSet = new Set<string>()
  while (done.length < ids.length) {
    const next = ids.find((id) => !doneSet.has(id) && [...deps.get(id)!].every((d) => doneSet.has(d)))
    if (!next) {
      const stuck = ids.filter((id) => !doneSet.has(id))
      const cycle = stuck.filter((start) => {
        const visited = new Set<string>()
        const stack = [...deps.get(start)!]
        while (stack.length > 0) {
          const node = stack.pop()!
          if (node === start) return true
          if (!visited.has(node)) {
            visited.add(node)
            for (const dep of deps.get(node)!) stack.push(dep)
          }
        }
        return false
      })
      return { order: [...done, ...stuck], cycle }
    }
    doneSet.add(next)
    done.push(next)
  }
  return { order: done, cycle: [] }
}

/**
 * The order the runtime runs steps in (neuroflow-core `step_order`): repeatedly
 * the first step, in document order, whose `steps.<id>.outputs.*` inputs are
 * all done. Hosts can receive `steps` with its keys re-sorted (a JSON layer
 * without preserve-order), so the UI orders by dependency, not by key. A cycle
 * (rejected by validation) leaves the rest in document order.
 */
export function stepOrder(workflow: { steps: Record<string, { inputs?: Record<string, unknown> }> }): string[] {
  return resolveStepOrder(workflow).order
}

/** Step ids that participate in a dependency cycle, in document order (empty if acyclic). */
export function stepCycle(workflow: { steps?: Record<string, { inputs?: Record<string, unknown> }> }): string[] {
  return resolveStepOrder(workflow).cycle
}
