import { describe, expect, it } from 'vitest'

import type { FabricSessionCallbacks, FabricSessionOutboundEnvelope } from './session'
import { FabricSession } from './session'
import {
  decodeFabricSessionEnvelope,
  encodeFabricSessionEnvelope,
  encodeInnerFrame,
  FABRIC_SESSION_ENVELOPE_KIND,
  FABRIC_SESSION_PROTOCOL_VERSION,
} from './session-codec'
import { generateFabricSessionKeyPair } from './session-crypto'

const fabricId = 'fabric-portable'
const linkId = 'link-portable'

const textDecoder = new TextDecoder('utf8', { fatal: true })

function deterministicRandom(seed: number): (length: number) => Uint8Array {
  let counter = seed
  return length => Uint8Array.from({ length }, () => {
    counter = (counter + 29) & 0xFF
    return counter
  })
}

function encodeEnvelope(frame: FabricSessionOutboundEnvelope): Uint8Array {
  return encodeFabricSessionEnvelope({
    version: FABRIC_SESSION_PROTOCOL_VERSION,
    linkId,
    ...frame,
  })
}

interface ConnectedSessions {
  node: FabricSession
  controller: FabricSession
  /** Every envelope each side handed to its transport, in send order. */
  outbound: { node: FabricSessionOutboundEnvelope[], controller: FabricSessionOutboundEnvelope[] }
}

/** Two portable sessions wired to each other through the real envelope codec. */
function connectSessions(overrides: {
  node?: Partial<FabricSessionCallbacks>
  controller?: Partial<FabricSessionCallbacks>
} = {}): ConnectedSessions {
  const nodeRandom = deterministicRandom(1)
  const controllerRandom = deterministicRandom(101)
  const nodeKeys = generateFabricSessionKeyPair(nodeRandom)
  const controllerKeys = generateFabricSessionKeyPair(controllerRandom)
  const outbound: ConnectedSessions['outbound'] = { node: [], controller: [] }
  const deliver: { node: (data: Uint8Array) => void, controller: (data: Uint8Array) => void } = {
    node: () => {},
    controller: () => {},
  }
  const node = new FabricSession('node', nodeKeys.privateKeyBase64, {
    fabricId,
    linkId,
    expectedPeerPubkey: controllerKeys.publicKeyBase64,
    ourPublicKeyBase64: nodeKeys.publicKeyBase64,
    supportedCipherSuites: ['aes-256-gcm'],
    supportedCompressions: ['none'],
    randomBytes: nodeRandom,
    encodeOutboundEnvelope: (frame) => {
      outbound.node.push(frame)
      return encodeEnvelope(frame)
    },
  }, {
    ...overrides.node,
    send: data => deliver.node(data),
  })
  const controller = new FabricSession('controller', controllerKeys.privateKeyBase64, {
    fabricId,
    linkId,
    expectedPeerPubkey: nodeKeys.publicKeyBase64,
    ourPublicKeyBase64: controllerKeys.publicKeyBase64,
    supportedCipherSuites: ['aes-256-gcm'],
    supportedCompressions: ['none'],
    randomBytes: controllerRandom,
    encodeOutboundEnvelope: (frame) => {
      outbound.controller.push(frame)
      return encodeEnvelope(frame)
    },
  }, {
    ...overrides.controller,
    send: data => deliver.controller(data),
  })
  deliver.node = data => controller.handleEnvelope(decodeFabricSessionEnvelope(data))
  deliver.controller = data => node.handleEnvelope(decodeFabricSessionEnvelope(data))
  controller.start()
  return { node, controller, outbound }
}

describe('portable Fabric Session', () => {
  it('authenticates peers and exchanges AES-GCM stream bytes without platform globals', () => {
    const nodeRandom = deterministicRandom(1)
    const controllerRandom = deterministicRandom(101)
    const nodeKeys = generateFabricSessionKeyPair(nodeRandom)
    const controllerKeys = generateFabricSessionKeyPair(controllerRandom)
    const received: Uint8Array[] = []
    let ackedBytes = 0
    let sendFromNode: (data: Uint8Array) => void = () => {}
    let sendFromController: (data: Uint8Array) => void = () => {}
    const node = new FabricSession('node', nodeKeys.privateKeyBase64, {
      fabricId,
      linkId,
      expectedPeerPubkey: controllerKeys.publicKeyBase64,
      ourPublicKeyBase64: nodeKeys.publicKeyBase64,
      supportedCipherSuites: ['aes-256-gcm'],
      supportedCompressions: ['none'],
      randomBytes: nodeRandom,
      encodeOutboundEnvelope: encodeEnvelope,
    }, {
      send: data => sendFromNode(data),
      onStreamData: (streamId, data) => {
        received.push(data)
        node.reportStreamDataConsumed(streamId, data.byteLength)
        node.reportStreamDataConsumed(streamId, 0, { flush: true })
      },
    })
    const controller = new FabricSession('controller', controllerKeys.privateKeyBase64, {
      fabricId,
      linkId,
      expectedPeerPubkey: nodeKeys.publicKeyBase64,
      ourPublicKeyBase64: controllerKeys.publicKeyBase64,
      supportedCipherSuites: ['aes-256-gcm'],
      supportedCompressions: ['none'],
      randomBytes: controllerRandom,
      encodeOutboundEnvelope: encodeEnvelope,
    }, {
      send: data => sendFromController(data),
      onStreamAck: (_streamId, value) => {
        ackedBytes = value
      },
    })
    sendFromNode = data => controller.handleEnvelope(decodeFabricSessionEnvelope(data))
    sendFromController = data => node.handleEnvelope(decodeFabricSessionEnvelope(data))

    controller.start()
    expect(node.isReady).toBe(true)
    expect(controller.isReady).toBe(true)

    const payload = new TextEncoder().encode('portable mobile transport')
    controller.openStream('stream-mobile')
    controller.writeStreamData('stream-mobile', payload)
    expect(received).toEqual([payload])
    expect(ackedBytes).toBe(payload.byteLength)
  })

  it('carries path-control payloads in order around interleaved stream data', () => {
    const pathControlPayloads: Uint8Array[] = []
    const streamData: string[] = []
    const { node, controller, outbound } = connectSessions({
      node: {
        onPathControl: payload => pathControlPayloads.push(payload),
        onStreamData: (streamId, data) => {
          streamData.push(textDecoder.decode(data))
          node.reportStreamDataConsumed(streamId, data.byteLength, { flush: true })
        },
      },
    })
    const encoder = new TextEncoder()
    const offer = encoder.encode('{"version":1,"type":"offer","switchFromSeq":1024}')
    const accept = encoder.encode('{"version":1,"type":"accept","switchFromSeq":1024}')

    controller.sendPathControl(offer)
    controller.openStream('stream-1')
    controller.writeStreamData('stream-1', encoder.encode('interleaved bytes'))
    controller.sendPathControl(accept)

    expect(pathControlPayloads.map(payload => textDecoder.decode(payload))).toEqual([
      textDecoder.decode(offer),
      textDecoder.decode(accept),
    ])
    expect(streamData).toEqual(['interleaved bytes'])

    // Path control is a session-scoped control frame: no outer stream id and
    // control priority, so it never queues behind bulk stream data. The hello
    // is the only envelope before the session is ready.
    expect(outbound.controller.slice(1).map(frame => ({ priority: frame.priority, streamId: frame.streamId }))).toEqual([
      { priority: 'control', streamId: undefined },
      { priority: 'control', streamId: 'stream-1' },
      { priority: 'data', streamId: 'stream-1' },
      { priority: 'control', streamId: undefined },
    ])
  })

  it('treats a path-control frame before the session is ready as a protocol error', () => {
    const keys = generateFabricSessionKeyPair(deterministicRandom(7))
    const peerKeys = generateFabricSessionKeyPair(deterministicRandom(77))
    const errors: Error[] = []
    let delivered = 0
    const session = new FabricSession('controller', keys.privateKeyBase64, {
      fabricId,
      linkId,
      expectedPeerPubkey: peerKeys.publicKeyBase64,
      ourPublicKeyBase64: keys.publicKeyBase64,
      supportedCipherSuites: ['aes-256-gcm'],
      supportedCompressions: ['none'],
      randomBytes: deterministicRandom(9),
      encodeOutboundEnvelope: encodeEnvelope,
    }, {
      send: () => {},
      onError: error => errors.push(error),
      onPathControl: () => {
        delivered += 1
      },
    })
    session.start()

    session.handleEnvelope(decodeFabricSessionEnvelope(encodeEnvelope({
      seq: 0,
      kind: FABRIC_SESSION_ENVELOPE_KIND.dataFrame,
      priority: 'control',
      payload: encodeInnerFrame({ kind: 'path_control', payload: new TextEncoder().encode('{"type":"offer"}') }),
    })))

    expect(session.isReady).toBe(false)
    expect(delivered).toBe(0)
    expect(errors).toHaveLength(1)
    expect(errors[0]?.message).toContain('path_control')
  })

  it('rejects path-control payloads outside 1..8192 bytes and before the session is ready', () => {
    const { controller } = connectSessions()
    expect(() => controller.sendPathControl(new Uint8Array(0))).toThrow('Path-control payload must contain between 1 and 8192 bytes.')
    expect(() => controller.sendPathControl(new Uint8Array(8193))).toThrow('Path-control payload must contain between 1 and 8192 bytes.')
    expect(() => controller.sendPathControl(new Uint8Array(8192))).not.toThrow()

    const keys = generateFabricSessionKeyPair(deterministicRandom(11))
    const idle = new FabricSession('controller', keys.privateKeyBase64, {
      fabricId,
      linkId,
      expectedPeerPubkey: keys.publicKeyBase64,
      supportedCipherSuites: ['aes-256-gcm'],
      supportedCompressions: ['none'],
      randomBytes: deterministicRandom(13),
      encodeOutboundEnvelope: encodeEnvelope,
    }, { send: () => {} })
    expect(() => idle.sendPathControl(new Uint8Array(4))).toThrow('Relay session is not ready.')
  })
})
