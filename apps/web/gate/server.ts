import { createServer, type IncomingHttpHeaders, type IncomingMessage, request, type Server, type ServerResponse } from 'node:http'
import { pipeline } from 'node:stream'
import { type EdgeProxy, endToEnd, forwardedHeaders } from './admission.ts'

export function gateServer(edge: Pick<EdgeProxy, 'admit'>, upstreamPort: number): Server {
  return createServer((incoming, outgoing) => {
    edge
      .admit(incoming.socket.remoteAddress)
      .then((admission) => {
        if (incoming.destroyed || outgoing.destroyed) return
        if (admission === 'refused') outgoing.writeHead(403).end()
        else forward(incoming, outgoing, upstreamPort, forwardedHeaders(incoming.headers, admission))
      })
      .catch(() => {
        if (outgoing.headersSent) outgoing.destroy()
        else outgoing.writeHead(502).end()
      })
  })
}

function forward(incoming: IncomingMessage, outgoing: ServerResponse, port: number, headers: IncomingHttpHeaders): void {
  const upstream = request({ host: '127.0.0.1', port, method: incoming.method, path: incoming.url, headers }, (answer) => {
    outgoing.writeHead(answer.statusCode ?? 502, endToEnd(answer.headers))
    pipeline(answer, outgoing, () => undefined)
  })
  upstream.on('error', (error) => {
    if (outgoing.headersSent) outgoing.destroy(error)
    else outgoing.writeHead(502).end()
  })
  outgoing.on('close', () => {
    incoming.unpipe(upstream)
    incoming.resume()
    upstream.destroy()
  })
  incoming.pipe(upstream)
}
