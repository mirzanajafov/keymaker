import { EdgeProxy } from './admission.ts'
import { loadGateConfig } from './config.ts'
import { gateServer } from './server.ts'

const { edgeHost, publicPort, nextPort } = loadGateConfig(process.env)
const lookupEveryMs = 5000

const edge = new EdgeProxy(edgeHost)
const lookUp = async (): Promise<void> => {
  await edge.lookUp()
  setTimeout(() => {
    void lookUp()
  }, lookupEveryMs)
}
await lookUp()

process.env.PORT = String(nextPort)
process.env.HOSTNAME = '127.0.0.1'
await import(new URL('../server.js', import.meta.url).href)

gateServer(edge, nextPort).listen(publicPort, '0.0.0.0')
