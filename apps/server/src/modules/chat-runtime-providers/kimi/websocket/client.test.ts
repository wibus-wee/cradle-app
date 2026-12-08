import { once } from 'node:events'

import { afterEach, describe, expect, it, vi } from 'vitest'
import { WebSocketServer } from 'ws'

import { createKimiWebSocketClient } from './client'

describe('kimi WebSocket client', () => {
  const servers: WebSocketServer[] = []

  afterEach(async () => {
    await Promise.all(servers.map(server => new Promise<void>(resolve => server.close(() => resolve()))))
  })

  it('restores subscriptions after reconnecting and projects typed frames', async () => {
    const server = new WebSocketServer({ port: 0 })
    servers.push(server)
    await once(server, 'listening')
    const port = (server.address() as { port: number }).port
    const frames: Array<{ type: string, request_id?: string, session_id?: string }> = []
    const connections: import('ws').WebSocket[] = []
    server.on('connection', (socket) => {
      connections.push(socket)
      socket.on('message', raw => frames.push(JSON.parse(raw.toString())))
    })

    const client = await createKimiWebSocketClient({ baseUrl: `http://127.0.0.1:${port}`, bearerToken: 'test' })
    const events: string[] = []
    const unsubscribe = client.subscribe('session-1', event => events.push(event.type))
    await vi.waitFor(() => expect(frames.some(frame =>
      frame.type === 'subscribe' && frame.session_id === 'session-1')).toBe(true))
    const initialSubscribe = frames.find(frame => frame.type === 'subscribe')!
    connections[0]!.send(JSON.stringify({
      type: 'response',
      request_id: initialSubscribe.request_id,
      code: 0,
      msg: 'ok',
    }))
    await vi.waitFor(() => expect(events).toEqual(['subscription.ready']))

    connections[0]!.send(JSON.stringify({
      type: 'item.delta',
      session_id: 'session-1',
      agent_id: 'main',
      turn_id: 'turn-1',
      item_id: 'item-1',
      field: 'text',
      delta: 'hello',
      event_created_at: '2026-07-21T00:00:00.000Z',
    }))
    await vi.waitFor(() => expect(events).toEqual(['subscription.ready', 'item_delta']))

    connections[0]!.close()
    await vi.waitFor(() => expect(connections).toHaveLength(2))
    await vi.waitFor(() => expect(frames.filter(frame =>
      frame.type === 'subscribe' && frame.session_id === 'session-1').length).toBeGreaterThanOrEqual(2))

    unsubscribe()
    await client.close()
  })

  it('answers server pings with pong', async () => {
    const server = new WebSocketServer({ port: 0 })
    servers.push(server)
    await once(server, 'listening')
    const port = (server.address() as { port: number }).port
    const frames: Array<{ type: string }> = []
    const connections: import('ws').WebSocket[] = []
    server.on('connection', (socket) => {
      connections.push(socket)
      socket.on('message', raw => frames.push(JSON.parse(raw.toString())))
    })

    const client = await createKimiWebSocketClient({ baseUrl: `http://127.0.0.1:${port}`, bearerToken: 'test' })
    connections[0]!.send(JSON.stringify({ type: 'ping' }))
    await vi.waitFor(() => expect(frames.some(frame => frame.type === 'pong')).toBe(true))

    await client.close()
  })
})
