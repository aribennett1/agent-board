// Fixture for test/docblock-examples.test.ts: one known @example, so that test proves the example pipeline really runs.

/**
 * Adds two numbers.
 *
 * @example
 * ```ts
 * import { add } from './docblock-example.ts'
 * assert.equal(add(2, 3), 5)
 * ```
 */
export function add(a: number, b: number): number {
  return a + b;
}
