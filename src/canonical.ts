// Explicit public surface. Keep comparisons containing raw input internal.
export {
  canonicalizeRequest,
  stableStringify,
  detectKeyOrderOnlyDiff,
  type Canonical,
  type Selection,
} from './projection.js';
