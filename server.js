import dotenv from 'dotenv'
import express from 'express'
import multer from 'multer'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { randomBytes, createCipheriv, createDecipheriv, createHash } from 'node:crypto'
import { Readable } from 'node:stream'
import { google } from 'googleapis'
import admin from 'firebase-admin'

const ROOT = path.dirname(fileURLToPath(import.meta.url))
const LOCAL_CREDENTIALS_DIR = path.resolve(ROOT, '..')
// .env.local é usado somente no ambiente local. Na Vercel, use Environment Variables.
if (process.env.VERCEL !== '1') {
  dotenv.config({ path: path.join(ROOT, '.env.local') })

  // Credenciais locais ficam um nível acima do projeto, fora do repositório.
  // Variáveis já definidas no ambiente/.env.local têm prioridade.
  const readJsonFile = filename => {
    const fullPath = path.join(LOCAL_CREDENTIALS_DIR, filename)
    if (!fs.existsSync(fullPath)) return null
    return JSON.parse(fs.readFileSync(fullPath, 'utf8'))
  }

  try {
    const oauthFile = readJsonFile('google-oauth-client.json')
    const oauthConfig = oauthFile?.web || oauthFile?.installed || oauthFile
    if (oauthConfig) {
      process.env.GOOGLE_CLIENT_ID ||= oauthConfig.client_id || ''
      process.env.GOOGLE_CLIENT_SECRET ||= oauthConfig.client_secret || ''
      process.env.GOOGLE_REDIRECT_URI ||= oauthConfig.redirect_uris?.[0] || ''
    }
  } catch (error) {
    console.error('Não foi possível ler google-oauth-client.json:', error.message)
  }

  try {
    const firebaseAccount = readJsonFile('firebase-admin.json')
    if (firebaseAccount) process.env.FIREBASE_SERVICE_ACCOUNT_JSON ||= JSON.stringify(firebaseAccount)
  } catch (error) {
    console.error('Não foi possível ler firebase-admin.json:', error.message)
  }

  try {
    const keyPath = path.join(LOCAL_CREDENTIALS_DIR, 'google-token-encryption-key.txt')
    if (!process.env.GOOGLE_TOKEN_ENCRYPTION_KEY && fs.existsSync(keyPath)) {
      process.env.GOOGLE_TOKEN_ENCRYPTION_KEY = fs.readFileSync(keyPath, 'utf8').trim()
    }
  } catch (error) {
    console.error('Não foi possível ler google-token-encryption-key.txt:', error.message)
  }
}

const app = express()
const upload = multer({ storage: multer.memoryStorage(), limits: { fileSize: 8 * 1024 * 1024 } })
const PORT = Number(process.env.LOCAL_API_PORT || 8787)
const TOKEN_PATH = path.join(ROOT, '.google-drive-token.json')
const isProduction = process.env.VERCEL === '1' || process.env.NODE_ENV === 'production'
const required = ['GOOGLE_CLIENT_ID', 'GOOGLE_CLIENT_SECRET', 'GOOGLE_REDIRECT_URI', 'FIREBASE_SERVICE_ACCOUNT_JSON']
const oauthStates = new Map()
const driveTokenRef = () => admin.firestore().doc('stores/doce-cacau/private_integrations/google_drive')
const oauthStateRef = state => admin.firestore().doc(`stores/doce-cacau/oauth_states/${state}`)

// A interface chama a API no mesmo domínio; não habilitamos CORS genérico.
app.use(express.json({ limit: '1mb' }))

let firebaseReady = false
try {
  if (process.env.FIREBASE_SERVICE_ACCOUNT_JSON) {
    const serviceAccount = JSON.parse(process.env.FIREBASE_SERVICE_ACCOUNT_JSON)
    if (!admin.apps.length) admin.initializeApp({ credential: admin.credential.cert(serviceAccount) })
    firebaseReady = true
  }
} catch (error) { console.error('FIREBASE_SERVICE_ACCOUNT_JSON inválido:', error.message) }

function oauthClient() {
  return new google.auth.OAuth2(process.env.GOOGLE_CLIENT_ID, process.env.GOOGLE_CLIENT_SECRET, process.env.GOOGLE_REDIRECT_URI)
}
function encryptionKey() {
  const secret = process.env.GOOGLE_TOKEN_ENCRYPTION_KEY
  if (!secret || secret.length < 32) throw new Error('Configure GOOGLE_TOKEN_ENCRYPTION_KEY com pelo menos 32 caracteres.')
  // Deriva sempre uma chave AES-256 de 32 bytes, sem guardar o segredo no banco.
  return createHash('sha256').update(secret, 'utf8').digest()
}
function encryptTokens(tokens) {
  const iv = randomBytes(12)
  const cipher = createCipheriv('aes-256-gcm', encryptionKey(), iv)
  const ciphertext = Buffer.concat([cipher.update(JSON.stringify(tokens), 'utf8'), cipher.final()])
  return { ciphertext: ciphertext.toString('base64'), iv: iv.toString('base64'), authTag: cipher.getAuthTag().toString('base64') }
}
function decryptTokens(record) {
  const decipher = createDecipheriv('aes-256-gcm', encryptionKey(), Buffer.from(record.iv, 'base64'))
  decipher.setAuthTag(Buffer.from(record.authTag, 'base64'))
  const clear = Buffer.concat([decipher.update(Buffer.from(record.ciphertext, 'base64')), decipher.final()]).toString('utf8')
  return JSON.parse(clear)
}
async function readTokens() {
  if (isProduction) {
    if (!firebaseReady) throw new Error('Firebase Admin não está configurado na Vercel.')
    const snapshot = await driveTokenRef().get()
    if (!snapshot.exists) return null
    const record = snapshot.data()
    return decryptTokens(record)
  }
  try { return fs.existsSync(TOKEN_PATH) ? JSON.parse(fs.readFileSync(TOKEN_PATH, 'utf8')) : null } catch { return null }
}
async function saveTokens(tokens, { replace = false } = {}) {
  // Na reconexão explícita, não reutilize um refresh_token antigo/revogado.
  // Na renovação automática, preserve o refresh_token porque o Google normalmente
  // não o envia novamente junto com cada novo access_token.
  const current = replace ? {} : (await readTokens().catch(() => null) || {})
  const merged = { ...current, ...tokens }
  if (replace && !tokens.refresh_token) {
    throw new Error('O Google não retornou um novo token de atualização. Revogue o acesso antigo do Doce Cacau na sua Conta Google e tente conectar novamente.')
  }
  if (isProduction) {
    if (!firebaseReady) throw new Error('Firebase Admin não está configurado na Vercel.')
    const encrypted = encryptTokens(merged)
    await driveTokenRef().set({ ...encrypted, updatedAt: admin.firestore.FieldValue.serverTimestamp() })
  } else {
    fs.writeFileSync(TOKEN_PATH, JSON.stringify(merged), { mode: 0o600 })
    try { fs.chmodSync(TOKEN_PATH, 0o600) } catch {}
  }
  return merged
}
async function loadDriveAuth() {
  const tokens = await readTokens()
  if (!tokens) return null
  const client = oauthClient()
  client.setCredentials(tokens)
  client.on('tokens', refreshed => {
    saveTokens(refreshed).catch(error => console.error('Falha ao salvar renovação do Google Drive:', error.message))
  })
  return client
}
async function saveOAuthState(state, uid) {
  const value = { uid, createdAt: Date.now() }
  if (isProduction) {
    if (!firebaseReady) throw new Error('Firebase Admin não está configurado na Vercel.')
    await oauthStateRef(state).set(value)
  } else oauthStates.set(state, value)
}
async function consumeOAuthState(state) {
  if (isProduction) {
    if (!firebaseReady) return null
    const ref = oauthStateRef(state)
    const snapshot = await ref.get()
    if (snapshot.exists) await ref.delete()
    return snapshot.exists ? snapshot.data() : null
  }
  const value = oauthStates.get(state) || null
  oauthStates.delete(state)
  return value
}
async function notifyAdminsOfNewPublicOrder(orderNumber) {
  if (!firebaseReady) return
  try {
    const db = admin.firestore()
    const users = await db.collection('stores/doce-cacau/users').where('active', '==', true).get()
    const tokens = []
    for (const userDoc of users.docs) {
      const tokenDocs = await userDoc.ref.collection('push_tokens').get()
      tokenDocs.forEach(tokenDoc => {
        const value = String(tokenDoc.data()?.token || '')
        if (value) tokens.push({ token: value, ref: tokenDoc.ref })
      })
    }
    for (let offset = 0; offset < tokens.length; offset += 500) {
      const batch = tokens.slice(offset, offset + 500)
      const result = await admin.messaging().sendEachForMulticast({
        tokens: batch.map(item => item.token),
        // Dados mínimos: não incluir dados pessoais nem conteúdo do pedido.
        data: { title: 'Novo pedido · Doce Cacau', body: `O pedido ${String(orderNumber)} está aguardando atendimento.`, orderNumber: String(orderNumber), type: 'new_public_order' },
        webpush: { headers: { Urgency: 'high', TTL: '86400' } }
      })
      const invalid = []
      result.responses.forEach((response, index) => {
        if (!response.success && ['messaging/registration-token-not-registered', 'messaging/invalid-registration-token'].includes(response.error?.code)) invalid.push(batch[index].ref.delete())
      })
      if (invalid.length) await Promise.all(invalid)
    }
  } catch (error) {
    // A falha de push nunca deve impedir a confirmação do pedido do cliente.
    console.error('Falha ao enviar push de novo pedido:', error.message)
  }
}

async function requireUser(req, res, next) {
  try {
    if (!firebaseReady) return res.status(503).json({ error: 'Serviço de autenticação indisponível. Verifique as variáveis de ambiente da API.' })
    const match = String(req.headers.authorization || '').match(/^Bearer\s+(.+)$/i)
    if (!match) return res.status(401).json({ error: 'Faça login no Doce Cacau.' })
    const decoded = await admin.auth().verifyIdToken(match[1])
    const member = await admin.firestore().doc(`stores/doce-cacau/users/${decoded.uid}`).get()
    if (!member.exists || member.data()?.active !== true) return res.status(403).json({ error: 'Usuário sem acesso ativo à Doce Cacau.' })
    req.user = decoded
    next()
  } catch (error) {
    console.error('Falha de autenticação da API:', error.message)
    res.status(401).json({ error: 'Sessão inválida ou expirada. Entre novamente no sistema.' })
  }
}
async function getStoreRootFolder(drive) {
  const q = "name = 'Doce Cacau' and mimeType = 'application/vnd.google-apps.folder' and trashed = false"
  const found = await drive.files.list({ q, fields: 'files(id,name)', pageSize: 10 })
  if (found.data.files?.[0]?.id) return found.data.files[0].id
  return (await drive.files.create({ requestBody: { name: 'Doce Cacau', mimeType: 'application/vnd.google-apps.folder' }, fields: 'id' })).data.id
}
async function getProductsFolder(drive) {
  const parent = await getStoreRootFolder(drive)
  const q = `'${parent}' in parents and name = 'Produtos' and mimeType = 'application/vnd.google-apps.folder' and trashed = false`
  const child = await drive.files.list({ q, fields: 'files(id,name)', pageSize: 10 })
  if (child.data.files?.[0]?.id) return child.data.files[0].id
  return (await drive.files.create({ requestBody: { name: 'Produtos', mimeType: 'application/vnd.google-apps.folder', parents: [parent] }, fields: 'id' })).data.id
}
async function assertProductImage(drive, fileId) {
  if (!/^[a-zA-Z0-9_-]+$/.test(fileId)) throw new Error('Identificador de imagem inválido.')
  const metadata = await drive.files.get({ fileId, fields: 'id,mimeType,parents,trashed' })
  const folderId = await getProductsFolder(drive)
  if (metadata.data.trashed || !String(metadata.data.mimeType || '').startsWith('image/') || !(metadata.data.parents || []).includes(folderId)) {
    const error = new Error('A imagem não pertence à pasta de produtos da Doce Cacau.')
    error.status = 403
    throw error
  }
  return metadata.data
}

app.get('/api/drive/status', requireUser, async (_req, res) => {
  const configured = required.every(key => Boolean(process.env[key])) && (!isProduction || Boolean(process.env.GOOGLE_TOKEN_ENCRYPTION_KEY))
  let connected = false
  let reauthorizationRequired = false
  let message = ''
  try {
    const auth = await loadDriveAuth()
    if (auth) {
      // Apenas existir um objeto OAuth não significa que o refresh_token ainda é válido.
      // Esta chamada força o Google a validar a autorização de verdade.
      await google.drive({ version: 'v3', auth }).about.get({ fields: 'user' })
      connected = true
    } else {
      message = 'Google Drive ainda não foi conectado.'
    }
  } catch (error) {
    const googleCode = String(error?.response?.data?.error || error?.code || '')
    const errorText = String(error?.message || '')
    reauthorizationRequired = googleCode === 'invalid_grant' || errorText.includes('invalid_grant')
    message = reauthorizationRequired
      ? 'A autorização do Google Drive expirou ou foi revogada. Reconecte sua conta.'
      : 'Não foi possível validar a conexão com o Google Drive.'
    console.error('Status Google Drive:', { code: googleCode, message: errorText })
  }
  res.setHeader('Cache-Control', 'no-store')
  res.json({ configured, connected, reauthorizationRequired, message, folder: 'Doce Cacau/Produtos' })
})
app.get('/api/drive/connect', requireUser, async (req, res) => {
  try {
    if (!required.slice(0, 3).every(key => Boolean(process.env[key]))) return res.status(503).json({ error: 'Configure as credenciais OAuth do Google nas variáveis de ambiente.' })
    if (isProduction && (!firebaseReady || !process.env.GOOGLE_TOKEN_ENCRYPTION_KEY)) return res.status(503).json({ error: 'Configure Firebase Admin e a chave de criptografia na Vercel.' })
    const state = randomBytes(32).toString('hex')
    await saveOAuthState(state, req.user.uid)
    const url = oauthClient().generateAuthUrl({ access_type: 'offline', prompt: 'consent', state, scope: ['https://www.googleapis.com/auth/drive'] })
    res.json({ url })
  } catch (error) { console.error('Início OAuth:', error.message); res.status(500).json({ error: 'Não foi possível iniciar a conexão com o Google Drive.' }) }
})
app.get('/api/drive/oauth2callback', async (req, res) => {
  try {
    const state = String(req.query.state || '')
    const pending = state ? await consumeOAuthState(state) : null
    if (!pending || Date.now() - pending.createdAt > 10 * 60 * 1000) return res.status(400).send('Autorização expirada ou inválida. Volte ao Doce Cacau e tente conectar novamente.')
    if (req.query.error) return res.status(400).send('A autorização do Google foi cancelada.')
    const { tokens } = await oauthClient().getToken(String(req.query.code || ''))
    if (!tokens.refresh_token) {
      throw new Error('O Google não retornou refresh_token. Revogue o acesso antigo do Doce Cacau na Conta Google e tente novamente.')
    }
    const client = oauthClient(); client.setCredentials(tokens)
    const drive = google.drive({ version: 'v3', auth: client })
    await drive.about.get({ fields: 'user' })
    await getProductsFolder(drive)
    // A troca é intencional: não manter o refresh_token antigo que gerou invalid_grant.
    await saveTokens(tokens, { replace: true })
    res.send('<!doctype html><html lang="pt-BR"><meta charset="utf-8"><title>Google Drive conectado</title><body style="font-family:Arial,sans-serif;padding:32px;color:#503529"><h2>Google Drive conectado!</h2><p>A autorização foi renovada. Você já pode voltar ao Doce Cacau.</p><script>if(window.opener){window.opener.postMessage({type:"DOCE_CACAU_DRIVE_CONNECTED"},window.location.origin)}setTimeout(()=>window.close(),1400)</script></body></html>')
  } catch (error) {
    console.error('OAuth callback:', error)
    const message = String(error?.message || 'Falha ao conectar o Google Drive.')
    const safeMessage = message.replace(/[<>]/g, '').slice(0, 500)
    res.status(500).send(`<!doctype html><html lang="pt-BR"><meta charset="utf-8"><title>Falha na conexão</title><body style="font-family:Arial,sans-serif;padding:32px;color:#503529"><h2>Não foi possível conectar o Google Drive</h2><p>${safeMessage}</p><p>Volte ao Doce Cacau e tente novamente.</p></body></html>`)
  }
})
app.post('/api/drive/upload', requireUser, upload.single('image'), async (req, res) => {
  try {
    if (!req.file) return res.status(400).json({ error: 'Selecione uma imagem.' })
    if (!req.file.mimetype.startsWith('image/')) return res.status(415).json({ error: 'Envie um arquivo de imagem.' })
    const auth = await loadDriveAuth()
    if (!auth) return res.status(409).json({ error: 'Conecte o Google Drive antes de enviar imagens.' })
    const drive = google.drive({ version: 'v3', auth })
    const folderId = await getProductsFolder(drive)
    const productId = String(req.body.productId || 'produto').replace(/[^a-zA-Z0-9_-]/g, '_')
    const safeName = String(req.file.originalname || 'imagem').replace(/[^\w.-]/g, '_').slice(0, 100)
    const result = await drive.files.create({
      requestBody: { name: `${productId}-${Date.now()}-${safeName}`, mimeType: req.file.mimetype, parents: [folderId] },
      media: { mimeType: req.file.mimetype, body: Readable.from(req.file.buffer) }, fields: 'id,name'
    })
    res.json({ fileId: result.data.id, image: '', name: result.data.name })
  } catch (error) { console.error('Upload Drive:', error); res.status(500).json({ error: 'Não foi possível enviar a foto ao Google Drive.' }) }
})
app.get('/api/drive/image/:id', requireUser, async (req, res) => {
  try {
    const fileId = String(req.params.id || '').trim()
    if (!/^[a-zA-Z0-9_-]+$/.test(fileId)) return res.status(400).json({ error: 'Identificador de imagem inválido.' })
    const products = admin.firestore().collection('stores/doce-cacau/products')
    const [primary, secondary] = await Promise.all([
      products.where('driveFileId', '==', fileId).limit(1).get(),
      products.where('driveFileId2', '==', fileId).limit(1).get()
    ])
    const product = primary.docs[0]?.data() || secondary.docs[0]?.data()
    if (!product || product.archived === true || product.isCanceled === true) {
      return res.status(404).json({ error: 'A imagem não está vinculada a um produto ativo.' })
    }
    const auth = await loadDriveAuth()
    if (!auth) return res.status(409).json({ error: 'Google Drive desconectado. Reconecte sua conta.' })
    const drive = google.drive({ version: 'v3', auth })
    const metadata = await drive.files.get({ fileId, fields: 'id,mimeType,trashed' })
    if (metadata.data.trashed || !String(metadata.data.mimeType || '').startsWith('image/')) {
      return res.status(404).json({ error: 'O arquivo vinculado não é uma imagem disponível.' })
    }
    const result = await drive.files.get({ fileId, alt: 'media' }, { responseType: 'stream' })
    res.setHeader('Content-Type', metadata.data.mimeType)
    res.setHeader('Cache-Control', 'private, max-age=300')
    res.setHeader('X-Content-Type-Options', 'nosniff')
    result.data.on('error', error => { console.error('Erro ao transmitir imagem:', error); if (!res.headersSent) res.status(502).end() })
    result.data.pipe(res)
  } catch (error) {
    const code = String(error?.response?.data?.error || error?.code || '')
    console.error('Imagem Drive:', error.message)
    res.status(code === 'invalid_grant' ? 409 : (error.status || 500)).json({
      error: code === 'invalid_grant' ? 'A autorização do Google Drive expirou. Reconecte sua conta.' : (error.status ? error.message : 'Não foi possível carregar a imagem do Drive.')
    })
  }
})
app.delete('/api/drive/file/:id', requireUser, async (req, res) => {
  try {
    const auth = await loadDriveAuth()
    if (!auth) return res.status(409).json({ error: 'Google Drive desconectado.' })
    const drive = google.drive({ version: 'v3', auth })
    await assertProductImage(drive, String(req.params.id || ''))
    await drive.files.delete({ fileId: req.params.id })
    res.json({ ok: true })
  } catch (error) { console.error('Exclusão Drive:', error.message); res.status(error.status || 500).json({ error: error.status ? error.message : 'Não foi possível excluir a imagem.' }) }
})



// Catálogo público da Loja Virtual: entrega somente campos comerciais autorizados.
app.get('/api/loja/catalogo', async (_req, res) => {
  try {
    if (!firebaseReady) {
      return res.status(503).json({ error: 'Catálogo temporariamente indisponível: Firebase Admin não configurado.' })
    }

    const db = admin.firestore()
    const storeRef = db.doc('stores/doce-cacau/settings/loja-virtual')
    const settingsSnap = await storeRef.get()
    const settings = settingsSnap.exists ? settingsSnap.data() : {}

    if (settings.enabled !== true) {
      return res.status(404).json({ error: 'A loja virtual está temporariamente fechada.' })
    }

    const productsSnap = await db.collection('stores/doce-cacau/products').get()
    const products = productsSnap.docs
      .map(doc => ({ id: doc.id, ...doc.data() }))
      .filter(product =>
        product.archived !== true &&
        product.isCanceled !== true &&
        Number(product.stock) > 0 &&
        Number(product.price) > 0 &&
        String(product.name || '').trim()
      )
      .map(product => {
        const primaryId = String(product.driveFileId || '').trim()
        const secondaryId = String(product.driveFileId2 || '').trim()
        const legacyImage = String(product.image || '').startsWith('https://') ? product.image : ''
        const imageUrls = [
          primaryId ? `/api/loja/imagem/${encodeURIComponent(primaryId)}` : legacyImage,
          secondaryId ? `/api/loja/imagem/${encodeURIComponent(secondaryId)}` : ''
        ].filter(Boolean)

        return {
          id: product.id,
          name: String(product.name).trim(),
          category: String(product.category || ''),
          brand: String(product.brand || ''),
          price: Number(product.price),
          imageUrl: imageUrls[0] || '',
          imageUrls
        }
      })

    res.setHeader('Cache-Control', 'no-store')
    res.json({ storeName: 'Doce Cacau', products })
  } catch (error) {
    console.error('Catálogo público:', error)
    res.status(500).json({ error: 'Não foi possível carregar o catálogo.' })
  }
})

// Imagens públicas: o vínculo do ID ao produto ativo no Firestore é a autorização.
// Não exigimos que o arquivo esteja na pasta "Produtos", pois essa validação por
// pasta pode rejeitar imagens antigas válidas caso a pasta tenha sido recriada.
app.get('/api/loja/imagem/:id', async (req, res) => {
  try {
    if (!firebaseReady) {
      return res.status(503).json({ error: 'Serviço de imagens temporariamente indisponível.' })
    }

    const fileId = String(req.params.id || '').trim()
    if (!/^[a-zA-Z0-9_-]+$/.test(fileId)) {
      return res.status(400).json({ error: 'Identificador de imagem inválido.' })
    }

    const productsRef = admin.firestore().collection('stores/doce-cacau/products')
    const [primarySnap, secondarySnap] = await Promise.all([
      productsRef.where('driveFileId', '==', fileId).limit(1).get(),
      productsRef.where('driveFileId2', '==', fileId).limit(1).get()
    ])

    const product = primarySnap.docs[0]?.data() || secondarySnap.docs[0]?.data()
    if (!product || product.archived === true || product.isCanceled === true || Number(product.stock) <= 0) {
      return res.status(404).json({ error: 'Imagem não vinculada a um produto disponível.' })
    }

    const auth = await loadDriveAuth()
    if (!auth) {
      return res.status(503).json({ error: 'Google Drive não está conectado.' })
    }

    const drive = google.drive({ version: 'v3', auth })
    const metadata = await drive.files.get({
      fileId,
      fields: 'id,mimeType,trashed'
    })

    if (metadata.data.trashed || !String(metadata.data.mimeType || '').startsWith('image/')) {
      return res.status(404).json({ error: 'O arquivo vinculado não é uma imagem disponível.' })
    }

    const result = await drive.files.get({ fileId, alt: 'media' }, { responseType: 'stream' })
    res.setHeader('Content-Type', metadata.data.mimeType)
    res.setHeader('Cache-Control', 'public, max-age=2592000, stale-while-revalidate=604800')
    res.setHeader('X-Content-Type-Options', 'nosniff')
    result.data.on('error', error => {
      console.error('Transmissão da imagem do catálogo:', error)
      if (!res.headersSent) res.status(502).end()
      else res.destroy(error)
    })
    result.data.pipe(res)
  } catch (error) {
    const status = Number(error.status) || Number(error.code) || 500
    console.error('Imagem do catálogo:', {
      message: error.message,
      code: error.code,
      status: error.status,
      fileId: req.params.id
    })
    if (!res.headersSent) {
      res.status(status >= 400 && status <= 599 ? status : 500)
        .json({ error: 'Não foi possível carregar a imagem do catálogo.' })
    }
  }
})


// Checkout público: rascunhos e pedidos ficam isolados das vendas/financeiro do PDV.
function publicDraftRef(token) {
  if (!/^[a-f0-9-]{32,36}$/i.test(token)) throw new Error('Identificador do pedido inválido.')
  return admin.firestore().doc(`stores/doce-cacau/public_order_drafts/${token}`)
}
async function validatePublicItems(items) {
  if (!Array.isArray(items) || !items.length || items.length > 40) throw new Error('A sacola está vazia ou contém itens demais.')
  const db = admin.firestore()
  const normalized = []
  for (const entry of items) {
    const productId = String(entry.productId || '')
    const quantity = Number(entry.quantity)
    if (!productId || !Number.isInteger(quantity) || quantity < 1 || quantity > 30) throw new Error('Quantidade de produto inválida.')
    const snap = await db.doc(`stores/doce-cacau/products/${productId}`).get()
    if (!snap.exists) throw new Error('Um produto da sacola não está mais disponível.')
    const p = snap.data()
    if (p.archived === true || p.isCanceled === true || Number(p.stock) < quantity || Number(p.price) <= 0) {
      throw new Error(`Estoque insuficiente ou produto indisponível: ${p.name || 'produto'}.`)
    }
    normalized.push({
      productId, name: String(p.name || ''), barcode: String(p.barcode || ''),
      quantity, unitPrice: Number(p.price), unitCost: Math.max(0,Number(p.cost)||0), lineTotal: Number(p.price) * quantity
    })
  }
  return normalized
}
function sanitizeCustomer(value = {}) {
  const text = (v, max) => String(v || '').trim().slice(0, max)
  const fulfillment = value.fulfillment === 'entrega' ? 'entrega' : 'retirada'
  const payment = value.payment === 'pix_entrega' ? 'cartao' : (['pix_antecipado', 'cartao', 'dinheiro'].includes(value.payment) ? value.payment : 'pix_antecipado')
  return {
    name: text(value.name, 100), phone: text(value.phone, 25),
    fulfillment, address: text(value.address, 220), reference: text(value.reference, 150),
    payment, notes: text(value.notes, 400)
  }
}
app.get('/api/loja/checkout', async (_req, res) => {
  try {
    if (!firebaseReady) return res.status(503).json({ error: 'Checkout temporariamente indisponível.' })
    const db = admin.firestore()
    const settingsSnap = await db.doc('stores/doce-cacau/settings/loja-virtual').get()
    const s = settingsSnap.exists ? settingsSnap.data() : {}
    if (s.enabled !== true) return res.status(404).json({ error: 'A loja virtual está temporariamente fechada.' })
    const productsSnap = await db.collection('stores/doce-cacau/products').get()
    const products = productsSnap.docs.map(d => ({ id: d.id, name: String(d.data().name || ''), price: Number(d.data().price) || 0 }))
      .filter(p => p.name && p.price > 0)
    res.setHeader('Cache-Control', 'no-store')
    res.json({
      settings: {
        allowCashOnDelivery: s.allowCashOnDelivery === true,
        allowPixAdvance: s.allowPixAdvance === true,
        allowCardOnDelivery: s.allowCardOnDelivery === true || (s.allowCardOnDelivery === undefined && s.allowPixOnDelivery === true),
        pixKeyType: String(s.pixKeyType || 'aleatoria'), pixKey: String(s.pixKey || ''),
        pixHolder: String(s.pixHolder || ''), pixCity: String(s.pixCity || ''),
        allowPickup: s.allowPickup !== false, allowDelivery: s.allowDelivery === true,
        deliveryFee: Math.max(0, Number(s.deliveryFee) || 0)
      },
      products
    })
  } catch (error) {
    console.error('Configuração checkout:', error)
    res.status(500).json({ error: 'Não foi possível preparar o checkout.' })
  }
})
app.post('/api/loja/rascunhos', async (req, res) => {
  try {
    if (!firebaseReady) return res.status(503).json({ error: 'Serviço temporariamente indisponível.' })
    const settingsSnap = await admin.firestore().doc('stores/doce-cacau/settings/loja-virtual').get()
    if (!settingsSnap.exists || settingsSnap.data().enabled !== true) return res.status(404).json({ error: 'A loja virtual está temporariamente fechada.' })
    const items = await validatePublicItems(req.body.items)
    const customer = sanitizeCustomer(req.body.customer)
    const token = randomBytes(18).toString('hex')
    const subtotal = items.reduce((sum, item) => sum + item.lineTotal, 0)
    await publicDraftRef(token).set({
      token, items, customer, subtotal, status: 'rascunho',
      createdAt: admin.firestore.FieldValue.serverTimestamp(),
      updatedAt: admin.firestore.FieldValue.serverTimestamp(),
      expiresAt: new Date(Date.now() + 7 * 24 * 60 * 60 * 1000)
    })
    res.status(201).json({ token })
  } catch (error) {
    res.status(400).json({ error: error.message || 'Não foi possível salvar o pedido.' })
  }
})
app.get('/api/loja/rascunhos/:token', async (req, res) => {
  try {
    if (!firebaseReady) return res.status(503).json({ error: 'Serviço temporariamente indisponível.' })
    const snap = await publicDraftRef(String(req.params.token)).get()
    if (!snap.exists) return res.status(404).json({ error: 'Pedido salvo não encontrado ou expirado.' })
    const draft = snap.data()
    if (draft.expiresAt?.toDate && draft.expiresAt.toDate().getTime() < Date.now()) return res.status(410).json({ error: 'O prazo para retomar este pedido expirou.' })
    res.setHeader('Cache-Control', 'no-store')
    res.json({ draft: { items: draft.items || [], customer: draft.customer || {}, status: draft.status, orderNumber: draft.orderNumber || '', proofFileName: draft.proofFileName || '' } })
  } catch (error) { res.status(400).json({ error: error.message || 'Não foi possível recuperar o pedido.' }) }
})
app.patch('/api/loja/rascunhos/:token', async (req, res) => {
  try {
    const ref = publicDraftRef(String(req.params.token))
    const snap = await ref.get()
    if (!snap.exists || snap.data().status === 'finalizado') return res.status(404).json({ error: 'Rascunho não encontrado ou já finalizado.' })
    const items = await validatePublicItems(req.body.items)
    const customer = sanitizeCustomer(req.body.customer)
    await ref.update({ items, customer, subtotal: items.reduce((sum, item) => sum + item.lineTotal, 0), updatedAt: admin.firestore.FieldValue.serverTimestamp() })
    res.json({ ok: true })
  } catch (error) { res.status(400).json({ error: error.message || 'Não foi possível atualizar o pedido.' }) }
})
app.post('/api/loja/rascunhos/:token/comprovante', upload.single('proof'), async (req, res) => {
  try {
    if (!firebaseReady) return res.status(503).json({ error: 'Serviço temporariamente indisponível.' })
    if (!req.file) return res.status(400).json({ error: 'Selecione o comprovante.' })
    if (!['application/pdf', 'image/jpeg', 'image/png', 'image/webp'].includes(req.file.mimetype)) return res.status(415).json({ error: 'Envie um PDF, JPG, PNG ou WEBP.' })
    const ref = publicDraftRef(String(req.params.token))
    const draft = await ref.get()
    if (!draft.exists || draft.data().status === 'finalizado') return res.status(404).json({ error: 'Pedido salvo não encontrado.' })
    const auth = await loadDriveAuth()
    if (!auth) return res.status(503).json({ error: 'O recebimento de comprovantes está temporariamente indisponível. Entre em contato com a loja.' })
    const drive = google.drive({ version: 'v3', auth })
    const rootFolder = await getStoreRootFolder(drive)
    const q = `'${rootFolder}' in parents and name = 'Comprovantes Loja Virtual' and mimeType = 'application/vnd.google-apps.folder' and trashed = false`
    const found = await drive.files.list({ q, fields: 'files(id)', pageSize: 5 })
    const folderId = found.data.files?.[0]?.id || (await drive.files.create({
      requestBody: { name: 'Comprovantes Loja Virtual', mimeType: 'application/vnd.google-apps.folder', parents: [rootFolder] }, fields: 'id'
    })).data.id
    const safeName = String(req.file.originalname || 'comprovante').replace(/[^\w.-]/g, '_').slice(0, 80)
    const uploaded = await drive.files.create({
      requestBody: { name: `pedido-${String(req.params.token).slice(0, 8)}-${Date.now()}-${safeName}`, mimeType: req.file.mimetype, parents: [folderId] },
      media: { mimeType: req.file.mimetype, body: Readable.from(req.file.buffer) }, fields: 'id,name'
    })
    await ref.update({ proofFileId: uploaded.data.id, proofFileName: safeName, updatedAt: admin.firestore.FieldValue.serverTimestamp() })
    res.json({ ok: true, fileName: safeName })
  } catch (error) {
    console.error('Comprovante Loja Virtual:', error)
    res.status(500).json({ error: 'Não foi possível anexar o comprovante.' })
  }
})

// Exclusão definitiva de produto somente quando não houver estoque nem histórico vinculado.
app.delete('/api/admin/products/:id', requireUser, async (req, res) => {
  try {
    const productId = String(req.params.id || '').trim()
    if (!/^[a-zA-Z0-9_-]{1,150}$/.test(productId)) return res.status(400).json({ error: 'Identificador do produto inválido.' })
    if (req.body?.confirm !== true) return res.status(400).json({ error: 'Confirmação explícita obrigatória.' })
    const db = admin.firestore()
    const root = 'stores/doce-cacau'
    const productRef = db.doc(`${root}/products/${productId}`)
    const [productSnap, batchSnap, purchaseSnap, orderSnap, movementSnap, publicOrderSnap, draftSnap] = await Promise.all([
      productRef.get(),
      db.collection(`${root}/stock_batches`).where('productId', '==', productId).get(),
      db.collection(`${root}/stock_purchases`).get(),
      db.collection(`${root}/orders`).get(),
      db.collection(`${root}/stock_movements`).where('productId', '==', productId).get(),
      db.collection(`${root}/public_orders`).get(),
      db.collection(`${root}/public_order_drafts`).get()
    ])
    if (!productSnap.exists) return res.status(404).json({ error: 'Produto não encontrado.' })
    const product = productSnap.data()
    const stock = Number(product.stock || 0)
    if (!Number.isFinite(stock) || stock !== 0) return res.status(409).json({ error: `Não é possível excluir: o produto ainda possui ${Number.isFinite(stock) ? stock : 'um saldo inválido'} unidade(s) em estoque.` })
    const purchaseLinks = purchaseSnap.docs.filter(d => (Array.isArray(d.data().items) ? d.data().items : []).some(i => String(i.productId || '') === productId))
    const orderLinks = orderSnap.docs.filter(d => (Array.isArray(d.data().items) ? d.data().items : []).some(i => String(i.productId || '') === productId))
    const publicLinks = publicOrderSnap.docs.filter(d => (Array.isArray(d.data().items) ? d.data().items : []).some(i => String(i.productId || '') === productId))
    const draftLinks = draftSnap.docs.filter(d => (Array.isArray(d.data().items) ? d.data().items : []).some(i => String(i.productId || '') === productId))
    const references = []
    if (batchSnap.size) references.push(`${batchSnap.size} lote(s) de estoque`)
    if (purchaseLinks.length) references.push(`${purchaseLinks.length} compra(s)`)
    if (orderLinks.length) references.push(`${orderLinks.length} venda(s), inclusive estornadas`)
    if (movementSnap.size) references.push(`${movementSnap.size} movimentação(ões)`)
    if (publicLinks.length) references.push(`${publicLinks.length} pedido(s) da loja virtual`)
    if (draftLinks.length) references.push(`${draftLinks.length} pedido(s) em rascunho`)
    if (references.length) return res.status(409).json({ error: `Não é possível excluir este produto porque ele possui histórico vinculado: ${references.join(', ')}. Para preservar o histórico e o rastreio FIFO, arquive o produto em vez de excluí-lo.` })

    await db.runTransaction(async tx => {
      const current = await tx.get(productRef)
      if (!current.exists) throw new Error('O produto já foi excluído ou não existe mais.')
      const currentData = current.data()
      const currentStock = Number(currentData.stock ?? 0)
      if (!Number.isFinite(currentStock) || currentStock !== 0) throw new Error('O estoque foi alterado durante a operação. Atualize a tela e tente novamente.')

      // Revalida todo o histórico dentro da transação. Assim, uma compra, venda,
      // pedido ou movimentação criada após a checagem inicial impede a exclusão.
      const [batchesNow, purchasesNow, ordersNow, movementsNow, publicOrdersNow, draftsNow] = await Promise.all([
        tx.get(db.collection(`${root}/stock_batches`).where('productId', '==', productId)),
        tx.get(db.collection(`${root}/stock_purchases`)),
        tx.get(db.collection(`${root}/orders`)),
        tx.get(db.collection(`${root}/stock_movements`).where('productId', '==', productId)),
        tx.get(db.collection(`${root}/public_orders`)),
        tx.get(db.collection(`${root}/public_order_drafts`))
      ])
      const hasProductItem = snap => snap.docs.some(doc =>
        (Array.isArray(doc.data().items) ? doc.data().items : []).some(item => String(item.productId || '') === productId)
      )
      if (!batchesNow.empty || !movementsNow.empty || hasProductItem(purchasesNow) || hasProductItem(ordersNow) || hasProductItem(publicOrdersNow) || hasProductItem(draftsNow)) {
        throw new Error('O produto possui histórico ou movimentação vinculada. Atualize a tela e arquive o produto em vez de excluí-lo.')
      }
      tx.delete(productRef)
    })
    res.setHeader('Cache-Control', 'no-store')
    res.json({ ok: true, deleted: true })
  } catch (error) {
    console.error('Exclusão de produto:', error)
    res.status(409).json({ error: error.message || 'Não foi possível excluir o produto.' })
  }
})

// Registro seguro do dispositivo autenticado para receber notificações administrativas.
app.post('/api/admin/push-token', requireUser, async (req, res) => {
  try {
    const token = String(req.body.token || '').trim()
    if (token.length < 40 || token.length > 4096) return res.status(400).json({ error: 'Token de notificações inválido.' })
    const memberRef = admin.firestore().doc(`stores/doce-cacau/users/${req.user.uid}`)
    const member = await memberRef.get()
    if (!member.exists || member.data()?.active !== true) return res.status(403).json({ error: 'Usuário sem acesso ativo.' })
    const tokenId = createHash('sha256').update(token).digest('hex')
    await memberRef.collection('push_tokens').doc(tokenId).set({ token, platform: 'web', updatedAt: admin.firestore.FieldValue.serverTimestamp() }, { merge: true })
    res.setHeader('Cache-Control', 'no-store')
    res.json({ ok: true })
  } catch (error) {
    console.error('Registro token push:', error)
    res.status(500).json({ error: 'Não foi possível registrar as notificações neste dispositivo.' })
  }
})


// Limpeza administrativa conjunta de dados de teste. A operação só remove
// vendas cujas alocações FIFO apontam integralmente para lotes de compras Teste.
app.post('/api/admin/cleanup-test-data', requireUser, async (req, res) => {
  try {
    if (req.body?.confirm !== true) return res.status(400).json({ error: 'Confirmação explícita obrigatória.' })
    const db = admin.firestore()
    const root = 'stores/doce-cacau'
    const [purchaseSnap, batchSnap, orderSnap, movementSnap] = await Promise.all([
      db.collection(`${root}/stock_purchases`).get(),
      db.collection(`${root}/stock_batches`).get(),
      db.collection(`${root}/orders`).get(),
      db.collection(`${root}/stock_movements`).get()
    ])
    const testPurchases = purchaseSnap.docs.filter(d => /^teste\b/i.test(String(d.data().supplier || '').trim()))
    if (!testPurchases.length) return res.json({ deletedPurchases: 0, deletedOrders: 0, deletedBatches: 0, deletedMovements: 0 })
    const purchaseIds = new Set(testPurchases.map(d => d.id))
    const purchaseItems = testPurchases.flatMap(d => (Array.isArray(d.data().items) ? d.data().items : []).map(item => ({ ...item, purchaseId: d.id })))
    const targetBatchIds = new Set(purchaseItems.map(i => String(i.batchId || '')).filter(Boolean))
    if (!targetBatchIds.size) throw new Error('As compras de teste não possuem identificadores de lotes. Nenhum dado foi alterado.')
    const batches = batchSnap.docs.filter(d => targetBatchIds.has(d.id))
    if (batches.length !== targetBatchIds.size) throw new Error('Um ou mais lotes das compras de teste não foram localizados. Nenhum dado foi alterado.')
    for (const b of batches) if (!purchaseIds.has(String(b.data().purchaseId || ''))) throw new Error(`O lote ${b.id} não pertence às compras de teste selecionadas. Operação bloqueada.`)

    const linkedOrders = []
    const restoreByBatch = new Map()
    const restoreByProduct = new Map()
    for (const orderDoc of orderSnap.docs) {
      const order = orderDoc.data()
      const items = Array.isArray(order.items) ? order.items : []
      const allocations = items.flatMap(item => Array.isArray(item.lotAllocations) ? item.lotAllocations : [])
      if (!allocations.some(a => targetBatchIds.has(String(a.batchId)))) continue
      if (!items.length || items.some(item => !Array.isArray(item.lotAllocations) || !item.lotAllocations.length || item.lotAllocations.some(a => !targetBatchIds.has(String(a.batchId))))) {
        throw new Error(`A venda ${orderDoc.id.slice(0, 8)} contém item sem alocação de teste exclusiva ou usa lote de outra origem. Nenhum dado foi alterado.`)
      }
      const orderQtyByProduct = new Map()
      for (const item of items) {
        const pid = String(item.productId || '')
        const qty = Number(item.quantity)
        if (!pid || !Number.isInteger(qty) || qty <= 0) throw new Error(`A venda ${orderDoc.id.slice(0, 8)} contém item inválido.`)
        orderQtyByProduct.set(pid, (orderQtyByProduct.get(pid) || 0) + qty)
        const allocTotal = item.lotAllocations.reduce((sum, a) => sum + Number(a.quantity || 0), 0)
        if (allocTotal !== qty || item.lotAllocations.some(a => !Number.isInteger(Number(a.quantity)) || Number(a.quantity) <= 0)) throw new Error(`As alocações FIFO da venda ${orderDoc.id.slice(0, 8)} não conferem com as quantidades.`)
        if (order.isCanceled !== true) for (const a of item.lotAllocations) {
          const bid = String(a.batchId)
          restoreByBatch.set(bid, (restoreByBatch.get(bid) || 0) + Number(a.quantity))
          restoreByProduct.set(pid, (restoreByProduct.get(pid) || 0) + Number(a.quantity))
        }
      }
      linkedOrders.push(orderDoc)
    }
    // Não pode haver uso dos lotes por vendas fora do conjunto identificado.
    const linkedIds = new Set(linkedOrders.map(d => d.id))
    for (const orderDoc of orderSnap.docs) {
      const order = orderDoc.data()
      const usesTarget = (order.items || []).some(item => (item.lotAllocations || []).some(a => targetBatchIds.has(String(a.batchId))))
      if (usesTarget && !linkedIds.has(orderDoc.id)) throw new Error('Foi encontrada uma venda vinculada a lote de teste que não pôde ser classificada com segurança.')
    }
    const purchaseQtyByProduct = new Map()
    for (const item of purchaseItems) {
      const pid = String(item.productId || ''), qty = Number(item.quantity)
      if (!pid || !Number.isInteger(qty) || qty <= 0) throw new Error('Uma compra de teste contém item inválido.')
      purchaseQtyByProduct.set(pid, (purchaseQtyByProduct.get(pid) || 0) + qty)
    }
    const productIds = new Set([...purchaseQtyByProduct.keys(), ...restoreByProduct.keys()])
    const productRefs = [...productIds].map(id => db.doc(`${root}/products/${id}`))
    const batchRefs = batches.map(d => d.ref)
    const movementDeletes = movementSnap.docs.filter(d => {
      const m = d.data()
      if (purchaseIds.has(String(m.purchaseId || ''))) return true
      const detail = String(m.detail || '')
      return m.type === 'Entrada' && testPurchases.some(p => detail.startsWith(`Compra ${p.id.slice(0, 7)}`))
    })
    // Movimentos de venda do PDV não carregam orderId no modelo atual; não os
    // apagamos por aproximação (data/produto/quantidade poderia atingir venda real).
    const writeCount = testPurchases.length + linkedOrders.length + batchRefs.length + movementDeletes.length + productRefs.length
    if (writeCount > 450) throw new Error('A limpeza excede o limite seguro de operações em uma única transação. Solicite uma revisão antes de continuar.')

    await db.runTransaction(async tx => {
      const refs = [...productRefs, ...batchRefs, ...testPurchases.map(d => d.ref), ...linkedOrders.map(d => d.ref), ...movementDeletes.map(d => d.ref)]
      const snaps = []
      for (const ref of refs) snaps.push(await tx.get(ref))
      const offsetProducts = 0
      const productSnaps = snaps.slice(offsetProducts, offsetProducts + productRefs.length)
      const batchOffset = productRefs.length
      const batchSnaps = snaps.slice(batchOffset, batchOffset + batchRefs.length)
      productSnaps.forEach((snap, index) => { if (!snap.exists) throw new Error(`Produto ${productRefs[index].id} não encontrado. Nenhum dado foi alterado.`) })
      batchSnaps.forEach((snap, index) => { if (!snap.exists || !purchaseIds.has(String(snap.data()?.purchaseId || ''))) throw new Error(`Lote ${batchRefs[index].id} mudou durante a operação. Nenhum dado foi alterado.`) })
      productSnaps.forEach((snap, index) => {
        const pid = productRefs[index].id
        const product = snap.data()
        const nextStock = Number(product.stock || 0) + (restoreByProduct.get(pid) || 0) - (purchaseQtyByProduct.get(pid) || 0)
        if (!Number.isFinite(nextStock) || nextStock < 0) throw new Error(`O saldo de ${product.name || pid} ficaria inválido. Nenhum dado foi alterado.`)
        const oldIds = Array.isArray(product.stockBatchIds) ? product.stockBatchIds : []
        tx.update(productRefs[index], { stock: nextStock, stockBatchIds: oldIds.filter(id => !targetBatchIds.has(String(id))), outOfStockSince: nextStock > 0 ? null : product.outOfStockSince || new Date().toISOString(), updatedAt: admin.firestore.FieldValue.serverTimestamp() })
      })
      // Revalidar documentos-alvo antes de excluir.
      let cursor = productRefs.length + batchRefs.length
      for (const d of testPurchases) { const snap = snaps[cursor++]; if (!snap.exists || !/^teste\b/i.test(String(snap.data()?.supplier || '').trim())) throw new Error('Uma compra deixou de ser identificada como teste.') }
      for (const d of linkedOrders) { const snap = snaps[cursor++]; if (!snap.exists) throw new Error('Uma venda vinculada já foi alterada.') }
      for (const d of movementDeletes) { const snap = snaps[cursor++]; if (snap.exists) tx.delete(d.ref) }
      testPurchases.forEach(d => tx.delete(d.ref))
      linkedOrders.forEach(d => tx.delete(d.ref))
      batchRefs.forEach(ref => tx.delete(ref))
    })
    res.setHeader('Cache-Control', 'no-store')
    res.json({ ok: true, deletedPurchases: testPurchases.length, deletedOrders: linkedOrders.length, deletedBatches: batches.length, deletedMovements: movementDeletes.length, note: 'Movimentos de saída do PDV foram preservados porque o modelo não registra o ID da venda nesses movimentos; eles não foram apagados por aproximação.' })
  } catch (error) {
    console.error('Limpeza de dados de teste:', error)
    res.status(400).json({ error: error.message || 'Não foi possível limpar os dados de teste.' })
  }
})

// Painel administrativo dos pedidos recebidos pela Loja Virtual.
app.get('/api/loja/admin/pedidos/contagem', requireUser, async (_req, res) => {
  try {
    const snapshot = await admin.firestore().collection('stores/doce-cacau/public_orders').where('status', '==', 'pendente').count().get()
    res.setHeader('Cache-Control', 'no-store')
    res.json({ pending: snapshot.data().count || 0 })
  } catch (error) {
    console.error('Contagem pedidos pendentes:', error)
    res.status(500).json({ error: 'Não foi possível consultar a contagem de pedidos.' })
  }
})
app.get('/api/loja/admin/pedidos', requireUser, async (_req, res) => {
  try {
    const snap = await admin.firestore().collection('stores/doce-cacau/public_orders').get()
    const orders = snap.docs.map(d => ({ id: d.id, ...d.data(), proofFileId: d.data().proofFileId || null }))
      .sort((a, b) => {
        const at = a.createdAt?.toMillis ? a.createdAt.toMillis() : 0
        const bt = b.createdAt?.toMillis ? b.createdAt.toMillis() : 0
        return bt - at
      })
    res.setHeader('Cache-Control', 'no-store')
    res.json({ orders })
  } catch (error) {
    console.error('Lista pedidos Loja Virtual:', error)
    res.status(500).json({ error: 'Não foi possível carregar os pedidos da loja.' })
  }
})

app.get('/api/loja/admin/comprovante/:token', requireUser, async (req, res) => {
  try {
    const snap = await admin.firestore().doc(`stores/doce-cacau/public_orders/${String(req.params.token)}`).get()
    if (!snap.exists || !snap.data().proofFileId) return res.status(404).json({ error: 'Este pedido não possui comprovante.' })
    const auth = await loadDriveAuth()
    if (!auth) return res.status(503).json({ error: 'Google Drive não está conectado.' })
    const drive = google.drive({ version: 'v3', auth })
    const fileId = String(snap.data().proofFileId)
    const metadata = await drive.files.get({ fileId, fields: 'id,name,mimeType,parents,trashed' })
    const rootFolder = await getStoreRootFolder(drive)
    const q = `'${rootFolder}' in parents and name = 'Comprovantes Loja Virtual' and mimeType = 'application/vnd.google-apps.folder' and trashed = false`
    const folders = await drive.files.list({ q, fields: 'files(id)', pageSize: 5 })
    const folderId = folders.data.files?.[0]?.id
    if (!folderId || metadata.data.trashed || !(metadata.data.parents || []).includes(folderId) || !['application/pdf','image/jpeg','image/png','image/webp'].includes(metadata.data.mimeType)) return res.status(403).json({ error: 'Comprovante inválido.' })
    const file = await drive.files.get({ fileId, alt: 'media' }, { responseType: 'stream' })
    res.setHeader('Content-Type', metadata.data.mimeType)
    res.setHeader('Content-Disposition', `inline; filename="${String(metadata.data.name || 'comprovante').replace(/["\r\n]/g, '')}"`)
    res.setHeader('Cache-Control', 'no-store')
    file.data.on('error', error => { console.error('Leitura comprovante:', error); if (!res.headersSent) res.status(502).end() })
    file.data.pipe(res)
  } catch (error) {
    console.error('Comprovante administrativo:', error)
    res.status(500).json({ error: 'Não foi possível abrir o comprovante.' })
  }
})


// Estorno administrativo de pedido aprovado da Loja Virtual.
// Toda a operação usa Firebase Admin para não depender das regras do cliente.
app.post('/api/loja/admin/pedidos/:token/estornar', requireUser, async (req, res) => {
  try {
    const token = String(req.params.token || '')
    if (!/^[a-f0-9-]{32,36}$/i.test(token)) return res.status(400).json({ error: 'Identificador do pedido inválido.' })
    const reason = String(req.body.reason || '').trim().slice(0, 300)
    if (!reason) return res.status(400).json({ error: 'Informe o motivo do estorno.' })

    const db = admin.firestore()
    const orderId = `web-${token}`
    const orderRef = db.doc(`stores/doce-cacau/orders/${orderId}`)
    const publicRef = db.doc(`stores/doce-cacau/public_orders/${token}`)
    const memberSnap = await db.doc(`stores/doce-cacau/users/${req.user.uid}`).get()
    const operatorName = String(memberSnap.data()?.name || req.user.name || 'Equipe Doce Cacau')
    const now = new Date().toISOString()

    await db.runTransaction(async tx => {
      const orderSnap = await tx.get(orderRef)
      const publicSnap = await tx.get(publicRef)
      if (!orderSnap.exists) throw new Error('Venda da loja virtual não encontrada.')
      if (!publicSnap.exists) throw new Error('Pedido original da loja virtual não encontrado.')
      const order = orderSnap.data()
      const publicOrder = publicSnap.data()
      if (order.source !== 'loja_virtual' || order.id !== orderId) throw new Error('A venda não corresponde a um pedido da loja virtual.')
      if (order.isCanceled === true) throw new Error('Este pedido já foi estornado.')
      if (publicOrder.internalOrderId !== orderId || publicOrder.status !== 'aprovado') throw new Error('O pedido original não está aprovado ou não está vinculado a esta venda.')

      const items = Array.isArray(order.items) ? order.items : []
      if (!items.length) throw new Error('A venda não possui itens para devolver.')

      const quantities = new Map()
      for (const item of items) {
        const productId = String(item.productId || '')
        const quantity = Number(item.quantity)
        if (!productId || !Number.isInteger(quantity) || quantity <= 0) throw new Error('Há um item inválido na venda.')
        quantities.set(productId, (quantities.get(productId) || 0) + quantity)
      }

      const productEntries = [...quantities.entries()].map(([id, quantity]) => ({
        id, quantity, ref: db.doc(`stores/doce-cacau/products/${id}`)
      }))
      const productSnaps = []
      for (const entry of productEntries) productSnaps.push(await tx.get(entry.ref))
      productSnaps.forEach((snap, index) => {
        if (!snap.exists) throw new Error(`Produto não encontrado: ${productEntries[index].id}.`)
      })

      const batchQuantities = new Map()
      const batchProducts = new Map()
      const legacyItems = []
      for (const item of items) {
        const productId = String(item.productId || '')
        const quantity = Number(item.quantity)
        const allocations = Array.isArray(item.lotAllocations) ? item.lotAllocations : []
        if (!allocations.length) {
          legacyItems.push(item)
          continue
        }
        let allocatedForItem = 0
        for (const allocation of allocations) {
          const batchId = String(allocation.batchId || '')
          const allocatedQuantity = Number(allocation.quantity)
          if (!batchId || !Number.isInteger(allocatedQuantity) || allocatedQuantity <= 0) throw new Error('Há uma alocação FIFO inválida na venda.')
          if (batchProducts.has(batchId) && batchProducts.get(batchId) !== productId) throw new Error('Um mesmo lote FIFO aparece vinculado a produtos diferentes. Estorno bloqueado.')
          batchProducts.set(batchId, productId)
          batchQuantities.set(batchId, (batchQuantities.get(batchId) || 0) + allocatedQuantity)
          allocatedForItem += allocatedQuantity
        }
        if (allocatedForItem !== quantity) throw new Error(`As alocações FIFO do produto ${item.name || productId} não correspondem à quantidade vendida.`)
      }
      const batchEntries = [...batchQuantities.entries()].map(([id, quantity]) => ({
        id, quantity, ref: db.doc(`stores/doce-cacau/stock_batches/${id}`)
      }))
      const batchSnaps = []
      for (const entry of batchEntries) batchSnaps.push(await tx.get(entry.ref))
      batchSnaps.forEach((snap, index) => {
        const entry = batchEntries[index]
        if (!snap.exists) throw new Error(`Lote FIFO ${entry.id} não encontrado. Nenhuma alteração foi aplicada.`)
        const batch = snap.data()
        if (String(batch.productId || '') !== batchProducts.get(entry.id)) throw new Error(`O lote FIFO ${entry.id} não pertence ao produto vendido. Estorno bloqueado.`)
        const remaining = Number(batch.remainingQuantity)
        const initial = Number(batch.initialQuantity)
        const nextRemaining = remaining + entry.quantity
        if (!Number.isFinite(remaining) || remaining < 0 || !Number.isFinite(initial) || initial < 0 || nextRemaining > initial) {
          throw new Error(`A devolução ultrapassaria a quantidade original do lote FIFO ${entry.id}. Estorno bloqueado.`)
        }
      })

      const legacyBatchEntries = legacyItems.map(item => {
        const id = `return-${orderId}-${String(item.productId)}`
        return { id, item, ref: db.doc(`stores/doce-cacau/stock_batches/${id}`) }
      })
      const legacyBatchSnaps = []
      for (const entry of legacyBatchEntries) legacyBatchSnaps.push(await tx.get(entry.ref))
      legacyBatchSnaps.forEach((snap, index) => {
        if (snap.exists) throw new Error('Já existe um lote de devolução para um item sem rastreio FIFO. Confira o histórico antes de continuar.')
      })

      productEntries.forEach((entry, index) => {
        const product = productSnaps[index].data()
        const currentStock = Number(product.stock ?? 0)
        const nextStock = currentStock + entry.quantity
        if (!Number.isFinite(currentStock) || currentStock < 0 || !Number.isFinite(nextStock)) throw new Error(`O estoque atual do produto ${entry.id} está inválido. Estorno bloqueado.`)
        const returnedLegacyBatchIds = legacyBatchEntries
          .filter(batchEntry => String(batchEntry.item.productId) === entry.id)
          .map(batchEntry => batchEntry.id)
        tx.update(entry.ref, {
          stock: nextStock,
          stockBatchIds: [...new Set([...(Array.isArray(product.stockBatchIds) ? product.stockBatchIds : []), ...returnedLegacyBatchIds])],
          outOfStockSince: null, archived: false,
          updatedAt: admin.firestore.FieldValue.serverTimestamp()
        })
        const movementId = `return-${orderId}-${entry.id}`
        tx.create(db.doc(`stores/doce-cacau/stock_movements/${movementId}`), {
          id: movementId, productId: entry.id, productName: String(product.name || entry.id),
          type: 'Entrada', quantity: entry.quantity, date: now, user: operatorName,
          userId: req.user.uid, detail: `Estorno da venda ${orderId.slice(0, 7)}: ${reason}`
        })
      })

      batchEntries.forEach((entry, index) => {
        const batch = batchSnaps[index].data()
        tx.update(entry.ref, {
          remainingQuantity: Math.max(0, Number(batch.remainingQuantity) || 0) + entry.quantity,
          updatedAt: admin.firestore.FieldValue.serverTimestamp()
        })
      })
      legacyBatchEntries.forEach((entry, index) => {
        const item = entry.item
        tx.create(entry.ref, {
          id: entry.id, productId: String(item.productId), productName: String(item.name || ''),
          purchaseId: `return-${orderId}`, purchaseDate: now.slice(0, 10),
          supplier: 'Devolução de venda antiga', initialQuantity: Number(item.quantity),
          remainingQuantity: Number(item.quantity), unitCost: Math.max(0, Number(item.unitCost) || 0),
          source: 'opening', createdAt: now
        })
      })

      tx.update(orderRef, {
        isCanceled: true, canceledAt: now, canceledBy: req.user.uid,
        canceledByName: operatorName, cancelReason: reason,
        updatedAt: admin.firestore.FieldValue.serverTimestamp(),
        updatedBy: req.user.uid, updatedByName: operatorName
      })
      tx.update(publicRef, {
        status: 'cancelado', deliveryStatus: 'Pedido cancelado',
        canceledAt: now, canceledBy: req.user.uid, canceledByName: operatorName,
        cancellationReason: reason, updatedAt: admin.firestore.FieldValue.serverTimestamp()
      })
    })

    res.json({ ok: true, status: 'cancelado' })
  } catch (error) {
    console.error('Estorno pedido Loja Virtual:', error)
    res.status(409).json({ error: error.message || 'Não foi possível estornar o pedido da loja virtual.' })
  }
})

app.patch('/api/loja/admin/pedidos/:token', requireUser, async (req, res) => {
  try {
    const action = String(req.body.action || '')
    if (!['aprovar', 'recusar'].includes(action)) return res.status(400).json({ error: 'Ação inválida.' })
    const db = admin.firestore()
    const publicRef = db.doc(`stores/doce-cacau/public_orders/${String(req.params.token)}`)
    const memberSnap = await db.doc(`stores/doce-cacau/users/${req.user.uid}`).get()
    const operatorName = String(memberSnap.data()?.name || req.user.name || 'Equipe Doce Cacau')
    if (action === 'recusar') {
      await db.runTransaction(async tx => {
        const snap = await tx.get(publicRef)
        if (!snap.exists) throw new Error('Pedido não encontrado.')
        if (snap.data().status !== 'pendente') throw new Error('Este pedido já foi analisado.')
        tx.update(publicRef, { status: 'recusado', deliveryStatus: 'Pedido recusado', reviewedAt: admin.firestore.FieldValue.serverTimestamp(), reviewedBy: req.user.uid, reviewedByName: operatorName, rejectionReason: String(req.body.reason || '').slice(0, 300) })
      })
      return res.json({ ok: true, status: 'recusado' })
    }

    await db.runTransaction(async tx => {
      const publicSnap = await tx.get(publicRef)
      if (!publicSnap.exists) throw new Error('Pedido não encontrado.')
      const publicOrder = publicSnap.data()
      if (publicOrder.status !== 'pendente') throw new Error('Este pedido já foi analisado.')
      const items = Array.isArray(publicOrder.items) ? publicOrder.items : []
      if (!items.length) throw new Error('O pedido não possui produtos.')
      const productRefs = items.map(item => db.doc(`stores/doce-cacau/products/${String(item.productId)}`))
      const productSnaps = []
      for (const ref of productRefs) productSnaps.push(await tx.get(ref))
      const batchQueries = items.map(item => db.collection('stores/doce-cacau/stock_batches').where('productId', '==', String(item.productId)))
      const batchSnaps = []
      for (const batchQuery of batchQueries) batchSnaps.push(await tx.get(batchQuery))
      const now = new Date().toISOString()
      const fifoPlans = items.map((item, index) => {
        const snap = productSnaps[index]
        if (!snap.exists) throw new Error(`Produto não encontrado: ${item.name || 'produto'}.`)
        const product = snap.data()
        const quantity = Number(item.quantity)
        if (product.archived === true || product.isCanceled === true || Number(product.stock) < quantity) throw new Error(`Estoque insuficiente ou produto indisponível: ${item.name || product.name}.`)
        const batches = batchSnaps[index].docs.map(docSnap => ({ id: docSnap.id, ref: docSnap.ref, data: docSnap.data(), remaining: Math.max(0, Number(docSnap.data().remainingQuantity) || 0) })).filter(batch => batch.remaining > 0)
        const available = batches.reduce((sum, batch) => sum + batch.remaining, 0)
        if (available < Number(product.stock)) {
          const missing = Number(product.stock) - available
          const id = `opening-fifo-${String(item.productId)}`
          batches.push({ id, ref: db.doc(`stores/doce-cacau/stock_batches/${id}`), data: { id, productId: String(item.productId), productName: String(product.name || item.name), purchaseId: 'legacy-opening', purchaseDate: '0001-01-01', supplier: 'Saldo anterior à implantação do FIFO', initialQuantity: missing, remainingQuantity: missing, unitCost: Math.max(0, Number(product.cost) || 0), source: 'opening', createdAt: now }, remaining: missing, create: true })
        }
        batches.sort((a,b) => String(a.data.purchaseDate || '').localeCompare(String(b.data.purchaseDate || '')) || String(a.data.createdAt || '').localeCompare(String(b.data.createdAt || '')) || a.id.localeCompare(b.id))
        let pending = quantity
        const allocations = []
        const updates = []
        for (const batch of batches) {
          if (pending <= 0) break
          const take = Math.min(batch.remaining, pending)
          if (take <= 0) continue
          allocations.push({ batchId: batch.id, quantity: take, unitCost: Math.max(0, Number(batch.data.unitCost) || 0), purchaseId: String(batch.data.purchaseId || ''), purchaseDate: String(batch.data.purchaseDate || '') })
          updates.push({ ref: batch.ref, remainingQuantity: batch.remaining - take, create: Boolean(batch.create), data: { ...batch.data, remainingQuantity: batch.remaining - take } })
          pending -= take
        }
        if (pending > 0) throw new Error(`Os lotes de ${item.name || product.name} não cobrem o estoque disponível.`)
        const costTotal = allocations.reduce((sum, lot) => sum + lot.quantity * lot.unitCost, 0)
        return { allocations, updates, unitCost: quantity > 0 ? costTotal / quantity : 0 }
      })
      const paidInAdvance = publicOrder.paymentMethod === 'pix_antecipado'
      const total = Number(publicOrder.total) || 0
      const orderId = `web-${String(req.params.token)}`
      const orderRef = db.doc(`stores/doce-cacau/orders/${orderId}`)
      const existing = await tx.get(orderRef)
      if (existing.exists) throw new Error('Este pedido já foi encaminhado para vendas.')
      const payments = paidInAdvance ? [{ id: `web-${String(req.params.token).slice(0, 12)}`, amount: total, method: 'Pix', date: now, user: operatorName, userId: req.user.uid }] : []
      const notes = [
        publicOrder.customer?.fulfillment === 'entrega' ? `Entrega: ${publicOrder.customer.address || ''}` : 'Retirada na loja',
        publicOrder.customer?.reference ? `Referência: ${publicOrder.customer.reference}` : '',
        publicOrder.customer?.notes ? `Observações do cliente: ${publicOrder.customer.notes}` : '',
        `Pedido da Loja Virtual: ${publicOrder.orderNumber}`
      ].filter(Boolean).join(' | ')
      const order = {
        id: orderId, customer: String(publicOrder.customer?.name || 'Cliente da loja'), phone: String(publicOrder.customer?.phone || ''),
        items: items.map((item,index) => ({ productId: String(item.productId), name: String(item.name || ''), barcode: String(item.barcode || ''), quantity: Number(item.quantity), unitPrice: Number(item.unitPrice), unitCost: fifoPlans[index].unitCost, lotAllocations: fifoPlans[index].allocations })),
        total, subtotal: Number(publicOrder.subtotal) || total, deliveryFee: Number(publicOrder.deliveryFee) || 0,
        paymentStatus: paidInAdvance ? 'Pago' : 'A pagar', deliveryStatus: 'Reservado', paid: paidInAdvance ? total : 0,
        payments, seller: 'Loja Virtual', createdAt: now,
        pickupDate: publicOrder.customer?.fulfillment === 'entrega' ? 'Entrega' : 'Retirada', notes,
        createdBy: req.user.uid, createdByName: operatorName, source: 'loja_virtual', publicOrderNumber: publicOrder.orderNumber
      }
      productSnaps.forEach((snap, index) => {
        const item = items[index]
        const product = snap.data()
        const nextStock = Number(product.stock) - Number(item.quantity)
        tx.update(productRefs[index], { stock: nextStock, stockBatchIds: [...new Set([...(Array.isArray(product.stockBatchIds) ? product.stockBatchIds : []), ...batchSnaps[index].docs.map(batchDoc => batchDoc.id), ...fifoPlans[index].updates.map(update => update.ref.id)])], outOfStockSince: nextStock > 0 ? null : product.outOfStockSince || now, updatedAt: admin.firestore.FieldValue.serverTimestamp() })
        fifoPlans[index].updates.forEach(update => {
          if (update.create) tx.set(update.ref, update.data)
          else tx.update(update.ref, { remainingQuantity: update.remainingQuantity, updatedAt: admin.firestore.FieldValue.serverTimestamp() })
        })
        const movementId = `web-${String(req.params.token).slice(0, 10)}-${index}`
        tx.set(db.doc(`stores/doce-cacau/stock_movements/${movementId}`), {
          id: movementId, productId: snap.id, productName: String(product.name || item.name), type: 'Reserva', quantity: Number(item.quantity),
          date: now, user: operatorName, userId: req.user.uid, detail: `Pedido Loja Virtual ${publicOrder.orderNumber}`
        })
      })
      tx.create(orderRef, order)
      tx.update(publicRef, { status: 'aprovado', deliveryStatus: 'Encaminhado para entrega', reviewedAt: admin.firestore.FieldValue.serverTimestamp(), reviewedBy: req.user.uid, reviewedByName: operatorName, internalOrderId: orderId })
    })
    res.json({ ok: true, status: 'aprovado' })
  } catch (error) {
    console.error('Análise pedido Loja Virtual:', error)
    res.status(409).json({ error: error.message || 'Não foi possível analisar o pedido.' })
  }
})

app.post('/api/loja/rascunhos/:token/finalizar', async (req, res) => {
  try {
    if (!firebaseReady) return res.status(503).json({ error: 'Serviço temporariamente indisponível.' })
    const db = admin.firestore()
    const ref = publicDraftRef(String(req.params.token))
    const snap = await ref.get()
    if (!snap.exists) return res.status(404).json({ error: 'Pedido salvo não encontrado.' })
    const draft = snap.data()
    if (draft.status === 'finalizado') return res.json({ ok: true, orderNumber: draft.orderNumber })
    const settingsSnap = await db.doc('stores/doce-cacau/settings/loja-virtual').get()
    const s = settingsSnap.exists ? settingsSnap.data() : {}
    if (s.enabled !== true) return res.status(409).json({ error: 'A loja está temporariamente fechada.' })
    const customer = sanitizeCustomer(draft.customer)
    if (!customer.name || customer.phone.replace(/\D/g, '').length < 10) return res.status(400).json({ error: 'Informe nome e telefone válidos.' })
    if (customer.fulfillment === 'entrega' && (!s.allowDelivery || !customer.address)) return res.status(400).json({ error: 'Entrega indisponível ou endereço incompleto.' })
    if (customer.fulfillment === 'retirada' && s.allowPickup === false) return res.status(400).json({ error: 'Retirada indisponível.' })
    if (customer.payment === 'dinheiro' && s.allowCashOnDelivery !== true) return res.status(400).json({ error: 'Pagamento em dinheiro indisponível.' })
    if (customer.payment === 'pix_antecipado' && (s.allowPixAdvance !== true || !draft.proofFileId)) return res.status(400).json({ error: 'Pix antecipado exige comprovante anexado.' })
    if (customer.payment === 'cartao' && !(s.allowCardOnDelivery === true || (s.allowCardOnDelivery === undefined && s.allowPixOnDelivery === true))) return res.status(400).json({ error: 'Pagamento com cartão na entrega/retirada indisponível.' })
    const items = await validatePublicItems(draft.items)
    const subtotal = items.reduce((sum, item) => sum + item.lineTotal, 0)
    const deliveryFee = customer.fulfillment === 'entrega' ? Math.max(0, Number(s.deliveryFee) || 0) : 0
    const total = subtotal + deliveryFee
    const orderNumber = `DC-${String(req.params.token).slice(0, 7).toUpperCase()}`
    const orderRef = db.doc(`stores/doce-cacau/public_orders/${String(req.params.token)}`)
    const order = {
      orderNumber, source: 'loja_virtual', customer, items, subtotal, deliveryFee, total,
      paymentMethod: customer.payment, paymentStatus: customer.payment === 'pix_antecipado' ? 'Aguardando conferência' : 'Aguardando pagamento',
      deliveryStatus: 'Aguardando confirmação', proofFileId: draft.proofFileId || null,
      proofFileName: draft.proofFileName || '', status: 'pendente',
      createdAt: admin.firestore.FieldValue.serverTimestamp(), draftToken: String(req.params.token)
    }
    const result = await db.runTransaction(async tx => {
      const current = await tx.get(ref)
      if (!current.exists) throw new Error('Pedido salvo não encontrado.')
      if (current.data().status === 'finalizado') return { orderNumber: current.data().orderNumber, alreadyFinalized: true }
      const existingOrder = await tx.get(orderRef)
      if (!existingOrder.exists) tx.create(orderRef, order)
      tx.update(ref, { status: 'finalizado', orderNumber, updatedAt: admin.firestore.FieldValue.serverTimestamp() })
      return { orderNumber, alreadyFinalized: false }
    })
    if (!result.alreadyFinalized) await notifyAdminsOfNewPublicOrder(result.orderNumber)
    res.status(result.alreadyFinalized ? 200 : 201).json({ ok: true, orderNumber: result.orderNumber })
  } catch (error) {
    console.error('Finalização pedido público:', error)
    res.status(400).json({ error: error.message || 'Não foi possível finalizar o pedido.' })
  }
})


// Exportação usada pela função serverless da Vercel.
export default app

// Mantém o servidor HTTP local para npm run server / npm run dev:all.
if (process.env.VERCEL !== '1' && process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  app.listen(PORT, '127.0.0.1', () => console.log(`API local Doce Cacau em http://127.0.0.1:${PORT}`))
}