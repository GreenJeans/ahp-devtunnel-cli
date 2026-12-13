// The suite split for the lane tests. The lane core is not part of this package: it is resolved at runtime (src/xdev/core-loader.ts).
// Each lane suite loads it here, once per test process:
//   - no core resolves (the public, core-free configuration): every lane test is skipped with the loader's refusal as the reason,
//     and test/xdev-core-loader.test.ts asserts the refusals themselves;
//   - a core resolves and matches the pin: the lane tests run in full against it;
//   - AHP_XDEV_REQUIRE_CORE=1 (set by the core's own E2E runner): a refusal fails the suite instead of skipping it.
// A core that is present but differs from the pin is never skipped over: that is a failure in every configuration.
import { test } from "node:test";
import { CoreRefusal, loadXdevCore, type CoreValue, type LoadedCore } from "../src/xdev/core-loader.js";

type CoreLoad = { ok: true; core: LoadedCore } | { ok: false; reason: string };

async function load(): Promise<CoreLoad> {
  try {
    return { ok: true, core: await loadXdevCore() };
  } catch (e) {
    if (e instanceof CoreRefusal && e.code === "core-unresolved" && process.env.AHP_XDEV_REQUIRE_CORE !== "1") {
      return { ok: false, reason: `core-unresolved: no lane core is installed here (the public configuration); ${e.message}` };
    }
    throw e;
  }
}

export const CORE: CoreLoad = await load();

/** `test`, skipped with the refusal as its reason when no core resolves. */
export const laneTest = ((name: string, ...rest: unknown[]) => {
  if (CORE.ok) return (test as (...a: unknown[]) => unknown)(name, ...rest);
  return test(name, { skip: CORE.reason }, () => {});
}) as typeof test;

// The core names the lane suites and the world helper use directly (synthetic keys, audit codes, lane layout). Bound on load.
export let keyPairFromSeed: CoreValue;
export let signCanonical: CoreValue;
export let sigFpr: CoreValue;
export let verifyCanonical: CoreValue;
export let canonicalize: CoreValue;
export let AUDIT_CODES: CoreValue;
export let laneFiles: CoreValue;
export let bodyPathFor: CoreValue;
if (CORE.ok) ({ keyPairFromSeed, signCanonical, sigFpr, verifyCanonical, canonicalize, AUDIT_CODES, laneFiles, bodyPathFor } = CORE.core.module);
