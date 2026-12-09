import { buildApp } from './app.ts'
import { connect, loadConfig } from './database.ts'

const db = connect(loadConfig())
const app = buildApp(db.store, true)
app.addHook('onClose', () => db.close())
for (const signal of ['SIGINT', 'SIGTERM']) process.once(signal, () => app.close())
await app.listen({ host: process.env.HOST || '127.0.0.1', port: Number(process.env.PORT || 3001) })
