// The registry entry, the npm package it points at and package.json must name one version, or the registry would point at a
// package version that does not exist. CI runs this on every PR, and the publish workflow runs it before it publishes.
import { readFileSync } from 'node:fs'

const pkg = JSON.parse(readFileSync('package.json', 'utf8'))
const server = JSON.parse(readFileSync('server.json', 'utf8'))
const wrong = []
if (server.version !== pkg.version) wrong.push(`server.json says ${server.version}`)
for (const p of (server.packages ?? []).filter((x) => x.identifier === pkg.name)) {
  if (p.version !== pkg.version) wrong.push(`server.json's npm package says ${p.version}`)
}
if (pkg.mcpName !== server.name) wrong.push(`package.json's mcpName is ${pkg.mcpName} and server.json's name is ${server.name}`)
if (wrong.length) {
  console.error(`package.json says ${pkg.version}, but ${wrong.join(', and ')}.`)
  process.exit(1)
}
// Each runtime dependency is named as one exact version. A range lets the package run on whatever copy the project that
// installs it already holds: 1.1.0 allowed any zod from 4.2.0, and beside a zod held at 4.4.3 its tool list stopped
// naming two required inputs. With one exact version the package runs everywhere on the versions its checks ran on.
const ranges = Object.entries(pkg.dependencies ?? {}).filter(([, version]) => !/^\d+\.\d+\.\d+$/.test(version))
if (ranges.length) {
  console.error(`package.json must name one exact version of each dependency, and it says ${ranges.map(([name, version]) => `${name} ${version}`).join(' and ')}.`)
  process.exit(1)
}
console.log(`${pkg.name} ${pkg.version} and ${server.name} agree, and each dependency is one exact version.`)
