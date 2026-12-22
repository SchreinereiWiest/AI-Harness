import 'dotenv/config'
import express from 'express'

const app = express()
const port = Number(process.env.PORT ?? 5100)

app.use(express.json())

app.get('/api/health', (_req, res) => {
  res.json({
    status: 'ok',
    service: 'ai-harness',
    timestamp: new Date().toISOString(),
  })
})

app.listen(port, '127.0.0.1', () => {
  console.log(`AI Harness API running on port ${port}`)
})