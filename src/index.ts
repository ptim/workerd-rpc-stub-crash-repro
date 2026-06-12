/// <reference types="@cloudflare/workers-types" />
import {
  WorkflowEntrypoint,
  WorkflowEvent,
  WorkflowStep,
} from 'cloudflare:workers'

interface Env {
  MY_WORKFLOW: Workflow
}

export class MyWorkflow extends WorkflowEntrypoint {
  async run(_event: WorkflowEvent<unknown>, _step: WorkflowStep) {}
}

// Stub is acquired here then falls OFF THE CALL STACK on return — matching
// the real-app pattern where the stub was inside a helper that had already
// returned when the GC-triggering image base64 loop ran in the caller.
async function acquireAndForget(env: Env): Promise<void> {
  const instance = await env.MY_WORKFLOW.create()
  try {
    await instance.sendEvent({ type: 'ping', payload: {} })
  } catch {
    // Instance may complete before the event arrives; that's fine.
  }
  // No dispose() — this is the bug.
}

// Allocate ~20 MB of objects that survive minor (scavenger) GCs by being
// referenced across await points. Surviving objects get promoted to old-gen,
// which fills it up and makes a subsequent allocation more likely to trigger
// a major (mark-compact) GC rather than another minor scavenger.
// It's the mark-compact GC that runs the HeapTracer epilogue — the path
// that calls CaptureDetailedStackTrace and hits the fatal V8 assertion.
async function preWarmOldGen(): Promise<Uint8Array[]> {
  const chunks: Uint8Array[] = []
  for (let i = 0; i < 40; i++) {
    chunks.push(new Uint8Array(512 * 1024)) // 512 KB × 40 = 20 MB
    if (i % 10 === 9) await Promise.resolve() // yield — objects survive across turns → promoted
  }
  return chunks
}

export default {
  async fetch(_request: Request, env: Env): Promise<Response> {
    // Fill old-gen so the string churn below is more likely to trigger a
    // major GC (mark-compact + HeapTracer epilogue) rather than just a
    // scavenger, which doesn't run the HeapTracer and won't crash.
    // Keep oldGen referenced through the loop — discarding it early lets V8
    // collect it and defeats the old-gen pressure we're building up.
    const oldGen = await preWarmOldGen()

    let attempts = 0
    for (let i = 0; i < 5; i++) {
      attempts++
      await acquireAndForget(env) // stub off the stack, eligible for GC

      // Per-byte string churn: forces repeated young-gen allocation.
      // With old-gen full, V8 is more likely to escalate to a major GC here.
      let s = ''
      const bytes = new Uint8Array(8 * 1024 * 1024)
      for (const b of bytes) s += String.fromCharCode(b)
      void s
    }

    void oldGen // referenced here so V8 keeps it live through the loops above
    return new Response(`ok after ${attempts} attempts — try the DevTools GC button for a guaranteed crash`)
  },
}
