#!/usr/bin/env node
import('./compat.ts').catch((error) => {
  process.stderr.write(`kab-node compat: ${error?.stack ?? String(error)}\n`)
  process.exit(1)
})
