# workerd crash repro — undisposed JsRpcStub + GC epilogue

Minimal reproduction for a workerd crash where an undisposed `JsRpcStub` (from
a Workflows binding, as simulated by miniflare in local dev) triggers a fatal
V8 assertion when its C++ destructor fires inside a GC epilogue.

## Steps

```sh
npm install
npm run dev
curl http://localhost:8787
```

This reliably prints the workerd warning:

> An RPC stub was not disposed properly. You must call dispose() on all stubs in
> order to let the other side know that you are no longer using them. You cannot
> rely on the garbage collector for this because it may take arbitrarily long
> before actually collecting unreachable objects. As a shortcut, calling
> dispose() on the result of an RPC call disposes all stubs within it.

That confirms the destructor path is being hit. The SIGTRAP additionally
requires the GC to be triggered by an **allocation failure during JS execution**
(not from outside), so the V8 isolate is in an unsafe state when the epilogue
fires. See [Why the crash is hard to trigger synthetically](#why-the-crash-is-hard-to-trigger-synthetically).

## What happens

1. `env.MY_WORKFLOW.create()` returns a `JsRpcStub` (miniflare's local-dev
   simulation of the Workflows binding)
2. A helper function acquires and uses the stub, then returns — the stub falls
   off the call stack and is eligible for GC but was never disposed
3. The per-byte string concatenation loop allocates ~8 MB of tiny strings,
   triggering repeated young-generation GCs
4. When the stub is collected during a GC epilogue, its C++ destructor calls
   `logWarningOnce()` → `stackTraceToCDP()` → `CaptureDetailedStackTrace()`
5. If that GC was triggered by an allocation failure mid-execution (rather than
   from idle), calling `CaptureDetailedStackTrace` hits a fatal V8 assertion
   → SIGTRAP → workerd dies

In the original incident, step 5 occurred after ~35 minutes of processing
multi-MB image payloads, which filled the V8 heap enough that allocation
pressure escalated minor GCs to a full mark-compact cycle.

## Why the crash is hard to trigger synthetically

The SIGTRAP requires a specific V8 state: a **major (mark-compact) GC triggered
by an allocation failure while JavaScript is executing**. Two approaches that
do _not_ crash:

| Approach | Why it doesn't crash |
|---|---|
| Chrome DevTools "Collect garbage" | Fires when the V8 isolate is **idle** — `CaptureDetailedStackTrace` is safe at that point |
| String-churn loop on a fresh heap | Only triggers **minor (scavenger) GCs**; `HeapTracer` only runs during major GCs |

The three `.ips` crash reports in the parent directory are the primary crash
evidence. The warning this repro prints confirms the necessary precondition.

## Fix

Wrap stub usage in `try/finally` and call `stub[Symbol.dispose]()` before the
stub can be GC'd. The real Workflows binding in production is not RPC-backed,
so disposal is a no-op there.

## Versions at time of diagnosis

| Package | Version |
|---|---|
| workerd | 1.20260609.1 |
| miniflare | 4.20260609.0 |
| @cloudflare/vite-plugin | 1.40.1 |
| macOS | 14.6.1 (23G93) |
