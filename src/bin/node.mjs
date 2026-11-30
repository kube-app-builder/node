#!/usr/bin/env node
/**
 * Thin launcher for the TypeScript entrypoint.
 *
 * Node strips types directly, so this shim exists only so the container
 * entrypoint can stay `node src/bin/node.mjs`.
 */
import('./node.ts').catch((error) => {
  process.stderr.write(`kab-node: ${error?.stack ?? String(error)}\n`)
  process.exit(1)
})
