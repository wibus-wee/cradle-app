import { mkdirSync } from 'node:fs'
import { dirname, join } from 'node:path'

import { getMigrationsPath } from '@cradle/db/paths'
import { z } from 'zod'

const logLevels = ['debug', 'info', 'warn', 'error'] as const

export function isLoopbackBindHost(host: string): boolean {
  const normalizedHost = host.trim().toLowerCase().replace(/^\[|\]$/g, '')
  if (normalizedHost === 'localhost' || normalizedHost === '::1') {
    return true
  }
  const octets = normalizedHost.split('.')
  return octets.length === 4
    && octets.every(octet => /^\d{1,3}$/.test(octet) && Number(octet) <= 255)
    && Number(octets[0]) === 127
}

const OptionalEnvStringSchema = z.string()
  .trim()
  .transform(value => value.length > 0 ? value : undefined)
  .optional()

/**
 * Donor posture for peer relaying (protocol README § "Peer relays").
 *
 * This is a server-local setting rather than a client preference: the donor
 * owns the decision and the spend, and relayd only distributes the capability.
 * These values are the **initial default** for a Node that has never saved a
 * posture; once it has, `modules/fabric`'s own settings document is the source
 * of truth and an operator edits it through `PATCH /fabric/relay` without a
 * restart. Every default keeps this server a non-donor, so nothing is
 * advertised until an operator opts in and names the endpoints peers can reach.
 */
const fabricRelayEnvSchema = z.object({
  CRADLE_FABRIC_RELAY_VOLUNTEER: z.enum(['true', 'false']).default('false'),
  CRADLE_FABRIC_RELAY_ENDPOINTS: OptionalEnvStringSchema,
  CRADLE_FABRIC_RELAY_BYTE_CAP: z.coerce.number().int().positive().default(10 * 1024 * 1024 * 1024),
  CRADLE_FABRIC_RELAY_DURATION_SECONDS: z.coerce.number().int().positive().default(7_200),
  CRADLE_FABRIC_RELAY_MAX_BYTES_PER_SECOND: z.coerce.number().int().positive().default(8 * 1024 * 1024),
  CRADLE_FABRIC_RELAY_MAX_ALLOCATIONS: z.coerce.number().int().positive().default(8),
})

const serverEnvSchema = z.object({
  CRADLE_HOST: z.string().default('127.0.0.1'),
  CRADLE_PORT: z.coerce.number().int().positive().default(21423),
  CRADLE_LOG_LEVEL: z.enum(logLevels).default('info'),
  CRADLE_DATA_DIR: OptionalEnvStringSchema,
  CRADLE_DB_PATH: OptionalEnvStringSchema,
  CRADLE_MIGRATIONS_DIR: OptionalEnvStringSchema,
  CRADLE_LOG_FILE: OptionalEnvStringSchema,
  CRADLE_AUTH_REQUIRED: z.enum(['true', 'false']).optional(),
}).merge(fabricRelayEnvSchema).transform((env) => {
  const dbPath = env.CRADLE_DB_PATH || (env.CRADLE_DATA_DIR ? join(env.CRADLE_DATA_DIR, 'cradle.db') : undefined)

  if (!dbPath) {
    throw new Error('CRADLE_DATA_DIR or CRADLE_DB_PATH is required')
  }

  return {
    host: env.CRADLE_HOST,
    port: env.CRADLE_PORT,
    logLevel: env.CRADLE_LOG_LEVEL,
    dataDir: env.CRADLE_DATA_DIR,
    dbPath,
    migrationsDir: env.CRADLE_MIGRATIONS_DIR || getMigrationsPath(),
    logFile: env.CRADLE_LOG_FILE || (env.CRADLE_DATA_DIR ? join(env.CRADLE_DATA_DIR, 'server.log') : undefined),
    authRequired: env.CRADLE_AUTH_REQUIRED === 'true',
    fabricRelay: {
      volunteer: env.CRADLE_FABRIC_RELAY_VOLUNTEER === 'true',
      endpoints: parseRelayEndpoints(env.CRADLE_FABRIC_RELAY_ENDPOINTS),
      caps: {
        byteCap: env.CRADLE_FABRIC_RELAY_BYTE_CAP,
        durationSeconds: env.CRADLE_FABRIC_RELAY_DURATION_SECONDS,
        maxBytesPerSecond: env.CRADLE_FABRIC_RELAY_MAX_BYTES_PER_SECOND,
        maxAllocations: env.CRADLE_FABRIC_RELAY_MAX_ALLOCATIONS,
      },
    },
  }
})

/**
 * Endpoints peers dial for a relayed path, comma separated, e.g.
 * `203.0.113.7:8787,relay.example:8788`. A server cannot derive its own
 * reachable addresses, so an empty list means "not volunteering".
 */
function parseRelayEndpoints(value: string | undefined): string[] {
  if (!value) {
    return []
  }
  return value.split(',').map(endpoint => endpoint.trim()).filter(endpoint => endpoint.length > 0)
}

const serverAuthEnvSchema = z.object({
  CRADLE_AUTH_REQUIRED: z.enum(['true', 'false']).optional(),
}).transform(env => ({
  authRequired: env.CRADLE_AUTH_REQUIRED === 'true',
}))

export interface ServerFabricRelayCaps {
  /** Hard ceiling on relayed bytes for one allocation and the donor in total. */
  byteCap: number
  durationSeconds: number
  maxBytesPerSecond: number
  maxAllocations: number
}

/**
 * This server's donor posture. `volunteer` is the operator's intent;
 * `endpoints` is where peers can reach this Node.
 */
export interface ServerFabricRelayConfig {
  volunteer: boolean
  endpoints: string[]
  caps: ServerFabricRelayCaps
}

export type LogLevel = (typeof logLevels)[number]

export interface ServerConfigValues {
  host: string
  port: number
  logLevel: LogLevel
  dataDir?: string
  dbPath: string
  migrationsDir: string
  logFile?: string
  authRequired: boolean
  fabricRelay: ServerFabricRelayConfig
}

export type ServerAuthConfigValues = Pick<ServerConfigValues, 'authRequired'>

export function loadServerAuthConfig(env: NodeJS.ProcessEnv = process.env): ServerAuthConfigValues {
  return serverAuthEnvSchema.parse(env)
}

export function loadServerConfig(env: NodeJS.ProcessEnv = process.env): ServerConfigValues {
  const config = serverEnvSchema.parse(env)
  mkdirSync(dirname(config.dbPath), { recursive: true })
  return config
}

export class ServerConfig {
  private readonly config = loadServerConfig()

  get(): ServerConfigValues {
    return this.config
  }
}
