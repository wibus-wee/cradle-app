import { randomUUID } from 'node:crypto'
import { hostname, platform } from 'node:os'

import type { FabricMembership } from '@cradle/db'
import { fabricMembership } from '@cradle/db'
import { asc, eq } from 'drizzle-orm'

import { AppError } from '../../errors/app-error'
import { currentUnixSeconds } from '../../helpers/time'
import { db } from '../../infra'
import { readProcessTreeResourceUsage } from '../../infra/process-resources'
import { readSecret, removeSecret, upsertSecret } from '../secrets/service'
import { FabricDirectoryClient } from './directory-client'
import type {
  FabricJoinRequest,
  FabricNodeGrant,
  FabricScope,
  MembershipCertificate,
  NodeSummary,
  PeerRelayAllocation,
  RelayAuthorityKey,
  RelayCapacity,
} from './protocol'
import {
  assertFabricCertificate,
  fabricAuthHeaders,
  generateFabricEncryptionKeyPair,
  generateFabricSigningKeyPair,
  ownerProofHeaders,
  randomFabricSecret,
  signFabricCertificate,
  signFabricCreateRequest,
  signFabricJoinRequest,
} from './protocol'
import type { FabricRelayAccounting } from './relay-accounting'
import { clearRelayAccounting, readRelayAccounting } from './relay-accounting'
import type { FabricRelayCapsDocument, FabricRelaySettingsDocument } from './relay-settings'
import { readRelaySettings, relaySettingsDocumentSchema, writeRelaySettings } from './relay-settings'

interface StoredCertificates {
  node: MembershipCertificate
  controller?: MembershipCertificate
}

interface StoredPendingEnrollment {
  requestId?: string
  deliverySecret?: string
  expiresAt?: string
}

export interface FabricMembershipView {
  fabricId: string
  relayUrl: string
  localNodeId: string
  role: string
  ownerPubkey: string
  nodeCertificate: MembershipCertificate
  controllerCertificate?: MembershipCertificate
  createdAt: number
  updatedAt: number
}

type FabricMembershipSecretRefs = Pick<FabricMembership, 'ownerKeySecretId' | 'identityKeySecretId' | 'encryptionKeySecretId'>

export interface FabricNodeInvitation {
  version: 1
  relayUrl: string
  fabricId: string
  requestId: string
  deliverySecret: string
  expiresAt: string
}

export interface PendingFabricEnrollmentView {
  version: 1
  relayUrl: string
  fabricId: string
  requestId: string
  deliverySecret: string
  expiresAt: string | null
  createdAt: number
}

export interface PendingFabricNodeRequestView {
  requestId: string
  displayName: string
  platform: string
  version: string
  capabilities: string[]
  requestedAt: string
  expiresAt: string
}

export interface PendingFabricControllerRequestView extends PendingFabricNodeRequestView {
  subjectId: string
  identityPubkey: string
  encryptionPubkey: string
}

export interface FabricControllerGrantInput {
  nodeId: string
  scopes: FabricScope[]
}

type FabricMembershipChangedListener = () => void

const fabricMembershipChangedListeners = new Set<FabricMembershipChangedListener>()

/**
 * How long one relayd allocation key may be reused before it is fetched again.
 *
 * relayd mints the key at startup, so a bounded cache removes a directory
 * round-trip from every donor start without hiding a rotation for more than
 * this window. `fetchRelayKey({ refresh: true })` bypasses it.
 */
const RELAY_AUTHORITY_KEY_TTL_MS = 5 * 60_000

interface CachedRelayAuthorityKey {
  key: RelayAuthorityKey
  fetchedAtMs: number
}

/** Keyed by Relay URL: one Cradle Server talks to exactly one Relay at a time. */
const relayAuthorityKeyCache = new Map<string, CachedRelayAuthorityKey>()

/** Register runtime owners that need to react to a membership becoming usable. */
export function registerFabricMembershipChangedListener(
  listener: FabricMembershipChangedListener,
): () => void {
  fabricMembershipChangedListeners.add(listener)
  return () => fabricMembershipChangedListeners.delete(listener)
}

function notifyFabricMembershipChanged(): void {
  // Membership changes can point this Server at a different Relay, whose
  // allocation key is a different key entirely.
  relayAuthorityKeyCache.clear()
  for (const listener of fabricMembershipChangedListeners) {
    listener()
  }
}

function localNodeDisplayName(input?: string): string {
  return input?.trim() || process.env.CRADLE_FABRIC_NODE_NAME?.trim() || hostname()
}

export interface CreateFabricInput {
  relayUrl: string
  displayName?: string
  platform?: string
  version?: string
  capabilities?: string[]
}

export function getFabricMembership(): FabricMembershipView | null {
  const row = db().select().from(fabricMembership).orderBy(asc(fabricMembership.createdAt)).get()
  return row && row.role !== 'pending-node' ? toView(row) : null
}

/** Update this Server's local Relay bootstrap address without changing Fabric identity. */
export function updateFabricRelayUrl(input: { relayUrl: string }): FabricMembershipView {
  const membership = getFabricMembership()
  if (!membership) {
    throw new AppError({ code: 'fabric_membership_required', status: 409, message: 'This Cradle Server has not joined a Fabric yet.' })
  }
  const relayUrl = normalizeRelayUrl(input.relayUrl)
  const updated = db().update(fabricMembership).set({
    relayUrl,
    updatedAt: currentUnixSeconds(),
  }).where(eq(fabricMembership.fabricId, membership.fabricId)).returning().get()
  if (!updated) {
    throw new AppError({ code: 'fabric_membership_invalid', status: 500, message: 'Fabric membership disappeared while updating its Relay URL.' })
  }
  notifyFabricMembershipChanged()
  return toView(updated)
}

/**
 * Return the Relay endpoint selected by Cradle Desktop. Standalone servers
 * intentionally have no implicit relay.
 */
export function getManagedRelay(): { relayUrl: string, accessMode: 'local' | 'network' | 'external' } | null {
  const relayUrl = process.env.CRADLE_RELAYD_PUBLIC_URL?.trim()
  if (!relayUrl) {
    return null
  }
  const accessMode = process.env.CRADLE_RELAYD_ACCESS_MODE === 'external'
    ? 'external'
    : process.env.CRADLE_RELAYD_ACCESS_MODE === 'network' ? 'network' : 'local'
  return { relayUrl, accessMode }
}

export interface ManagedRelayResources {
  source: 'managed' | 'external' | 'unavailable'
  running: boolean
  pid: number | null
  rssMB: number | null
  cpuPercent: number | null
  descendantCount: number | null
}

/** Read the local process tree only; an external Relay is not part of this host's resource total. */
export function getManagedRelayResources(): ManagedRelayResources {
  if (process.env.CRADLE_RELAYD_ACCESS_MODE === 'external') {
    return {
      source: 'external',
      running: false,
      pid: null,
      rssMB: null,
      cpuPercent: null,
      descendantCount: null,
    }
  }

  const pid = Number.parseInt(process.env.CRADLE_RELAYD_PID ?? '', 10)
  if (!Number.isInteger(pid) || pid <= 0) {
    return {
      source: 'unavailable',
      running: false,
      pid: null,
      rssMB: null,
      cpuPercent: null,
      descendantCount: null,
    }
  }

  const usage = readProcessTreeResourceUsage(pid)
  return {
    source: 'managed',
    running: usage !== null,
    pid,
    rssMB: usage?.rssMB ?? null,
    cpuPercent: usage?.cpuPercent ?? null,
    descendantCount: usage?.descendantCount ?? null,
  }
}

export function hasPendingNodeEnrollment(): boolean {
  return db().select({ role: fabricMembership.role }).from(fabricMembership).orderBy(asc(fabricMembership.createdAt)).get()?.role === 'pending-node'
}

export function getPendingNodeEnrollment(): PendingFabricEnrollmentView | null {
  const row = db().select().from(fabricMembership).orderBy(asc(fabricMembership.createdAt)).get()
  if (!row || row.role !== 'pending-node') {
    return null
  }
  const pending = parsePendingEnrollment(row.certificateJson)
  return {
    version: 1,
    relayUrl: row.relayUrl,
    fabricId: row.fabricId,
    requestId: pending.requestId,
    deliverySecret: pending.deliverySecret,
    expiresAt: pending.expiresAt ?? null,
    createdAt: row.createdAt,
  }
}

export function cancelPendingNodeEnrollment(): void {
  const row = db().select().from(fabricMembership).orderBy(asc(fabricMembership.createdAt)).get()
  if (!row) {
    return
  }
  if (row.role !== 'pending-node') {
    throw new AppError({ code: 'fabric_enrollment_not_pending', status: 409, message: 'This Cradle Server already has an active Fabric membership.' })
  }
  db().delete(fabricMembership).where(eq(fabricMembership.fabricId, row.fabricId)).run()
  removeSecret(row.identityKeySecretId)
  removeSecret(row.encryptionKeySecretId)
  notifyFabricMembershipChanged()
}

export function leaveFabric(): void {
  const row = db().select().from(fabricMembership).orderBy(asc(fabricMembership.createdAt)).get()
  if (!row) {
    return
  }
  if (row.role === 'owner') {
    throw new AppError({ code: 'fabric_owner_cannot_leave', status: 409, message: 'The Fabric owner cannot leave its own Fabric.' })
  }
  db().delete(fabricMembership).where(eq(fabricMembership.fabricId, row.fabricId)).run()
  removeSecret(row.identityKeySecretId)
  removeSecret(row.encryptionKeySecretId)
  if (row.ownerKeySecretId) {
    removeSecret(row.ownerKeySecretId)
  }
  notifyFabricMembershipChanged()
}

function hasStoredFabricMembership(): boolean {
  return db().select({ fabricId: fabricMembership.fabricId }).from(fabricMembership).limit(1).get() !== undefined
}

export function requireFabricMembershipSecretRefs(): FabricMembershipSecretRefs {
  const row = db()
    .select({
      ownerKeySecretId: fabricMembership.ownerKeySecretId,
      identityKeySecretId: fabricMembership.identityKeySecretId,
      encryptionKeySecretId: fabricMembership.encryptionKeySecretId,
    })
    .from(fabricMembership)
    .orderBy(asc(fabricMembership.createdAt))
    .get()
  if (!row) {
    throw new AppError({ code: 'fabric_membership_required', status: 409, message: 'This Cradle Server has not joined a Fabric yet.' })
  }
  return row
}

export async function createFabric(input: CreateFabricInput): Promise<FabricMembershipView> {
  if (hasStoredFabricMembership()) {
    throw new AppError({ code: 'fabric_already_configured', status: 409, message: 'This Cradle Server already belongs to a Fabric.' })
  }
  const relayUrl = normalizeRelayUrl(input.relayUrl)
  const owner = generateFabricSigningKeyPair()
  const identity = generateFabricSigningKeyPair()
  const encryption = generateFabricEncryptionKeyPair()
  const nodeId = `node_${randomUUID()}`
  const ownerKeySecretId = `fabric-owner-${randomUUID()}`
  const identityKeySecretId = `fabric-identity-${randomUUID()}`
  const encryptionKeySecretId = `fabric-encryption-${randomUUID()}`
  const directory = new FabricDirectoryClient(relayUrl)

  const created = await directory.createFabric(signFabricCreateRequest(owner.privateKeyBase64))
  const nodeCertificate = signFabricCertificate(owner.privateKeyBase64, {
    fabricId: created.fabric.fabricId,
    subjectKind: 'node',
subjectId: nodeId,
    identityPubkey: identity.publicKeyBase64,
encryptionPubkey: encryption.publicKeyBase64,
    scopes: ['admin'],
  })
  const controllerCertificate = signFabricCertificate(owner.privateKeyBase64, {
    fabricId: created.fabric.fabricId,
    subjectKind: 'controller',
    subjectId: nodeId,
    identityPubkey: identity.publicKeyBase64,
encryptionPubkey: encryption.publicKeyBase64,
    scopes: ['admin', 'approve', 'control', 'view'],
  })
  const deliverySecret = randomFabricSecret()
  const joinRequest = signFabricJoinRequest({
    fabricId: created.fabric.fabricId,
subjectId: nodeId,
identityPrivateKeyBase64: identity.privateKeyBase64,
    encryptionPubkey: encryption.publicKeyBase64,
displayName: localNodeDisplayName(input.displayName),
    platform: input.platform ?? platform(),
version: input.version ?? 'cradle-server',
    capabilities: input.capabilities ?? ['chat', 'workspace', 'terminal'],
deliverySecret,
  })
  const join = await directory.createJoinRequest(joinRequest)
  await directory.approveNodeJoinRequest(join.requestId, nodeCertificate, controllerCertificate, ownerProofHeaders(owner.privateKeyBase64, 'POST', `/v1/join-requests/${join.requestId}/approve`))

  upsertSecret({ id: ownerKeySecretId, kind: 'system-fabric-owner-key', label: 'Cradle Fabric owner key', secret: owner.privateKeyBase64 })
  upsertSecret({ id: identityKeySecretId, kind: 'system-fabric-identity-key', label: 'Cradle Fabric identity key', secret: identity.privateKeyBase64 })
  upsertSecret({ id: encryptionKeySecretId, kind: 'system-fabric-encryption-key', label: 'Cradle Fabric encryption key', secret: encryption.privateKeyBase64 })
  const now = currentUnixSeconds()
  const row = db().insert(fabricMembership).values({
    fabricId: created.fabric.fabricId,
relayUrl,
localNodeId: nodeId,
role: 'owner',
ownerKeySecretId,
    identityKeySecretId,
encryptionKeySecretId,
certificateJson: JSON.stringify({ node: nodeCertificate, controller: controllerCertificate }),
    createdAt: now,
    updatedAt: now,
  }).returning().get()
  notifyFabricMembershipChanged()
  return toView(row)
}

/**
 * Begin enrollment on this Node. The returned object is safe to encode as a
 * QR code; its delivery secret is short-lived and never stored by relayd.
 */
export async function createNodeInvitation(input: CreateFabricInput & { fabricId: string }): Promise<FabricNodeInvitation> {
  if (hasStoredFabricMembership()) {
    throw new AppError({ code: 'fabric_already_configured', status: 409, message: 'This Cradle Server already belongs to a Fabric.' })
  }
  const relayUrl = normalizeRelayUrl(input.relayUrl)
  const identity = generateFabricSigningKeyPair()
  const encryption = generateFabricEncryptionKeyPair()
  const nodeId = `node_${randomUUID()}`
  const deliverySecret = randomFabricSecret()
  const request = signFabricJoinRequest({
    fabricId: input.fabricId,
subjectId: nodeId,
identityPrivateKeyBase64: identity.privateKeyBase64,
    encryptionPubkey: encryption.publicKeyBase64,
displayName: localNodeDisplayName(input.displayName),
    platform: input.platform ?? platform(),
version: input.version ?? 'cradle-server',
    capabilities: input.capabilities ?? ['chat', 'workspace', 'terminal'],
deliverySecret,
  })
  const created = await new FabricDirectoryClient(relayUrl).createJoinRequest(request)
  const identityKeySecretId = `fabric-identity-${randomUUID()}`
  const encryptionKeySecretId = `fabric-encryption-${randomUUID()}`
  upsertSecret({ id: identityKeySecretId, kind: 'system-fabric-identity-key', label: 'Cradle Fabric identity key', secret: identity.privateKeyBase64 })
  upsertSecret({ id: encryptionKeySecretId, kind: 'system-fabric-encryption-key', label: 'Cradle Fabric encryption key', secret: encryption.privateKeyBase64 })
  const now = currentUnixSeconds()
  db().insert(fabricMembership).values({
    fabricId: input.fabricId,
relayUrl,
localNodeId: nodeId,
role: 'pending-node',
ownerKeySecretId: null,
    identityKeySecretId,
encryptionKeySecretId,
certificateJson: JSON.stringify({ requestId: created.requestId, deliverySecret, expiresAt: created.expiresAt }),
createdAt: now,
updatedAt: now,
  }).run()
  return { version: 1, relayUrl, fabricId: input.fabricId, requestId: created.requestId, deliverySecret, expiresAt: created.expiresAt }
}

/** Complete a pending Node enrollment after the owner has approved it. */
export async function completeNodeEnrollment(): Promise<FabricMembershipView | null> {
  const row = db().select().from(fabricMembership).orderBy(asc(fabricMembership.createdAt)).get()
  if (!row || row.role !== 'pending-node') {
    return row ? toView(row) : null
  }
  const pending = parsePendingEnrollment(row.certificateJson)
  const result = await new FabricDirectoryClient(row.relayUrl).readJoinRequest(pending.requestId, pending.deliverySecret)
  if (result.status === 'pending') {
    return null
  }
  if (result.status === 'rejected') {
    cancelPendingNodeEnrollment()
    return null
  }
  if (!result.nodeCertificate || !result.controllerCertificate) {
    throw new AppError({ code: 'fabric_membership_invalid', status: 502, message: 'Fabric relay returned an incomplete membership approval.' })
  }
  if (result.nodeCertificate.fabricId !== row.fabricId || result.nodeCertificate.subjectKind !== 'node' || result.nodeCertificate.subjectId !== row.localNodeId) {
    throw new AppError({ code: 'fabric_membership_invalid', status: 502, message: 'Fabric relay returned a mismatched Node certificate.' })
  }
  if (result.controllerCertificate.fabricId !== row.fabricId || result.controllerCertificate.subjectKind !== 'controller' || result.controllerCertificate.subjectId !== row.localNodeId) {
    throw new AppError({ code: 'fabric_membership_invalid', status: 502, message: 'Fabric relay returned a mismatched Controller certificate.' })
  }
  const updated = db().update(fabricMembership).set({
    role: 'node',
    certificateJson: JSON.stringify({ node: result.nodeCertificate, controller: result.controllerCertificate }),
    updatedAt: currentUnixSeconds(),
  }).where(eq(fabricMembership.fabricId, row.fabricId)).returning().get()
  if (!updated) {
    throw new AppError({ code: 'fabric_membership_invalid', status: 500, message: 'Fabric membership disappeared during enrollment.' })
  }
  notifyFabricMembershipChanged()
  return toView(updated)
}

export async function approveNodeInvitation(invitation: FabricNodeInvitation): Promise<NodeSummary> {
  const membership = requireFabricMembership()
  requireOwnerKey()
  if (invitation.fabricId !== membership.fabricId || invitation.relayUrl !== membership.relayUrl) {
    throw new AppError({ code: 'fabric_invitation_wrong_fabric', status: 409, message: 'This Node invitation belongs to a different Fabric.' })
  }
  const directory = new FabricDirectoryClient(membership.relayUrl)
  const pending = await directory.readJoinRequest(invitation.requestId, invitation.deliverySecret)
  if (pending.status === 'approved') {
    throw new AppError({ code: 'fabric_invitation_already_approved', status: 409, message: 'This Node invitation has already been approved.' })
  }
  if (pending.status === 'rejected') {
    throw new AppError({ code: 'fabric_invitation_rejected', status: 409, message: 'This Node invitation was rejected.' })
  }
  if (pending.request.subjectKind !== 'node') {
    throw new AppError({ code: 'fabric_invitation_subject_invalid', status: 409, message: 'This invitation belongs to a Controller, not a Node.' })
  }
  return await approveJoinRequest(pending.request)
}

export async function listPendingNodeRequests(): Promise<PendingFabricNodeRequestView[]> {
  const membership = requireFabricMembership()
  const ownerPrivateKey = requireOwnerKey()
  const path = `/v1/fabrics/${membership.fabricId}/join-requests`
  const requests = await new FabricDirectoryClient(membership.relayUrl).listJoinRequests(
    membership.fabricId,
    ownerProofHeaders(ownerPrivateKey, 'GET', path),
  )
  return requests.filter(request => request.subjectKind === 'node').map(request => ({
    requestId: request.requestId,
    displayName: request.displayName,
    platform: request.platform,
    version: request.version,
    capabilities: request.capabilities,
    requestedAt: new Date(request.issuedAt * 1000).toISOString(),
    expiresAt: new Date(request.expiresAt * 1000).toISOString(),
  }))
}

export async function approvePendingNodeRequest(requestId: string): Promise<NodeSummary> {
  const membership = requireFabricMembership()
  const ownerPrivateKey = requireOwnerKey()
  const path = `/v1/fabrics/${membership.fabricId}/join-requests`
  const requests = await new FabricDirectoryClient(membership.relayUrl).listJoinRequests(
    membership.fabricId,
    ownerProofHeaders(ownerPrivateKey, 'GET', path),
  )
  const request = requests.find(candidate => candidate.requestId === requestId && candidate.subjectKind === 'node')
  if (!request) {
    throw new AppError({ code: 'fabric_join_request_not_found', status: 404, message: 'This Fabric join request is no longer pending.' })
  }
  return await approveJoinRequest(request)
}

export async function listPendingControllerRequests(): Promise<PendingFabricControllerRequestView[]> {
  const membership = requireFabricMembership()
  const ownerPrivateKey = requireOwnerKey()
  const path = `/v1/fabrics/${membership.fabricId}/join-requests`
  const requests = await new FabricDirectoryClient(membership.relayUrl).listJoinRequests(
    membership.fabricId,
    ownerProofHeaders(ownerPrivateKey, 'GET', path),
  )
  return requests.filter(request => request.subjectKind === 'controller').map(request => ({
    requestId: request.requestId,
    subjectId: request.subjectId,
    identityPubkey: request.identityPubkey,
    encryptionPubkey: request.encryptionPubkey,
    displayName: request.displayName,
    platform: request.platform,
    version: request.version,
    capabilities: request.capabilities,
    requestedAt: new Date(request.issuedAt * 1000).toISOString(),
    expiresAt: new Date(request.expiresAt * 1000).toISOString(),
  }))
}

export async function approvePendingControllerRequest(
  requestId: string,
  input: { grants: FabricControllerGrantInput[] },
): Promise<{ fabricId: string, controllerId: string }> {
  const membership = requireFabricMembership()
  const ownerPrivateKey = requireOwnerKey()
  const allowedScopes = new Set<FabricScope>(['view', 'control', 'approve'])
  const nodeIds = new Set<string>()
  const normalizedGrants = input.grants.map((grant) => {
    const scopes = [...new Set(grant.scopes)].sort()
    if (nodeIds.has(grant.nodeId)) {
      throw new AppError({ code: 'fabric_controller_grants_invalid', status: 400, message: 'Controller enrollment accepts one grant selection per Node.' })
    }
    if (scopes.length === 0 || scopes.some(scope => !allowedScopes.has(scope))) {
      throw new AppError({ code: 'fabric_controller_scopes_invalid', status: 400, message: 'Controller enrollment requires view, control, or approve scopes.' })
    }
    nodeIds.add(grant.nodeId)
    return { nodeId: grant.nodeId, scopes }
  })
  if (!normalizedGrants.some(grant => grant.scopes.includes('control'))) {
    throw new AppError({ code: 'fabric_controller_control_required', status: 400, message: 'Controller enrollment requires control access to at least one Node.' })
  }
  const visibleNodeIds = new Set((await listNodes()).map(node => node.nodeId))
  const missingNodeId = normalizedGrants.find(grant => !visibleNodeIds.has(grant.nodeId))?.nodeId
  if (missingNodeId) {
    throw new AppError({ code: 'fabric_node_not_found', status: 404, message: `Node ${missingNodeId} is not visible to this Fabric owner.` })
  }
  const listPath = `/v1/fabrics/${membership.fabricId}/join-requests`
  const requests = await new FabricDirectoryClient(membership.relayUrl).listJoinRequests(
    membership.fabricId,
    ownerProofHeaders(ownerPrivateKey, 'GET', listPath),
  )
  const request = requests.find(candidate => candidate.requestId === requestId && candidate.subjectKind === 'controller')
  if (!request) {
    throw new AppError({ code: 'fabric_join_request_not_found', status: 404, message: 'This Controller enrollment request is no longer pending.' })
  }
  const certificateScopes = [...new Set(normalizedGrants.flatMap(grant => grant.scopes))].sort()
  const certificate = signFabricCertificate(ownerPrivateKey, {
    fabricId: membership.fabricId,
    subjectKind: 'controller',
    subjectId: request.subjectId,
    identityPubkey: request.identityPubkey,
    encryptionPubkey: request.encryptionPubkey,
    scopes: certificateScopes,
  })
  const grants: FabricNodeGrant[] = normalizedGrants.flatMap(grant => grant.scopes.map(scope => ({
    grantId: `grant_${randomUUID()}`,
    fabricId: membership.fabricId,
    controllerId: request.subjectId,
    nodeId: grant.nodeId,
    scope,
  })))
  const path = `/v1/join-requests/${request.requestId}/approve`
  return await new FabricDirectoryClient(membership.relayUrl).approveControllerJoinRequest(
    request.requestId,
    certificate,
    grants,
    ownerProofHeaders(ownerPrivateKey, 'POST', path),
  )
}

export async function rejectPendingNodeRequest(requestId: string): Promise<void> {
  const membership = requireFabricMembership()
  const ownerPrivateKey = requireOwnerKey()
  const path = `/v1/fabrics/${membership.fabricId}/join-requests/${requestId}`
  await new FabricDirectoryClient(membership.relayUrl).rejectJoinRequest(
    membership.fabricId,
    requestId,
    ownerProofHeaders(ownerPrivateKey, 'DELETE', path),
  )
}

/** Owner-side: reject a pending Controller enrollment request. */
export async function rejectPendingControllerRequest(requestId: string): Promise<void> {
  await rejectPendingNodeRequest(requestId)
}

async function approveJoinRequest(request: FabricJoinRequest): Promise<NodeSummary> {
  const membership = requireFabricMembership()
  const ownerPrivateKey = requireOwnerKey()
  if (request.fabricId !== membership.fabricId) {
    throw new AppError({ code: 'fabric_invitation_wrong_fabric', status: 409, message: 'This Node invitation belongs to a different Fabric.' })
  }
  if (request.subjectKind !== 'node') {
    throw new AppError({ code: 'fabric_invitation_subject_invalid', status: 409, message: 'Only Node join requests can use Node approval.' })
  }
  const nodeCertificate = signFabricCertificate(ownerPrivateKey, {
    fabricId: membership.fabricId,
subjectKind: 'node',
subjectId: request.subjectId,
    identityPubkey: request.identityPubkey,
encryptionPubkey: request.encryptionPubkey,
scopes: ['admin'],
  })
  const controllerCertificate = signFabricCertificate(ownerPrivateKey, {
    fabricId: membership.fabricId,
    subjectKind: 'controller',
    subjectId: request.subjectId,
    identityPubkey: request.identityPubkey,
    encryptionPubkey: request.encryptionPubkey,
    scopes: ['admin', 'approve', 'control', 'view'],
  })
  const directory = new FabricDirectoryClient(membership.relayUrl)
  return await directory.approveNodeJoinRequest(request.requestId, nodeCertificate, controllerCertificate, ownerProofHeaders(ownerPrivateKey, 'POST', `/v1/join-requests/${request.requestId}/approve`))
}

export async function listNodes(): Promise<NodeSummary[]> {
  const membership = requireFabricMembership()
  return await new FabricDirectoryClient(membership.relayUrl).listNodes(membership.fabricId, controllerHeaders(membership, 'GET', `/v1/fabrics/${membership.fabricId}/nodes`))
}

/**
 * Read one Node's last-known directory summary. Offline Nodes remain visible
 * because relayd persists Node records; presence is only a status field.
 */
export async function getNode(nodeId: string): Promise<NodeSummary> {
  const nodes = await listNodes()
  const node = nodes.find(candidate => candidate.nodeId === nodeId)
  if (!node) {
    throw new AppError({ code: 'fabric_node_not_found', status: 404, message: 'This Node is not visible to this Cradle Server Fabric membership.' })
  }
  return node
}

/** List every grant recorded for a Node, including revoked rows. Owner-only. */
export async function listNodeGrants(nodeId: string): Promise<FabricNodeGrant[]> {
  const membership = requireFabricMembership()
  const ownerPrivateKey = requireOwnerKey()
  const path = `/v1/nodes/${nodeId}/grants`
  return await new FabricDirectoryClient(membership.relayUrl).listNodeGrants(nodeId, ownerProofHeaders(ownerPrivateKey, 'GET', path))
}

/** Revoke one Controller grant. relayd closes matching live links immediately. */
export async function revokeNodeGrant(nodeId: string, grantId: string): Promise<void> {
  const membership = requireFabricMembership()
  const ownerPrivateKey = requireOwnerKey()
  const path = `/v1/nodes/${nodeId}/grants/${grantId}`
  await new FabricDirectoryClient(membership.relayUrl).revokeNodeGrant(nodeId, grantId, ownerProofHeaders(ownerPrivateKey, 'DELETE', path))
}

/** Permanently revoke a non-admin Controller identity and all of its grants. */
export async function revokeFabricController(controllerId: string): Promise<void> {
  const membership = requireFabricMembership()
  const ownerPrivateKey = requireOwnerKey()
  const path = `/v1/fabrics/${membership.fabricId}/controllers/${encodeURIComponent(controllerId)}`
  await new FabricDirectoryClient(membership.relayUrl).revokeController(
    membership.fabricId,
    controllerId,
    ownerProofHeaders(ownerPrivateKey, 'DELETE', path),
  )
}

/** Permanently remove a remote device and all of its Node/Controller access. */
export async function removeNode(nodeId: string): Promise<void> {
  const membership = requireFabricMembership()
  if (nodeId === membership.localNodeId) {
    throw new AppError({ code: 'fabric_local_node_cannot_be_removed', status: 409, message: 'The Fabric owner cannot remove this device from itself.' })
  }
  const ownerPrivateKey = requireOwnerKey()
  const path = `/v1/nodes/${nodeId}`
  await new FabricDirectoryClient(membership.relayUrl).removeNode(nodeId, ownerProofHeaders(ownerPrivateKey, 'DELETE', path))
}

export type FabricRelayCaps = FabricRelayCapsDocument

/** What this Node offers as a peer relay, in the shape relayd and the agent both need. */
export interface FabricRelayVolunteerConfig {
  enabled: boolean
  endpoints: string[]
  caps: FabricRelayCaps
}

/**
 * Read this Server's donor posture from its saved settings.
 *
 * Volunteering needs both the operator's intent and the endpoints peers dial:
 * a Node cannot discover its own reachable addresses, so a volunteer with no
 * endpoints has nothing to advertise and reports `enabled: false`. Caps are
 * reported either way so withdrawing capacity uses the same shape as offering
 * it.
 */
export function getRelayVolunteerConfig(): FabricRelayVolunteerConfig {
  const settings = readRelaySettings()
  return {
    enabled: settings.volunteer && settings.endpoints.length > 0,
    endpoints: [...settings.endpoints],
    caps: { ...settings.caps },
  }
}

/** What `GET /fabric/relay` answers: the saved posture plus what the donor reports. */
export interface FabricRelaySettingsView extends FabricRelaySettingsDocument {
  accounting: FabricRelayAccounting | null
}

/**
 * What `PATCH /fabric/relay` accepts. Every field is optional, and `caps`
 * merges into the saved caps so an operator changing one limit does not have to
 * restate the other three.
 */
export interface FabricRelaySettingsPatch {
  volunteer?: boolean
  endpoints?: string[]
  caps?: Partial<FabricRelayCaps>
}

/**
 * A runtime that can (re)publish this Node's donor posture.
 *
 * Registering instead of importing is what keeps the dependency pointing one
 * way: the Node connector already reads Fabric state, and the settings route
 * must reach the live agent pipe without this module learning about transports.
 */
type FabricRelaySettingsListener = () => void | Promise<void>

const relaySettingsListeners = new Set<FabricRelaySettingsListener>()

/** Register a donor runtime that re-publishes posture whenever settings change. */
export function registerRelaySettingsListener(listener: FabricRelaySettingsListener): () => void {
  relaySettingsListeners.add(listener)
  return () => relaySettingsListeners.delete(listener)
}

/**
 * Tell every registered donor runtime to re-read its posture.
 *
 * Applying is best-effort by contract: a Relay that refuses the capacity call
 * or an agent pipe that is down costs peer relaying only, and the next
 * reconnect republishes from the same saved settings. Failing the `PATCH`
 * instead would report a setting as unsaved that a restart would apply anyway.
 */
async function notifyRelaySettingsChanged(): Promise<void> {
  for (const listener of relaySettingsListeners) {
    try {
      await listener()
    }
    catch { /* Best-effort: see above. */ }
  }
}

/** The saved donor posture and the latest accounting the donor reported. */
export function getRelaySettings(): FabricRelaySettingsView {
  const settings = readRelaySettings()
  return { ...settings, caps: { ...settings.caps }, accounting: readRelayAccounting() }
}

/**
 * Save a donor posture and apply it to the live transport.
 *
 * Validation runs on the resulting document rather than on the patch, because
 * the interesting rules span fields: an enabled donor with no endpoints has
 * nothing to advertise, so it is refused instead of saved as a silent no-op.
 */
export async function updateRelaySettings(patch: FabricRelaySettingsPatch): Promise<FabricRelaySettingsView> {
  const current = readRelaySettings()
  const next = relaySettingsDocumentSchema.safeParse({
    volunteer: patch.volunteer ?? current.volunteer,
    endpoints: patch.endpoints ?? current.endpoints,
    caps: { ...current.caps, ...patch.caps },
  })
  if (!next.success) {
    throw new AppError({
      code: 'fabric_relay_settings_invalid',
      status: 400,
      message: next.error.issues[0]?.message ?? 'Fabric relay settings are invalid.',
      details: { issues: next.error.issues.map(issue => `${issue.path.join('.')}: ${issue.message}`) },
    })
  }
  if (next.data.volunteer && next.data.endpoints.length === 0) {
    throw new AppError({
      code: 'fabric_relay_endpoints_required',
      status: 400,
      message: 'A volunteering Node must publish at least one reachable host:port endpoint.',
    })
  }

  writeRelaySettings(next.data)
  if (!(next.data.volunteer && next.data.endpoints.length > 0)) {
    // Withdrawing retires the last donation, so the counters that described it
    // no longer describe this Node.
    clearRelayAccounting()
  }
  await notifyRelaySettingsChanged()
  return getRelaySettings()
}

/**
 * relayd's peer-relay allocation authority key.
 *
 * A donor agent refuses grants it cannot verify, so the key that verifies them
 * is read from the Relay itself rather than trusted from configuration. The
 * cache is bounded by `RELAY_AUTHORITY_KEY_TTL_MS` and cleared whenever the
 * membership changes; `refresh` is the explicit path for a rotated key.
 */
export async function fetchRelayKey(options: { refresh?: boolean } = {}): Promise<RelayAuthorityKey> {
  const membership = requireFabricMembership()
  const cached = relayAuthorityKeyCache.get(membership.relayUrl)
  if (!options.refresh && cached && Date.now() - cached.fetchedAtMs < RELAY_AUTHORITY_KEY_TTL_MS) {
    return cached.key
  }
  const key = await new FabricDirectoryClient(membership.relayUrl).readRelayKey(
    controllerHeaders(membership, 'GET', '/v1/relay-key'),
  )
  relayAuthorityKeyCache.set(membership.relayUrl, { key, fetchedAtMs: Date.now() })
  return key
}

/** Forget the cached allocation key, e.g. after relayd reports a rotation. */
export function clearRelayKeyCache(): void {
  relayAuthorityKeyCache.clear()
}

/**
 * Publish this Node's donor caps to relayd.
 *
 * Capacity is owner-scoped in the contract: the spend is the Fabric owner's
 * authority, so a Node without the owner key cannot volunteer. Withdrawal is
 * the same route with `enabled: false` and no endpoints.
 */
export async function registerRelayCapacity(input: RelayCapacity): Promise<void> {
  const membership = requireFabricMembership()
  const ownerPrivateKey = requireOwnerKey()
  const path = `/v1/nodes/${membership.localNodeId}/relay-capacity`
  await new FabricDirectoryClient(membership.relayUrl).registerRelayCapacity(
    membership.localNodeId,
    input,
    ownerProofHeaders(ownerPrivateKey, 'POST', path),
  )
}

/**
 * Ask relayd to mint one peer-relay allocation for a Fabric link.
 *
 * Callers normally reach this through `requestPeerRelayAllocation`, which
 * selects the donor and bounds the spend; this is the unguarded call for a
 * caller that already knows its relay node.
 */
export async function allocatePeerRelay(input: {
  relayNodeId: string
  linkId: string
  targetNodeId: string
}): Promise<PeerRelayAllocation> {
  const membership = requireFabricMembership()
  const path = `/v1/nodes/${input.relayNodeId}/relay-allocations`
  return await new FabricDirectoryClient(membership.relayUrl).allocatePeerRelay(
    input.relayNodeId,
    { fabricId: membership.fabricId, linkId: input.linkId, targetNodeId: input.targetNodeId },
    controllerHeaders(membership, 'POST', path),
  )
}

/**
 * How many allocations this process will try for in one window, per link's
 * first attempt. A link asks once (see `relay-request`), so the only way to
 * exceed this is an agent that ignores the contract; the budget keeps such an
 * agent from consuming a donor's `maxAllocations` slots.
 */
const RELAY_ALLOCATION_BUDGET = 8
const RELAY_ALLOCATION_WINDOW_MS = 60_000

/** Successful allocations per relay node inside the current window. */
const relayAllocationTimes = new Map<string, number[]>()
/** Successful allocations by this process inside the current window, any donor. */
let relayAllocationBudgetUsed: number[] = []
/** The relay a link already used, so a retry for the same link stays on it. */
const relayNodeByLink = new Map<string, string>()

/**
 * Choose the donor for one link.
 *
 * Candidates are directory Nodes that currently volunteer with at least one
 * reachable endpoint, excluding this Node and the link's target. A link that
 * already used a donor keeps it while that donor still volunteers, because one
 * link is one donation and spreading it across donors would cost two of them.
 *
 * Otherwise the order is: fewest allocations this process has made on that
 * donor inside the current window, then Node id in code-point order. It is
 * deterministic on purpose — two Cradle Servers with the same directory pick
 * the same donor for the same link, and a test can assert the choice without
 * depending on directory iteration order.
 *
 * Throws only when the directory itself cannot be read (no membership, Relay
 * unreachable); "nothing volunteers" is `null`. Callers that must not throw use
 * `requestPeerRelayAllocation`.
 */
export async function selectPeerRelay(input: {
  linkId: string
  targetNodeId: string
}): Promise<string | null> {
  const membership = requireFabricMembership()
  const nodes = await listNodes()
  const candidates = nodes.filter(node =>
    node.relay?.enabled === true
    && node.relay.endpoints.length > 0
    && node.nodeId !== membership.localNodeId
    && node.nodeId !== input.targetNodeId)

  const remembered = relayNodeByLink.get(input.linkId)
  if (remembered && candidates.some(node => node.nodeId === remembered)) {
    return remembered
  }
  if (candidates.length === 0) {
    return null
  }

  const now = Date.now()
  let best: { nodeId: string, recent: number } | null = null
  for (const node of candidates) {
    const recent = recentAllocationCount(node.nodeId, now)
    if (
      best === null
      || recent < best.recent
      || (recent === best.recent && node.nodeId < best.nodeId)
    ) {
      best = { nodeId: node.nodeId, recent }
    }
  }
  return best?.nodeId ?? null
}

/** What one `relay-request` from the agent produced. */
export type PeerRelayAllocationResult
  = | { status: 'allocated', relayNodeId: string, grant: string, endpoints: string[] }
    | { status: 'no-candidate' }
    | { status: 'rate-limited' }
    | { status: 'rejected', relayNodeId: string | null, code: string, detail: string }
    | { status: 'invalid-response', relayNodeId: string, detail: string }

/**
 * Answer one agent request for a relay allocation.
 *
 * Never throws: a failure here must leave the link on the relayd path, so every
 * outcome is reported as a value the caller can log and drop. Selection reads
 * the node directory, the allocation call is bounded by the directory client's
 * own timeout, and success is what counts against the per-process budget.
 */
export async function requestPeerRelayAllocation(input: {
  linkId: string
  targetNodeId: string
}): Promise<PeerRelayAllocationResult> {
  const now = Date.now()
  if (pruneAllocationBudget(now) >= RELAY_ALLOCATION_BUDGET) {
    return { status: 'rate-limited' }
  }

  let relayNodeId: string | null
  try {
    relayNodeId = await selectPeerRelay(input)
  }
  catch (error) {
    return { status: 'rejected', relayNodeId: null, code: appErrorCode(error), detail: errorMessage(error) }
  }
  if (!relayNodeId) {
    return { status: 'no-candidate' }
  }

  try {
    const allocation = await allocatePeerRelay({ relayNodeId, linkId: input.linkId, targetNodeId: input.targetNodeId })
    recordRelayAllocation(relayNodeId, input.linkId, Date.now())
    return { status: 'allocated', relayNodeId, grant: allocation.grant, endpoints: allocation.endpoints }
  }
  catch (error) {
    if (error instanceof AppError && error.code === 'fabric_relay_response_invalid') {
      return { status: 'invalid-response', relayNodeId, detail: error.message }
    }
    return { status: 'rejected', relayNodeId, code: appErrorCode(error), detail: errorMessage(error) }
  }
}

/** Forget every allocation counter and remembered donor. Tests and Relay changes use it. */
export function resetPeerRelayAllocationState(): void {
  relayAllocationTimes.clear()
  relayAllocationBudgetUsed = []
  relayNodeByLink.clear()
}

function recentAllocationCount(relayNodeId: string, now: number): number {
  const times = relayAllocationTimes.get(relayNodeId)
  if (!times) {
    return 0
  }
  const recent = times.filter(time => now - time < RELAY_ALLOCATION_WINDOW_MS)
  if (recent.length === 0) {
    relayAllocationTimes.delete(relayNodeId)
    return 0
  }
  relayAllocationTimes.set(relayNodeId, recent)
  return recent.length
}

function pruneAllocationBudget(now: number): number {
  relayAllocationBudgetUsed = relayAllocationBudgetUsed.filter(time => now - time < RELAY_ALLOCATION_WINDOW_MS)
  return relayAllocationBudgetUsed.length
}

function recordRelayAllocation(relayNodeId: string, linkId: string, now: number): void {
  relayAllocationBudgetUsed.push(now)
  const times = relayAllocationTimes.get(relayNodeId) ?? []
  times.push(now)
  relayAllocationTimes.set(relayNodeId, times)
  relayNodeByLink.set(linkId, relayNodeId)
}

function appErrorCode(error: unknown): string {
  return error instanceof AppError ? error.code : 'relay_request_failed'
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

export async function openNodeLink(nodeId: string): Promise<{ linkId: string, expiresAt: string, nodeCertificate: MembershipCertificate }> {
  const membership = requireFabricMembership()
  const link = await new FabricDirectoryClient(membership.relayUrl).openLink(nodeId, controllerHeaders(membership, 'POST', `/v1/nodes/${nodeId}/links`))
  assertFabricCertificate(link.nodeCertificate, membership.ownerPubkey, membership.fabricId)
  if (link.nodeCertificate.subjectKind !== 'node' || link.nodeCertificate.subjectId !== nodeId) {
    throw new AppError({
      code: 'fabric_node_certificate_invalid',
      status: 502,
      message: `Fabric relay returned a certificate for ${link.nodeCertificate.subjectKind}/${link.nodeCertificate.subjectId}, expected node/${nodeId}.`,
    })
  }
  return link
}

/**
 * Restore this owner's Controller record at the relay. This is idempotent and
 * lets a relay recover membership records created before Node and Controller
 * certificates were persisted independently.
 */
export async function registerLocalFabricController(): Promise<boolean> {
  const membership = requireFabricMembership()
  const secretRefs = requireFabricMembershipSecretRefs()
  if (!secretRefs.ownerKeySecretId) {
    return false
  }
  const path = `/v1/fabrics/${membership.fabricId}/controllers`
  await new FabricDirectoryClient(membership.relayUrl).registerController(
    membership.fabricId,
    membership.controllerCertificate,
    [],
    ownerProofHeaders(readSecret(secretRefs.ownerKeySecretId), 'POST', path),
  )
  return true
}

export type FabricControllerMembershipView = FabricMembershipView & { controllerCertificate: MembershipCertificate }

export function requireFabricMembership(): FabricControllerMembershipView {
  const membership = getFabricMembership()
  if (!membership || membership.role === 'pending-node' || !membership.controllerCertificate) {
    throw new AppError({ code: 'fabric_membership_required', status: 409, message: 'This Cradle Server has not joined a Fabric yet.' })
  }
  return { ...membership, controllerCertificate: membership.controllerCertificate }
}

function controllerHeaders(membership: FabricMembershipView, method: string, path: string): Headers {
  const secretRefs = requireFabricMembershipSecretRefs()
  if (!membership.controllerCertificate) {
    throw new AppError({ code: 'fabric_controller_required', status: 403, message: 'This Fabric membership is Node-only.' })
  }
  return fabricAuthHeaders(membership.controllerCertificate, readSecret(secretRefs.identityKeySecretId), method, path)
}

function requireOwnerKey(): string {
  const secretRefs = requireFabricMembershipSecretRefs()
  if (!secretRefs.ownerKeySecretId) { throw new AppError({ code: 'fabric_owner_required', status: 403, message: 'Only the Fabric owner can manage devices.' }) }
  return readSecret(secretRefs.ownerKeySecretId)
}

function toView(row: typeof fabricMembership.$inferSelect): FabricMembershipView {
  const certificates = JSON.parse(row.certificateJson) as StoredCertificates
  if (!certificates.node) {
    throw new AppError({ code: 'fabric_membership_invalid', status: 500, message: 'Fabric membership has not completed enrollment.' })
  }
  return { fabricId: row.fabricId, relayUrl: row.relayUrl, localNodeId: row.localNodeId, role: row.role, ownerPubkey: certificates.node.issuerPubkey, nodeCertificate: certificates.node, ...(certificates.controller ? { controllerCertificate: certificates.controller } : {}), createdAt: row.createdAt, updatedAt: row.updatedAt }
}

function normalizeRelayUrl(value: string): string {
  try { const parsed = new URL(value); if (!['http:', 'https:'].includes(parsed.protocol)) { throw new Error('Unsupported relay URL protocol') } return parsed.toString().replace(/\/$/, '') }
 catch { throw new AppError({ code: 'fabric_relay_url_invalid', status: 400, message: 'Fabric relay URL must be an HTTP or HTTPS URL.' }) }
}

function parsePendingEnrollment(value: string): { requestId: string, deliverySecret: string, expiresAt?: string } {
  const pending = JSON.parse(value) as StoredPendingEnrollment
  if (!pending.requestId || !pending.deliverySecret) {
    throw new AppError({ code: 'fabric_membership_invalid', status: 500, message: 'Pending Fabric enrollment is missing its delivery credentials.' })
  }
  return {
    requestId: pending.requestId,
    deliverySecret: pending.deliverySecret,
    ...(pending.expiresAt ? { expiresAt: pending.expiresAt } : {}),
  }
}
