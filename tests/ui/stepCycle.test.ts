// npm run test:ui
// validation.ts: mirrors the step-cycle check in neuroflow-core.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { validateWorkflowLocally } from '../../src/domain/validation'
import type { ToolDefinition, WorkflowDocument } from '../../src/domain/neuroflow'

const tools = [
  {
    id: 'test.tools/tidy',
    name: 'tidy',
    inputs: { bids_dir: { type: 'core:directory', description: 'BIDS' } },
    outputs: { bids_dir: { type: 'core:directory', description: 'BIDS' } }
  }
] as unknown as ToolDefinition[]

const step = (ref: string) => ({ tool: 'test.tools/tidy', inputs: { bids_dir: { ref } } })

function workflow(steps: Record<string, unknown>, outputRef: string): WorkflowDocument {
  return {
    neuroflow: '0.1.1',
    kind: 'workflow',
    id: 'demo/loop',
    version: '0.1.0',
    description: 'Cycle validation test',
    inputs: { bids_dir: { type: 'core:directory', description: 'BIDS' } },
    steps,
    outputs: { result: { type: 'core:directory', ref: outputRef } }
  } as unknown as WorkflowDocument
}

test('reports dependency cycles', () => {
  const cases: [string, Record<string, unknown>, string, string][] = [
    [
      'two-step cycle',
      { a: step('steps.b.outputs.bids_dir'), b: step('steps.a.outputs.bids_dir') },
      'steps.b.outputs.bids_dir',
      'Dependency cycle among steps: a, b.'
    ],
    [
      'self-dependency',
      { a: step('steps.a.outputs.bids_dir') },
      'steps.a.outputs.bids_dir',
      'Dependency cycle: step a depends on its own output.'
    ],
    [
      'waiting step excluded',
      { a: step('steps.b.outputs.bids_dir'), b: step('steps.a.outputs.bids_dir'), waiting: step('steps.a.outputs.bids_dir') },
      'steps.waiting.outputs.bids_dir',
      'Dependency cycle among steps: a, b.'
    ],
    [
      'two separate cycles',
      { a: step('steps.b.outputs.bids_dir'), b: step('steps.a.outputs.bids_dir'), d: step('steps.e.outputs.bids_dir'), e: step('steps.d.outputs.bids_dir') },
      'steps.e.outputs.bids_dir',
      'Dependency cycle among steps: a, b, d, e.'
    ],
    [
      'bridge step between two cycles excluded',
      {
        a: step('steps.b.outputs.bids_dir'),
        b: step('steps.a.outputs.bids_dir'),
        c: step('steps.b.outputs.bids_dir'),
        d: { tool: 'test.tools/tidy', inputs: { bids_dir: { ref: 'steps.c.outputs.bids_dir' }, other: { ref: 'steps.e.outputs.bids_dir' } } },
        e: step('steps.d.outputs.bids_dir')
      },
      'steps.e.outputs.bids_dir',
      'Dependency cycle among steps: a, b, d, e.'
    ]
  ]
  for (const [name, steps, outputRef, expected] of cases) {
    const report = validateWorkflowLocally(workflow(steps, outputRef), tools)
    assert.equal(report.ok, false, name)
    const cycles = report.issues.filter((i) => i.code === 'step-cycle')
    assert.equal(cycles.length, 1, name)
    assert.equal(cycles[0].severity, 'error', name)
    assert.equal(cycles[0].path, 'steps', name)
    assert.equal(cycles[0].message, expected, name)
    assert.ok(cycles[0].hint, name)
  }
})

test('ignores acyclic graphs, unknown or malformed refs, and fixLoop', () => {
  const cases: [string, Record<string, unknown>, boolean][] = [
    [
      'reversed keys',
      { a: step('steps.b.outputs.bids_dir'), b: step('steps.c.outputs.bids_dir'), c: step('inputs.bids_dir') },
      true
    ],
    [
      'fixLoop',
      {
        a: { ...step('inputs.bids_dir'), fixLoop: { fixerStep: 'fix', maxIterations: 2 } },
        fix: step('inputs.bids_dir')
      },
      true
    ],
    ['unknown step ref', { a: step('steps.missing.outputs.bids_dir') }, false],
    ['malformed self ref', { a: step('steps.a.inputs.bids_dir') }, false]
  ]
  for (const [name, steps, expectOk] of cases) {
    const report = validateWorkflowLocally(workflow(steps, 'steps.a.outputs.bids_dir'), tools)
    assert.equal(report.ok, expectOk, `${name}: ${JSON.stringify(report.issues)}`)
    assert.equal(report.issues.some((i) => i.code === 'step-cycle'), false, name)
  }
})
