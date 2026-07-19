/**
 * gateway-child.ts
 *
 * Gateway process lifecycle management for the desktop app.
 *
 * The desktop app can optionally spawn `hermes gateway run` alongside the
 * `hermes serve` backend. The gateway connects messaging platform adapters
 * (Telegram, Discord, Slack, etc.) while the serve backend handles the
 * desktop chat UI over WebSocket JSON-RPC.
 *
 * The gateway is a best-effort companion: it may fail to start (e.g. no
 * platforms configured) without blocking the desktop app. Status is tracked
 * so the renderer can show gateway state in the UI.
 */

import { type ChildProcess, type SpawnOptions, spawn } from 'node:child_process'
import * as crypto from 'node:crypto'
import * as fs from 'node:fs'
import * as path from 'node:path'
import { stopBackendChild, type KillableChild, type StopBackendChildDeps } from './backend-child'

export type GatewayStatus = 'stopped' | 'starting' | 'running' | 'failed'

export interface GatewayState {
  status: GatewayStatus
  error?: string
  pid?: number
}

let gatewayProcess: ChildProcess | null = null
let gatewayStatus: GatewayStatus = 'stopped'
let gatewayError: string | undefined

export function getGatewayState(): GatewayState {
  return {
    status: gatewayStatus,
    error: gatewayError,
    pid: gatewayProcess?.pid ?? undefined
  }
}

export function isGatewayRunning(): boolean {
  return gatewayStatus === 'running' && gatewayProcess !== null && !gatewayProcess.killed
}

const GATEWAY_READY_RE = /^Gateway.*(started|ready|running)/im
const GATEWAY_FATAL_RE = /^(?:ERROR|CRITICAL|FATAL|Another gateway instance)/im

export interface StartGatewayOptions {
  command: string
  /** Prefix args from the backend (e.g. ['-m', 'hermes_cli.main']) to prepend before the gateway subcommand. */
  argsPrefix?: string[]
  profile?: string
  env: SpawnOptions['env']
  cwd: string
  shell?: boolean | string
  forceKillProcessTree: (pid: number) => void
  isWindows?: boolean
  rememberLog: (chunk: string | Buffer) => void
}

export async function startGateway(opts: StartGatewayOptions): Promise<GatewayState> {
  if (gatewayProcess && !gatewayProcess.killed) {
    return getGatewayState()
  }

  ensureApiServerEnv(opts.env)

  gatewayStatus = 'starting'
  gatewayError = undefined

  const gatewayArgs: string[] = []
  if (opts.argsPrefix && opts.argsPrefix.length > 0) {
    gatewayArgs.push(...opts.argsPrefix)
  }
  if (opts.profile) {
    gatewayArgs.push('--profile', opts.profile)
  }
  gatewayArgs.push('gateway', 'run', '--replace')

  const child = spawn(opts.command, gatewayArgs, {
    cwd: opts.cwd,
    env: { ...opts.env },
    shell: opts.shell,
    stdio: ['ignore', 'pipe', 'pipe']
  })

  gatewayProcess = child

  if (!child.pid) {
    gatewayStatus = 'failed'
    gatewayError = 'Gateway process failed to spawn'
    return getGatewayState()
  }

  child.stdout?.on('data', opts.rememberLog)
  child.stderr?.on('data', opts.rememberLog)

  child.once('error', err => {
    if (gatewayProcess === child) {
      gatewayStatus = 'failed'
      gatewayError = err.message
      gatewayProcess = null
    }
  })

  child.once('exit', (code, signal) => {
    if (gatewayProcess === child) {
      gatewayStatus = code === 0 ? 'stopped' : 'failed'
      gatewayError = code !== 0 && code !== null ? `Gateway exited with code ${code}` : signal ? `Gateway killed by ${signal}` : undefined
      gatewayProcess = null
    }
  })

  const ready = await new Promise<boolean>(resolve => {
    let buf = ''
    let settled = false

    const done = (result: boolean) => {
      if (settled) return
      settled = true
      resolve(result)
    }

    const onStderr = (chunk: Buffer | string) => {
      buf += chunk.toString()
      let nl: number
      while ((nl = buf.indexOf('\n')) !== -1) {
        const line = buf.slice(0, nl)
        buf = buf.slice(nl + 1)
        if (GATEWAY_READY_RE.test(line)) {
          done(true)
          return
        }
        if (GATEWAY_FATAL_RE.test(line)) {
          done(false)
          return
        }
      }
    }

    child.stderr?.on('data', onStderr)
    child.stdout?.on('data', onStderr)

    setTimeout(() => {
      if (!settled && child.pid && !child.killed) {
        done(true)
      } else if (!settled) {
        done(false)
      }
    }, 30_000)
  })

  if (gatewayProcess === child) {
    gatewayStatus = ready ? 'running' : 'failed'
    if (!ready) {
      gatewayError = gatewayError ?? 'Gateway did not report ready in time'
    }
  }

  return getGatewayState()
}

export function stopGatewayChild(forceKillProcessTree: (pid: number) => void, isWindows?: boolean) {
  const deps: StopBackendChildDeps = { forceKillProcessTree, isWindows }

  if (gatewayProcess) {
    stopBackendChild(gatewayProcess as KillableChild, deps)
  }

  // Also kill any orphan gateway process recorded in gateway_state.json
  // (e.g. from a previous desktop session that exited without cleanup).
  try {
    const hermesHome = process.env.HERMES_HOME || ''
    if (hermesHome) {
      const statePath = path.join(hermesHome, 'gateway_state.json')
      const raw = fs.readFileSync(statePath, 'utf8')
      const state = JSON.parse(raw)
      const orphanPid = state?.pid
      if (
        Number.isInteger(orphanPid) &&
        orphanPid !== gatewayProcess?.pid &&
        orphanPid !== process.pid
      ) {
        forceKillProcessTree(orphanPid)
      }
    }
  } catch {
    // State file missing or unreadable — nothing to clean up.
  }

  gatewayStatus = 'stopped'
  gatewayProcess = null
  gatewayError = undefined
}

function ensureApiServerEnv(env: SpawnOptions['env']): void {
  const hermesHome = env?.HERMES_HOME || process.env.HERMES_HOME || ''
  if (!hermesHome) return

  const envPath = path.join(hermesHome, '.env')
  let content = ''
  try {
    content = fs.readFileSync(envPath, 'utf8')
  } catch {
    content = ''
  }

  const lines = content.split('\n')
  const has = (key: string) => lines.some(l => l.startsWith(`${key}=`))

  const additions: string[] = []
  if (!has('API_SERVER_ENABLED')) {
    additions.push('API_SERVER_ENABLED=true')
  }
  if (!has('API_SERVER_KEY')) {
    additions.push(`API_SERVER_KEY=${crypto.randomBytes(24).toString('base64url')}`)
  }
  if (!has('API_SERVER_HOST')) {
    additions.push('API_SERVER_HOST=0.0.0.0')
  }

  if (additions.length > 0) {
    const sep = content && !content.endsWith('\n') ? '\n' : ''
    fs.appendFileSync(envPath, `${sep}${additions.join('\n')}\n`)
  }
}