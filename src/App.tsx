import { useCallback, useEffect, useMemo, useState } from 'react'
import { jsPDF } from 'jspdf'
import QRCode from 'qrcode'
import {
  LayoutDashboard, Package, ShoppingCart, ClipboardList, Users, BarChart3, Search, Bell,
  Plus, ScanBarcode, LogOut, Menu, X, TrendingUp, AlertTriangle, Wallet,
  CalendarDays, Trash2, Check, Pencil, Minus, RefreshCw, PackagePlus, Store, FileSpreadsheet, FileText, Eye, Undo2
} from 'lucide-react'
import type { Movement, Order, OrderItem, PaymentRecord, Product, StoreData } from './types'
import { dateNow, loadStore, money, saveStore, uid } from './lib/store'
import { auth, db, firebaseReady, teamAuth, enableAdminPush } from './lib/firebase'
import { onAuthStateChanged, signInWithEmailAndPassword, signOut, createUserWithEmailAndPassword, updateProfile } from 'firebase/auth'
import {
  collection, onSnapshot, setDoc, doc, getDoc, getDocs, runTransaction, serverTimestamp, query, where
} from 'firebase/firestore'
import Modal from './components/Modal'
import Scanner from './components/Scanner'
import LojaVirtual from './loja-virtual/LojaVirtual'
import PedidosLojaAdmin from './loja-virtual/PedidosLojaAdmin'
import CacauShowImport from './components/CacauShowImport'
import { defaultLojaVirtualSettings, type LojaVirtualSettings } from './loja-virtual/types'

type Page = 'dashboard'|'products'|'catalogo'|'pos'|'orders'|'stock'|'finance'|'reports'|'users'|'loja'|'pedidos-loja'
type TeamUser = { uid:string; name:string; email:string; role?:string; active?:boolean; lastLoginAt?:any; createdAt?:any }
type StockPurchaseItem = { productId:string; productName:string; quantity:number; unitCost:number; totalCost:number; batchId:string; salePrice?:number }
type StockPurchase = { id:string; date:string; supplier:string; invoice:string; notes:string; total:number; items:StockPurchaseItem[]; createdBy:string; createdByName:string }
type StockBatch = { id:string; productId:string; productName:string; purchaseId:string; purchaseDate:string; supplier:string; initialQuantity:number; remainingQuantity:number; unitCost:number; source:'purchase'|'opening'; createdAt:string }
type LotAllocation = { batchId:string; quantity:number; unitCost:number; purchaseId:string; purchaseDate:string }
type FifoBatchDoc = { id:string; ref:any; data:any }

function planFifoAllocation(productId:string,productName:string,stock:number,unitCost:number,quantity:number,batches:FifoBatchDoc[],fallbackId:string){
  const normalized=batches.map(batch=>({...batch,remaining:Math.max(0,Number(batch.data.remainingQuantity)||0)})).filter(batch=>batch.remaining>0)
  const available=normalized.reduce((sum,batch)=>sum+batch.remaining,0)
  if(available<stock){
    const missing=stock-available
    normalized.push({id:fallbackId,ref:null,data:{id:fallbackId,productId,productName,purchaseId:'legacy-opening',purchaseDate:'0001-01-01',supplier:'Saldo anterior à implantação do FIFO',initialQuantity:missing,remainingQuantity:missing,unitCost:Math.max(0,unitCost),source:'opening',createdAt:new Date().toISOString()},remaining:missing})
  }
  normalized.sort((a,b)=>String(a.data.purchaseDate||'').localeCompare(String(b.data.purchaseDate||''))||String(a.data.createdAt||'').localeCompare(String(b.data.createdAt||''))||a.id.localeCompare(b.id))
  let pending=quantity
  const allocations:LotAllocation[]=[]
  const updates:{batchId:string;ref:any;remainingQuantity:number;createData?:any}[]=[]
  for(const batch of normalized){
    if(pending<=0)break
    const take=Math.min(batch.remaining,pending)
    if(take<=0)continue
    allocations.push({batchId:batch.id,quantity:take,unitCost:Math.max(0,Number(batch.data.unitCost)||0),purchaseId:String(batch.data.purchaseId||''),purchaseDate:String(batch.data.purchaseDate||'')})
    updates.push({batchId:batch.id,ref:batch.ref,remainingQuantity:batch.remaining-take,...(!batch.ref?{createData:{...batch.data,remainingQuantity:batch.remaining-take}}:{})})
    pending-=take
  }
  if(pending>0)throw new Error(`Os lotes de ${productName} não cobrem o estoque disponível. Confira o saldo antes de vender.`)
  const totalCost=allocations.reduce((sum,lot)=>sum+lot.quantity*lot.unitCost,0)
  return {allocations,updates,unitCost:quantity>0?totalCost/quantity:0}
}

function sumOrderPayments(order: Pick<Order,'payments'>): number {
  return (order.payments||[]).reduce((sum,payment)=> {
    const amount=Number(payment.amount)
    return sum+(Number.isFinite(amount)&&amount>0?amount:0)
  },0)
}
function getOrderPaymentStatus(order: Pick<Order,'total'|'payments'>): Order['paymentStatus'] {
  const received=sumOrderPayments(order)
  return received>=Number(order.total)-0.001?'Pago':received>0?'Parcial':'A pagar'
}

function formatCurrencyInput(value:number):string {
  return (Number.isFinite(value)?Math.max(0,value):0).toLocaleString('pt-BR',{minimumFractionDigits:2,maximumFractionDigits:2})
}
function CurrencyInput({value,onChange,max,className}:{value:number;onChange:(value:number)=>void;max?:number;className?:string}) {
  return <input className={className} type="text" inputMode="decimal" value={formatCurrencyInput(value)} onChange={e=>{
    const digits=e.target.value.replace(/\D/g,'')
    const parsed=digits?Number(digits)/100:0
    const safeValue=Number.isFinite(parsed)?Math.max(0,parsed):0
    onChange(Math.min(max??Number.MAX_SAFE_INTEGER,safeValue))
  }} />
}

const nav = [
  {id:'dashboard',label:'Visão geral',icon:LayoutDashboard},
  {id:'products',label:'Produtos',icon:Package},
  {id:'catalogo',label:'Catálogo',icon:FileText},
  {id:'pos',label:'Frente de caixa',icon:ShoppingCart},
  {id:'orders',label:'Vendas e reservas',icon:ClipboardList},
  {id:'stock',label:'Estoque',icon:PackagePlus},
  {id:'finance',label:'Financeiro',icon:Wallet},
  {id:'reports',label:'Relatórios',icon:BarChart3},
  {id:'users',label:'Equipe',icon:Users},
  {id:'loja',label:'Loja virtual',icon:Store},
  {id:'pedidos-loja',label:'Pedidos da loja',icon:ClipboardList}
] as const
const blank: StoreData = { products:[], orders:[], movements:[] }

export default function App() {
  const [data,setData] = useState<StoreData>(loadStore)
  const [lojaSettings,setLojaSettings] = useState<LojaVirtualSettings>(defaultLojaVirtualSettings)
  const [newPublicOrders,setNewPublicOrders] = useState(0)
  const [pushBusy,setPushBusy] = useState(false)
  const [pushEnabled,setPushEnabled] = useState(false)
  const [page,setPage] = useState<Page>(() => new URLSearchParams(window.location.search).get('page') === 'pedidos-loja' ? 'pedidos-loja' : 'dashboard')
  const [user,setUser] = useState({name:'Administrador',email:'admin@docecacau.local'})
  const [logged,setLogged] = useState(!firebaseReady)
  const [loginEmail,setLoginEmail] = useState('')
  const [loginPass,setLoginPass] = useState('')
  const [loginError,setLoginError] = useState('')
  const [teamUsers,setTeamUsers] = useState<TeamUser[]>([])
  const [newTeamName,setNewTeamName] = useState('')
  const [newTeamEmail,setNewTeamEmail] = useState('')
  const [newTeamPassword,setNewTeamPassword] = useState('')
  const [profileName,setProfileName] = useState('')
  const [selectedTeamUser,setSelectedTeamUser] = useState<TeamUser|null>(null)
  const [savingProfile,setSavingProfile] = useState(false)
  const [creatingTeamUser,setCreatingTeamUser] = useState(false)
  const [mobileOpen,setMobileOpen] = useState(false)
  const [modal,setModal] = useState<'product'|'scanner'|'stock'|'order'|null>(null)
  const [purchaseModal,setPurchaseModal] = useState(false)
  const [selectedPurchase,setSelectedPurchase] = useState<StockPurchase|null>(null)
  const [purchases,setPurchases] = useState<StockPurchase[]>([])
  const [reportView,setReportView] = useState<'general'|'purchases'>('general')
  const [productSalesFilter,setProductSalesFilter] = useState('')
  const [stockBatches,setStockBatches] = useState<StockBatch[]>([])
  const [scannerOpen,setScannerOpen] = useState(false)
  const [scannedBarcode,setScannedBarcode] = useState('')
  const [editing,setEditing] = useState<Product|null>(null)
  const [search,setSearch] = useState('')
  const [pickerOpen,setPickerOpen] = useState(false)
  const [toast,setToast] = useState('')
  const [catalogProgress,setCatalogProgress] = useState<{current:number;total:number}|null>(null)
  const [cart,setCart] = useState<OrderItem[]>([])
  const [scanTarget,setScanTarget] = useState<'product'|'cart'>('product')
  const [paymentOrder,setPaymentOrder] = useState<Order|null>(null)
  const [orderEditor,setOrderEditor] = useState<Order|null>(null)
  const [orderDetails,setOrderDetails] = useState<Order|null>(null)
  const [cancelTarget,setCancelTarget] = useState<Order|null>(null)
  const [financeRange,setFinanceRange] = useState<'today'|'7days'|'30days'|'all'>('today')
  const todayISO = new Date().toLocaleDateString('en-CA')
  const firstDayISO = `${todayISO.slice(0,8)}01`
  const [reportFrom,setReportFrom] = useState(firstDayISO)
  const [reportTo,setReportTo] = useState(todayISO)

  useEffect(()=>{ if(!firebaseReady) saveStore(data) },[data])
  useEffect(()=>{
    if(!auth) return
    return onAuthStateChanged(auth, async u=>{
      if(u){
        // O nome salvo no cadastro da equipe é a fonte principal.
        // O displayName do Authentication e o e-mail são apenas alternativas.
        let displayName = u.displayName || u.email?.split('@')[0] || 'Usuário'
        if(db){
          const userRef=doc(db,'stores','doce-cacau','users',u.uid)
          try{
            const profileSnap=await getDoc(userRef)
            const savedName=profileSnap.exists()?String(profileSnap.data().name||'').trim():''
            if(savedName) displayName=savedName
          }catch(e){
            console.error('Não foi possível carregar o nome do perfil:',e)
          }
          await setDoc(userRef,{
            uid:u.uid,name:displayName,email:u.email||'',role:'Administrador',
            lastLoginAt:serverTimestamp(),lastLoginName:displayName
          },{merge:true}).catch(e=>notify('Não foi possível atualizar o perfil: '+e.message))
        }
        setUser({name:displayName,email:u.email||''})
        setProfileName(displayName)
        setLogged(true)
      } else {
        setLogged(false)
        setData(blank)
      }
    })
  },[])
  useEffect(()=>{
    if(!db || !logged) return
    const unsubs = [
      onSnapshot(collection(db,'stores','doce-cacau','products'), snap=>{
        const now=Date.now()
        const products=snap.docs.map(d=>({...d.data(),id:d.id} as Product))
        // A contagem começa quando o sistema identifica estoque zero. Produtos antigos
        // sem a data recebem a data de início agora, evitando arquivamento retroativo.
        products.forEach(product=>{
          if(product.archived) return
          const ref=doc(db!,'stores','doce-cacau','products',product.id)
          if(Number(product.stock)>0 && product.outOfStockSince){
            void setDoc(ref,{outOfStockSince:null},{merge:true})
          } else if(Number(product.stock)<=0 && !product.outOfStockSince){
            void setDoc(ref,{outOfStockSince:new Date(now).toISOString()},{merge:true})
          } else if(Number(product.stock)<=0 && product.outOfStockSince && now-new Date(product.outOfStockSince).getTime()>=90*24*60*60*1000){
            void setDoc(ref,{archived:true,archivedAt:new Date(now).toISOString(),archiveReason:'Sem estoque por mais de 90 dias'},{merge:true})
          }
        })
        setData(old=>({...old,products}))
      }, e=>notify('Erro ao carregar produtos: '+e.message)),
      onSnapshot(collection(db,'stores','doce-cacau','orders'), snap=>{
        setData(old=>({...old,orders:snap.docs.map(d=>{const raw={...d.data(),id:d.id} as Order;const paid=sumOrderPayments(raw);return {...raw,paid,paymentStatus:getOrderPaymentStatus(raw)}}).sort((a,b)=>b.createdAt.localeCompare(a.createdAt))}))
      }, e=>notify('Erro ao carregar pedidos: '+e.message)),
      onSnapshot(collection(db,'stores','doce-cacau','stock_movements'), snap=>{
        setData(old=>({...old,movements:snap.docs.map(d=>({...d.data(),id:d.id} as Movement)).sort((a,b)=>b.date.localeCompare(a.date))}))
      }, e=>notify('Erro ao carregar estoque: '+e.message)),
      onSnapshot(collection(db,'stores','doce-cacau','stock_purchases'), snap=>{
        setPurchases(snap.docs.map(d=>({...d.data(),id:d.id} as StockPurchase)).sort((a,b)=>b.date.localeCompare(a.date)))
      }, e=>notify('Erro ao carregar compras: '+e.message)),
      onSnapshot(collection(db,'stores','doce-cacau','stock_batches'), snap=>{
        setStockBatches(snap.docs.map(d=>({...d.data(),id:d.id} as StockBatch)))
      }, e=>notify('Erro ao carregar lotes: '+e.message)),
      onSnapshot(collection(db,'stores','doce-cacau','users'), snap=>{
        setTeamUsers(snap.docs.map(d=>({...d.data(),uid:d.id} as TeamUser)).sort((a,b)=>(a.name||'').localeCompare(b.name||'')))
      }, e=>notify('Erro ao carregar equipe: '+e.message)),
      onSnapshot(doc(db,'stores','doce-cacau','settings','loja-virtual'), snap=>{
        if(snap.exists()) setLojaSettings({...defaultLojaVirtualSettings,...snap.data()} as LojaVirtualSettings)
      }, e=>notify('Erro ao carregar configurações da loja: '+e.message))
    ]
    return ()=>unsubs.forEach(unsub=>unsub())
  },[logged])
  // Reavalia produtos sem estoque periodicamente enquanto o sistema estiver aberto.
  // O snapshot continua fazendo a verificação imediata ao carregar/alterar produtos.
  useEffect(()=>{
    if(!db || !logged) return
    const archiveExpiredProducts=async()=>{
      const now=Date.now()
      const expired=data.products.filter(p=>!p.archived&&Number(p.stock)<=0&&p.outOfStockSince&&now-new Date(p.outOfStockSince).getTime()>=90*24*60*60*1000)
      await Promise.all(expired.map(p=>setDoc(doc(db!,'stores','doce-cacau','products',p.id),{archived:true,archivedAt:new Date(now).toISOString(),archiveReason:'Sem estoque por 90 dias'},{merge:true}).catch(e=>console.error('Falha ao arquivar produto:',p.id,e))))
    }
    void archiveExpiredProducts()
    const timer=window.setInterval(()=>void archiveExpiredProducts(),60*1000)
    return ()=>window.clearInterval(timer)
  },[logged,data.products])
  const getAdminToken = useCallback(async () => {
    const token = await auth?.currentUser?.getIdToken()
    if (!token) throw new Error('Sua sessão expirou. Entre novamente no sistema.')
    return token
  }, [])
  const refreshNewPublicOrders = useCallback(async () => {
    if (!auth?.currentUser) return
    try {
      const token = await getAdminToken()
      const response = await fetch('/api/loja/admin/pedidos/contagem', { headers: { Authorization: `Bearer ${token}` }, cache: 'no-store' })
      if (response.ok) { const result = await response.json(); setNewPublicOrders(Math.max(0, Number(result.pending) || 0)) }
    } catch (error) { console.warn('Não foi possível atualizar a contagem de novos pedidos:', error) }
  }, [getAdminToken])
  useEffect(() => {
    if (!logged || !auth?.currentUser) { setNewPublicOrders(0); return }
    void refreshNewPublicOrders()
    const timer = window.setInterval(() => void refreshNewPublicOrders(), 20000)
    return () => window.clearInterval(timer)
  }, [logged, refreshNewPublicOrders])
  useEffect(() => { if (page === 'pedidos-loja') void refreshNewPublicOrders() }, [page, refreshNewPublicOrders])
  async function activatePushNotifications() {
    setPushBusy(true)
    try {
      const pushToken = await enableAdminPush()
      const idToken = await getAdminToken()
      const response = await fetch('/api/admin/push-token', {
        method: 'POST', headers: { Authorization: `Bearer ${idToken}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ token: pushToken })
      })
      const result = await response.json().catch(() => ({}))
      if (!response.ok) throw new Error(result.error || 'Não foi possível registrar este dispositivo.')
      setPushEnabled(true)
      notify('Notificações ativadas neste dispositivo.')
    } catch (error) { notify(error instanceof Error ? error.message : 'Falha ao ativar notificações.') }
    finally { setPushBusy(false) }
  }
  async function saveLojaSettings(settings:LojaVirtualSettings){
    if(!db || !auth?.currentUser) throw new Error('É necessário estar autenticado para salvar as configurações.')
    await setDoc(doc(db,'stores','doce-cacau','settings','loja-virtual'),{...settings,updatedAt:serverTimestamp(),updatedBy:auth.currentUser.uid},{merge:true})
    setLojaSettings(settings)
  }
  async function persist(next:StoreData) {
    // Mantido apenas como fallback local; no Firebase cada operação grava
    // documentos próprios para evitar sobrescrever o banco inteiro.
    setData(next)
    if(!firebaseReady) saveStore(next)
  }
  function notify(msg:string){setToast(msg);window.setTimeout(()=>setToast(''),3200)}
  async function login(e:React.FormEvent){
    e.preventDefault();setLoginError('')
    try { if(auth){const c=await signInWithEmailAndPassword(auth,loginEmail,loginPass);setUser({name:c.user.email?.split('@')[0]||'Usuário',email:c.user.email||''});setLogged(true)} }
    catch {setLoginError('E-mail ou senha inválidos.')}
  }
  async function logout(){if(auth)await signOut(auth);else setLogged(false)}
  async function saveOwnProfile(e:React.FormEvent){
    e.preventDefault()
    const name=profileName.trim()
    const current=auth?.currentUser
    const target=selectedTeamUser
    if(!name||!current||!target){notify('Selecione um usuário para editar.');return}
    setSavingProfile(true)
    try{
      if(target.uid===current.uid){
        await updateProfile(current,{displayName:name})
        setUser(old=>({...old,name}))
      }
      if(db){
        await setDoc(doc(db,'stores','doce-cacau','users',target.uid),{
          uid:target.uid,name,email:target.email,role:'Administrador',active:true,
          updatedAt:serverTimestamp(),updatedBy:current.uid,updatedByName:user.name
        },{merge:true})
      }
      setSelectedTeamUser(old=>old?({...old,name}):old)
      notify('Nome atualizado com sucesso!')
    }catch(err){notify('Não foi possível atualizar o nome: '+(err as Error).message)}
    finally{setSavingProfile(false)}
  }
  async function addTeamUser(e:React.FormEvent){
    e.preventDefault()
    const name=newTeamName.trim(), email=newTeamEmail.trim().toLowerCase(), password=newTeamPassword
    if(!name||!email||password.length<6){notify('Informe nome, e-mail e senha com pelo menos 6 caracteres.');return}
    setCreatingTeamUser(true)
    try{
      const credential=await createUserWithEmailAndPassword(teamAuth,email,password)
      await updateProfile(credential.user,{displayName:name})
      if(db){
        await setDoc(doc(db,'stores','doce-cacau','users',credential.user.uid),{
          uid:credential.user.uid,name,email,role:'Administrador',active:true,
          createdAt:serverTimestamp(),createdBy:auth?.currentUser?.uid||null,
          createdByName:user.name,lastLoginAt:null
        })
      }
      await signOut(teamAuth)
      setNewTeamName('');setNewTeamEmail('');setNewTeamPassword('')
      notify('Administrador cadastrado! Ele já pode entrar com seu próprio e-mail e senha.')
    }catch(err){
      await signOut(teamAuth).catch(()=>{})
      const code=(err as {code?:string}).code
      const message=code==='auth/email-already-in-use'?'Este e-mail já possui uma conta no Firebase.':code==='auth/weak-password'?'A senha precisa ter pelo menos 6 caracteres.':(err as Error).message
      notify('Não foi possível cadastrar: '+message)
    }finally{setCreatingTeamUser(false)}
  }
  function openProduct(p?:Product){setScannedBarcode('');setEditing(p||null);setModal('product')}
  function addMovement(product:Product,type:Movement['type'],quantity:number,detail:string){
    return {id:uid(),productId:product.id,productName:product.name,type,quantity,date:dateNow(),user:user.name,detail}
  }
  async function saveProduct(p:Product){
    const old=data.products.find(x=>x.id===p.id)
    try {
      if(db && auth?.currentUser){
        const ref=doc(db,'stores','doce-cacau','products',p.id)
        await runTransaction(db,async tx=>{
          const snap=await tx.get(ref)
          if(snap.exists()){
            const current=snap.data() as Product
            const delta=p.stock-Number(current.stock||0)
            const batchIds=(Array.isArray((current as any).stockBatchIds)&&(current as any).stockBatchIds.length?(current as any).stockBatchIds:stockBatches.filter(batch=>batch.productId===p.id).map(batch=>batch.id)) as string[]
            const batchRefs=[...new Set(batchIds)].map(id=>doc(db!,'stores','doce-cacau','stock_batches',id))
            const batchSnaps=await Promise.all(batchRefs.map(batchRef=>tx.get(batchRef)))
            const nextBatchIds=[...(Array.isArray((current as any).stockBatchIds)?(current as any).stockBatchIds:[]),...batchRefs.map(batchRef=>batchRef.id)]
            if(delta<0){
              const batches=batchSnaps.map(batch=>batch.exists()?({id:batch.id,ref:batch.ref,data:batch.data()}):null).filter(Boolean) as FifoBatchDoc[]
              const plan=planFifoAllocation(p.id,p.name,Number(current.stock)||0,Number(current.cost)||0,Math.abs(delta),batches,`opening-fifo-${p.id}`)
              plan.updates.forEach(update=>{const batchRef=update.ref||doc(db!,'stores','doce-cacau','stock_batches',update.batchId);if(update.createData)tx.set(batchRef,update.createData);else tx.update(batchRef,{remainingQuantity:update.remainingQuantity,updatedAt:serverTimestamp()})})
              nextBatchIds.push(...plan.updates.map(update=>update.batchId))
            }else if(delta>0){
              const batchId=`adjustment-${uid()}`
              tx.set(doc(db!,'stores','doce-cacau','stock_batches',batchId),{id:batchId,productId:p.id,productName:p.name,purchaseId:`adjustment-${batchId}`,purchaseDate:dateNow(),supplier:'Ajuste pelo cadastro do produto',initialQuantity:delta,remainingQuantity:delta,unitCost:Math.max(0,Number(p.cost)||0),source:'opening',createdAt:dateNow(),note:'Ajuste de estoque pelo cadastro do produto'})
              nextBatchIds.push(batchId)
            }
            tx.set(ref,{...p,stockBatchIds:[...new Set(nextBatchIds)],outOfStockSince:p.stock>0?null:(Number(current.stock)>0?new Date().toISOString():(current as any).outOfStockSince||new Date().toISOString()),archived:false,updatedAt:serverTimestamp(),updatedBy:auth!.currentUser!.uid,updatedByName:user.name})
            if(delta!==0){
              const movement=addMovement({...p,stock:Number(current.stock||0)},delta>0?'Entrada':'Ajuste',Math.abs(delta),'Ajuste de estoque pelo cadastro do produto')
              tx.set(doc(db!,'stores','doce-cacau','stock_movements',movement.id),movement)
            }
          } else {
            const initialBatchId=`opening-${p.id}`
            tx.set(ref,{...p,stockBatchIds:p.stock>0?[initialBatchId]:[],outOfStockSince:p.stock>0?null:new Date().toISOString(),archived:false,createdAt:serverTimestamp(),updatedAt:serverTimestamp(),createdBy:auth!.currentUser!.uid,createdByName:user.name})
            if(p.stock>0){
              tx.set(doc(db!,'stores','doce-cacau','stock_batches',initialBatchId),{id:initialBatchId,productId:p.id,productName:p.name,purchaseId:'opening-stock',purchaseDate:dateNow(),supplier:'Estoque inicial',initialQuantity:p.stock,remainingQuantity:p.stock,unitCost:Math.max(0,Number(p.cost)||0),source:'opening',createdAt:dateNow()})
              const movement=addMovement(p,'Entrada',p.stock,'Estoque inicial')
              tx.set(doc(db!,'stores','doce-cacau','stock_movements',movement.id),movement)
            }
          }
        })
      } else {
        const next={...data,products:old?data.products.map(x=>x.id===p.id?p:x):[p,...data.products]}
        if(!old && p.stock>0) next.movements=[addMovement(p,'Entrada',p.stock,'Estoque inicial'),...data.movements]
        await persist(next)
      }
      setModal(null);notify('Produto salvo no banco de dados.')
    } catch(e) { notify('Não foi possível salvar o produto: '+(e as Error).message) }
  }
  async function deleteProduct(product:Product){
    if(!auth?.currentUser){notify('Entre no sistema para excluir um produto.');return}
    try{
      const token=await auth.currentUser.getIdToken()
      const response=await fetch(`/api/admin/products/${encodeURIComponent(product.id)}`,{method:'DELETE',headers:{Authorization:`Bearer ${token}`,'Content-Type':'application/json'},body:JSON.stringify({confirm:true})})
      const result=await response.json().catch(()=>null)
      if(!response.ok)throw new Error(result?.error||'Não foi possível excluir o produto.')
      setModal(null);setEditing(null)
      notify('Produto excluído com sucesso.')
    }catch(error){notify((error as Error).message)}
  }

  async function createProductForPurchase(input:{name:string;category:string;brand:string;barcode:string;price:number;unitCost:number;cacauShowCode?:string}):Promise<Product>{
    const product:Product={id:uid(),name:input.name.trim(),category:input.category.trim()||'Bombons',brand:input.brand.trim()||'Sem marca',barcode:input.barcode.trim(),cacauShowCode:input.cacauShowCode?.trim()||undefined,cost:input.unitCost,price:input.price,stock:0,minStock:2,expiry:'',image:''}
    if(!product.name)throw new Error('Informe o nome do produto.')
    if(!Number.isFinite(product.price)||product.price<0)throw new Error('Informe um preço de venda válido.')
    if(db&&auth?.currentUser){
      await setDoc(doc(db,'stores','doce-cacau','products',product.id),{...product,outOfStockSince:new Date().toISOString(),archived:false,createdAt:serverTimestamp(),updatedAt:serverTimestamp(),createdBy:auth.currentUser.uid,createdByName:user.name})
    }else{
      await persist({...data,products:[product,...data.products]})
    }
    setData(old=>({...old,products:[product,...old.products.filter(p=>p.id!==product.id)]}))
    return product
  }

  async function saveStockPurchase(payload:{date:string;supplier:string;invoice:string;notes:string;items:{productId:string;quantity:number;unitCost:number;salePrice:number}[]}){
    if(!payload.items.length){notify('Adicione pelo menos um produto à compra.');return}
    const grouped=new Map<string,{quantity:number;unitCost:number;salePrice:number}>()
    for(const item of payload.items){
      if(!item.productId||!Number.isInteger(item.quantity)||item.quantity<=0||!Number.isFinite(item.unitCost)||item.unitCost<0||!Number.isFinite(item.salePrice)||item.salePrice<0){notify('Confira os produtos, as quantidades e os custos informados.');return}
      if(grouped.has(item.productId)){
        const duplicate=data.products.find(product=>product.id===item.productId)?.name||'Este produto'
        notify(`${duplicate} já foi adicionado a esta compra. Edite o item existente em vez de adicioná-lo novamente.`)
        return
      }
      grouped.set(item.productId,{quantity:item.quantity,unitCost:item.unitCost,salePrice:item.salePrice})
    }
    const purchaseId=uid(), createdAt=dateNow(), purchaseItems:StockPurchaseItem[]=[]
    const total=[...grouped.values()].reduce((sum,item)=>sum+item.quantity*item.unitCost,0)
    try{
      if(db&&auth?.currentUser){
        await runTransaction(db,async tx=>{
          purchaseItems.length=0
          const entries=[...grouped.entries()]
          const productRefs=entries.map(([productId])=>doc(db!,'stores','doce-cacau','products',productId))
          const productSnaps=await Promise.all(productRefs.map(ref=>tx.get(ref)))
          // O lote inicial usa um ID determinístico por produto. Assim, a leitura
          // transacional evita criar o estoque inicial duas vezes em compras concorrentes.
          const openingRefs=entries.map(([productId])=>doc(db!,'stores','doce-cacau','stock_batches',`opening-${productId}`))
          const openingSnaps=await Promise.all(openingRefs.map(ref=>tx.get(ref)))
          entries.forEach(([productId,item],index)=>{
            const snap=productSnaps[index]
            if(!snap.exists())throw new Error('Um dos produtos selecionados não existe mais.')
            const product=snap.data() as Product
            if((product as any).archived)throw new Error(`Reative o produto ${product.name} antes de registrar uma compra.`)
            const currentStock=Math.max(0,Number(product.stock)||0)
            if(currentStock>0&&!openingSnaps[index].exists()){
              const openingId=`opening-${productId}`
              tx.set(openingRefs[index],{
                id:openingId,productId,productName:product.name,purchaseId:'opening-stock',purchaseDate:String((product as any).createdAt?.toDate?.()?.toISOString?.()||product.expiry||createdAt),supplier:'Estoque anterior',initialQuantity:currentStock,remainingQuantity:currentStock,unitCost:Math.max(0,Number(product.cost)||0),source:'opening',createdAt
              })
            }
            const batchId=`${purchaseId}-${productId}`
            const nextStock=currentStock+item.quantity
            tx.update(productRefs[index],{stock:nextStock,cost:item.unitCost,price:item.salePrice,stockBatchIds:[...new Set([...(Array.isArray((product as any).stockBatchIds)?(product as any).stockBatchIds:[]),...(currentStock>0?[`opening-${productId}`]:[]),batchId])],outOfStockSince:null,archived:false,updatedAt:serverTimestamp(),updatedBy:auth!.currentUser!.uid,updatedByName:user.name,lastPurchaseAt:payload.date,lastPurchaseCost:item.unitCost})
            tx.set(doc(db!,'stores','doce-cacau','stock_batches',batchId),{
              id:batchId,productId,productName:product.name,purchaseId,purchaseDate:payload.date,supplier:payload.supplier.trim(),initialQuantity:item.quantity,remainingQuantity:item.quantity,unitCost:item.unitCost,source:'purchase',createdAt
            })
            const movement=addMovement({...product,id:productId},'Entrada',item.quantity,`Compra ${purchaseId.slice(0,7)}${payload.supplier.trim()?` · ${payload.supplier.trim()}`:''}`)
            tx.set(doc(db!,'stores','doce-cacau','stock_movements',movement.id),movement)
            purchaseItems.push({productId,productName:product.name,quantity:item.quantity,unitCost:item.unitCost,totalCost:item.quantity*item.unitCost,batchId,salePrice:item.salePrice})
          })
          tx.set(doc(db!,'stores','doce-cacau','stock_purchases',purchaseId),{
            id:purchaseId,date:payload.date,supplier:payload.supplier.trim(),invoice:payload.invoice.trim(),notes:payload.notes.trim(),total,items:purchaseItems,
            createdBy:auth!.currentUser!.uid,createdByName:user.name,createdAt:serverTimestamp()
          })
        })
      }else{
        for(const [productId,item] of grouped){
          const product=data.products.find(p=>p.id===productId)
          if(!product)throw new Error('Produto não encontrado.')
          const batchId=`${purchaseId}-${productId}`
          if(product.stock>0)notify(`Atenção: estoque anterior de ${product.name} ainda será tratado como lote inicial na migração para o Firebase.`)
          purchaseItems.push({productId,productName:product.name,quantity:item.quantity,unitCost:item.unitCost,totalCost:item.quantity*item.unitCost,batchId,salePrice:item.salePrice})
        }
        const nextProducts=data.products.map(p=>{const item=grouped.get(p.id);return item?{...p,stock:p.stock+item.quantity,cost:item.unitCost,price:item.salePrice}:p})
        await persist({...data,products:nextProducts,movements:[...purchaseItems.map(i=>addMovement(data.products.find(p=>p.id===i.productId)!,'Entrada',i.quantity,`Compra ${purchaseId.slice(0,7)}`)),...data.movements]})
        const localPurchase={id:purchaseId,date:payload.date,supplier:payload.supplier,invoice:payload.invoice,notes:payload.notes,total,items:purchaseItems,createdBy:'local',createdByName:user.name}
        setPurchases(old=>[localPurchase,...old])
      }
      setPurchaseModal(false)
      notify('Compra registrada e estoque atualizado com sucesso.')
    }catch(error){notify('Não foi possível registrar a compra: '+(error as Error).message)}
  }

  async function deleteTestPurchase(purchase:StockPurchase){
    if(!/^teste\b/i.test(String(purchase.supplier||'').trim())){
      notify('Por segurança, somente compras identificadas como teste podem ser removidas por esta opção.')
      return
    }
    if(!db||!auth?.currentUser){notify('Esta operação exige conexão com o Firebase e uma sessão autenticada.');return}
    const accepted=window.confirm(`Excluir a compra de teste “${purchase.supplier}” de ${new Date(`${purchase.date}T12:00:00`).toLocaleDateString('pt-BR')} no valor de ${money(purchase.total)}? O estoque será revertido e os lotes/movimentos exclusivos dessa compra serão removidos. Esta ação não pode ser desfeita.`)
    if(!accepted)return
    try{
      // O SDK do Firestore não permite tx.get() em CollectionReference.
      // Consultamos as coleções antes da transação e, dentro dela, validamos
      // novamente os documentos individuais que serão alterados.
      const root=['stores','doce-cacau'] as const
      const [allBatchesSnap,allPurchasesSnap,ordersSnap,movementsSnap]=await Promise.all([
        getDocs(collection(db,...root,'stock_batches')),
        getDocs(collection(db,...root,'stock_purchases')),
        getDocs(collection(db,...root,'orders')),
        getDocs(collection(db,...root,'stock_movements'))
      ])
      await runTransaction(db,async tx=>{
        const purchaseRef=doc(db!,...root,'stock_purchases',purchase.id)
        const purchaseSnap=await tx.get(purchaseRef)
        if(!purchaseSnap.exists())throw new Error('Esta compra já foi removida ou não existe mais.')
        const current=purchaseSnap.data() as StockPurchase
        if(!/^teste\b/i.test(String(current.supplier||'').trim()))throw new Error('A compra não está identificada como teste. Operação bloqueada.')
        const items=Array.isArray(current.items)?current.items:[]
        if(!items.length)throw new Error('A compra não possui itens para reverter.')
        const grouped=new Map<string,{quantity:number;batchIds:string[]}>()
        items.forEach(item=>{
          const entry=grouped.get(item.productId)||{quantity:0,batchIds:[]}
          entry.quantity+=Number(item.quantity)||0
          if(item.batchId)entry.batchIds.push(item.batchId)
          grouped.set(item.productId,entry)
        })
        const batchRefs=[...new Set(items.map(item=>item.batchId).filter(Boolean))].map(id=>doc(db!,...root,'stock_batches',id))
        const productRefs=[...grouped.keys()].map(id=>doc(db!,...root,'products',id))
        const [batchSnaps,productSnaps]=await Promise.all([
          Promise.all(batchRefs.map(ref=>tx.get(ref))),
          Promise.all(productRefs.map(ref=>tx.get(ref)))
        ])
        const batchIds=new Set(batchRefs.map(ref=>ref.id))
        batchSnaps.forEach((snap,index)=>{
          if(!snap.exists())throw new Error(`O lote ${batchRefs[index].id} não foi localizado. Para proteger o FIFO, a exclusão foi cancelada.`)
          const batch=snap.data() as StockBatch
          if(batch.purchaseId!==current.id)throw new Error(`O lote ${batch.id} não pertence exclusivamente a esta compra.`)
          if(Number(batch.remainingQuantity)!==Number(batch.initialQuantity))throw new Error(`O lote de ${batch.productName} já foi utilizado ou movimentado. Não é seguro excluir esta compra.`)
        })
        for(const orderDoc of ordersSnap.docs){
          const order=orderDoc.data() as Order
          for(const item of order.items||[]){
            const allocations=(item as any).lotAllocations||[]
            if(allocations.some((allocation:any)=>batchIds.has(String(allocation.batchId))))throw new Error(`O lote desta compra já está vinculado à venda ${orderDoc.id.slice(0,7)}. A exclusão foi bloqueada para preservar o histórico FIFO.`)
          }
        }
        const matchingMovements=movementsSnap.docs.filter(movementDoc=>{
          const movement=movementDoc.data() as any
          if(movement.purchaseId===current.id)return true
          const detail=String(movement.detail||'')
          return movement.type==='Entrada'&&detail.startsWith(`Compra ${current.id.slice(0,7)}`)&&grouped.has(String(movement.productId))
        })
        if(matchingMovements.length!==grouped.size)throw new Error('Não foi possível identificar com segurança todos os movimentos de entrada desta compra. Nenhum dado foi alterado.')
        const allRemainingBatches=allBatchesSnap.docs.map(snap=>({id:snap.id,data:snap.data() as StockBatch})).filter(entry=>!batchIds.has(entry.id))
        const otherPurchases=allPurchasesSnap.docs.filter(snap=>snap.id!==current.id).map(snap=>({id:snap.id,data:snap.data() as StockPurchase}))
        productSnaps.forEach((snap,index)=>{
          const productId=productRefs[index].id
          const groupedItem=grouped.get(productId)!
          if(!snap.exists())throw new Error('Um produto desta compra não existe mais no cadastro.')
          const product=snap.data() as Product
          if(Number(product.stock)<groupedItem.quantity)throw new Error(`O estoque atual de ${product.name} é menor que a quantidade desta compra. A exclusão foi bloqueada.`)
          const nextStock=Number(product.stock)-groupedItem.quantity
          const remainingProductBatches=allRemainingBatches.filter(entry=>entry.data.productId===productId)
          const latestBatch=remainingProductBatches.sort((a,b)=>String(b.data.purchaseDate||'').localeCompare(String(a.data.purchaseDate||''))||String(b.data.createdAt||'').localeCompare(String(a.data.createdAt||'')))[0]
          const latestPurchase=otherPurchases.filter(entry=>entry.data.items?.some(item=>item.productId===productId)).sort((a,b)=>String(b.data.date||'').localeCompare(String(a.data.date||'')))[0]
          const latestPurchaseItem=latestPurchase?.data.items.find(item=>item.productId===productId)
          const patch:any={stock:nextStock,stockBatchIds:(Array.isArray((product as any).stockBatchIds)?(product as any).stockBatchIds:[]).filter((id: string)=>!batchIds.has(String(id))),outOfStockSince:nextStock>0?null:(product as any).outOfStockSince||new Date().toISOString(),updatedAt:serverTimestamp(),updatedBy:auth!.currentUser!.uid,updatedByName:user.name}
          if(latestBatch)patch.cost=Number(latestBatch.data.unitCost)||0
          else if(remainingProductBatches.length===0)patch.cost=0
          if(latestPurchaseItem?.salePrice!==undefined)patch.price=Number(latestPurchaseItem.salePrice)||0
          tx.update(productRefs[index],patch)
        })
        batchRefs.forEach(ref=>tx.delete(ref))
        matchingMovements.forEach(snap=>tx.delete(snap.ref))
        tx.delete(purchaseRef)
      })
      setSelectedPurchase(null)
      notify('Compra de teste removida. Estoque, lotes FIFO e movimentos correspondentes foram revertidos.')
    }catch(error){notify('Não foi possível excluir a compra de teste: '+(error as Error).message)}
  }

  function normalizeBarcode(value:unknown){
    let code=String(value??'').trim().replace(/^\](?:C1|E0|d2)/i,'')
    // ZXing pode devolver espaços ou separadores; para GTIN/EAN comparamos apenas os dígitos.
    const digits=code.replace(/\D/g,'')
    return digits || code.toUpperCase()
  }
  function findBarcode(rawCode:string){
    const code=String(rawCode??'').trim()
    const normalized=normalizeBarcode(code)
    const found=data.products.find(x=>!(x as any).archived&&normalizeBarcode(x.barcode)===normalized)
    setScannerOpen(false)
    if(scanTarget==='cart'){
      if(found) addToCart(found)
      else notify(`Produto não cadastrado. Código lido: ${code}. Cadastre-o primeiro.`)
      return
    }
    // O formulário de produto permanece montado enquanto o leitor fica sobreposto.
    setScannedBarcode(code)
    if(found) notify(`Código reconhecido: ${found.name}. Confira os dados antes de salvar.`)
    else notify('Código lido! Complete os dados do produto e salve o cadastro.')
  }
  async function lookupBarcode(code:string){
    try {
      const r=await fetch(`https://world.openfoodfacts.org/api/v2/product/${encodeURIComponent(code)}.json`)
      const j=await r.json()
      const p=j.product
      if(p) return {name:p.product_name||p.product_name_pt||'',brand:p.brands||'',image:p.image_front_url||''}
    } catch {}
    return null
  }
  function addToCart(p:Product){
    setCart(old=>{const found=old.find(i=>i.productId===p.id);return found?old.map(i=>i.productId===p.id?{...i,quantity:i.quantity+1}:i):[...old,{productId:p.id,name:p.name,barcode:p.barcode,quantity:1,unitPrice:p.price}]})
    notify(`${p.name} adicionado ao carrinho.`)
  }
  const total=cart.reduce((s,i)=>s+i.quantity*i.unitPrice,0)
  async function finishOrder(status:'Reservado'|'Entregue',payment:'Pago'|'A pagar'|'Parcial',customer:string,phone:string,initialPayments:PaymentRecord[],pickup:string,notes:string,discount:number){
    if(!cart.length)return
    const subtotal=cart.reduce((sum,item)=>sum+item.quantity*item.unitPrice,0)
    const appliedDiscount=Math.min(subtotal,Math.max(0,Number(discount)||0))
    const finalTotal=Math.max(0,subtotal-appliedDiscount)
    const normalizedPayments=initialPayments.filter(p=>Number.isFinite(p.amount)&&p.amount>0).map(p=>({...p,id:uid(),date:dateNow(),user:user.name,userId:auth?.currentUser?.uid}))
    const recordedPaid=normalizedPayments.reduce((sum,p)=>sum+p.amount,0)
    if(recordedPaid>finalTotal+0.001){notify('A soma dos pagamentos não pode ser maior que o total da venda.');return}
    if(payment==='Pago'&&recordedPaid<finalTotal-0.001){notify('Os pagamentos informados não completam o total da venda.');return}
    if(payment==='Parcial'&&(recordedPaid<=0||recordedPaid>=finalTotal-0.001)){notify('Para pagamento parcial, informe um valor maior que zero e menor que o total.');return}
    const paymentsToSave=normalizedPayments
    const effectivePayment:Order['paymentStatus']=recordedPaid>=finalTotal-0.001?'Pago':recordedPaid>0?'Parcial':'A pagar'
    const order:Order={id:uid(),customer,phone,items:cart,subtotal,discount:appliedDiscount,total:finalTotal, paymentStatus:effectivePayment,deliveryStatus:status,paid:recordedPaid,payments:paymentsToSave,seller:user.name,createdAt:dateNow(),pickupDate:pickup,notes}
    try {
      if(db && auth?.currentUser){
        await runTransaction(db,async tx=>{
          const refs=cart.map(i=>({item:i,ref:doc(db,'stores','doce-cacau','products',i.productId)}))
          const snaps=await Promise.all(refs.map(x=>tx.get(x.ref)))
          const batchRefs=refs.map((entry,index)=>{const product=snaps[index].data() as Product;const ids=(product as any).stockBatchIds as string[]|undefined;const knownIds=ids?.length?ids:stockBatches.filter(batch=>batch.productId===entry.item.productId).map(batch=>batch.id);return [...new Set(knownIds)].map(id=>doc(db!,'stores','doce-cacau','stock_batches',id))})
          const batchSnaps=await Promise.all(batchRefs.map(list=>Promise.all(list.map(ref=>tx.get(ref)))))
          const fifoPlans=refs.map((entry,index)=>{
            const item=entry.item, snap=snaps[index]
            if(!snap.exists()) throw new Error(`Produto não encontrado: ${item.name}`)
            const product=snap.data() as Product
            if((product as any).archived) throw new Error(`Produto arquivado e indisponível para venda: ${item.name}`)
            if(Number(product.stock)<item.quantity) throw new Error(`Estoque insuficiente: ${item.name}`)
            const batches=batchSnaps[index].map(batch=>batch.exists()?({id:batch.id,ref:batch.ref,data:batch.data()}):null).filter(Boolean) as FifoBatchDoc[]
            return planFifoAllocation(item.productId,item.name,Number(product.stock),Number(product.cost)||0,item.quantity,batches,`opening-fifo-${item.productId}`)
          })
          const itemsWithCost=cart.map((item,index)=>({
            ...item,
            unitCost:fifoPlans[index].unitCost,
            lotAllocations:fifoPlans[index].allocations
          }))
          refs.forEach((entry,index)=>{
            const snap=snaps[index], item=entry.item, product=snap.data() as Product, plan=fifoPlans[index]
            const nextStock=Number(product.stock)-item.quantity
            tx.update(entry.ref,{stock:nextStock,stockBatchIds:[...new Set([...((product as any).stockBatchIds||[]),...batchRefs[index].map(batchRef=>batchRef.id),...plan.updates.map(update=>update.batchId)])],outOfStockSince:nextStock>0?null:(product as any).outOfStockSince||new Date().toISOString(),updatedAt:serverTimestamp()})
            plan.updates.forEach(update=>{
              const batchRef=update.ref||doc(db!,'stores','doce-cacau','stock_batches',update.batchId)
              if(update.createData)tx.set(batchRef,update.createData)
              else tx.update(batchRef,{remainingQuantity:update.remainingQuantity,updatedAt:serverTimestamp()})
            })
            const movement=addMovement({...product,id:snap.id},status==='Reservado'?'Reserva':'Saída',item.quantity,status==='Reservado'?'Reserva de pedido (FIFO)':'Venda no PDV (FIFO)')
            tx.set(doc(db!,'stores','doce-cacau','stock_movements',movement.id),movement)
          })
          tx.set(doc(db!,'stores','doce-cacau','orders',order.id),{...order,items:itemsWithCost,createdBy:auth!.currentUser!.uid,createdByName:user.name,createdAt:order.createdAt,serverCreatedAt:serverTimestamp()})
        })
      } else {
        for(const i of cart){const p=data.products.find(x=>x.id===i.productId);if(!p||(p as any).archived||p.stock<i.quantity){notify(`Produto indisponível ou estoque insuficiente: ${i.name}`);return}}
        const itemsWithCost=cart.map(item=>{
          const product=data.products.find(p=>p.id===item.productId)!
          return {...item,unitCost:Math.max(0,Number(product.cost)||0)}
        })
        const orderWithCost={...order,items:itemsWithCost}
        const products=data.products.map(p=>{const item=cart.find(i=>i.productId===p.id);return item?{...p,stock:p.stock-item.quantity}:p})
        const movements=cart.map(i=>{const p=data.products.find(p=>p.id===i.productId)!;return addMovement(p,status==='Reservado'?'Reserva':'Saída',i.quantity,status==='Reservado'?'Reserva de pedido':'Venda no PDV')})
        await persist({...data,products,orders:[orderWithCost,...data.orders],movements:[...movements,...data.movements]})
      }
      setCart([]);setModal(null);setPage('pos');notify(status==='Reservado'?'Reserva registrada no Firebase.':'Venda salva no Firebase.')
    } catch(e) { notify((e as Error).message || 'Não foi possível concluir o pedido.') }
  }
  async function changeOrder(o:Order,patch:Partial<Order>){
    if(o.isCanceled){notify('Venda estornada não pode ser alterada.');return}
    if('paid' in patch || 'payments' in patch || 'paymentStatus' in patch){notify('Os pagamentos só podem ser alterados pelo registro de recebimentos.');return}
    const updated={...o,...patch}
    try {
      if(db && auth?.currentUser){
        await runTransaction(db,async tx=>{
          const orderRef=doc(db!,'stores','doce-cacau','orders',o.id)
          const orderSnap=await tx.get(orderRef)
          if(!orderSnap.exists()) throw new Error('Pedido não encontrado.')
          const current=orderSnap.data() as Order
          tx.update(orderRef,{...patch,updatedAt:serverTimestamp(),updatedBy:auth!.currentUser!.uid,updatedByName:user.name})
          if(current.deliveryStatus==='Reservado' && updated.deliveryStatus==='Entregue'){
            current.items.forEach(item=>{
              const movement:Movement={id:uid(),productId:item.productId,productName:item.name,type:'Saída',quantity:item.quantity,date:dateNow(),user:user.name,detail:`Entrega da reserva ${o.id.slice(0,6)}`}
              tx.set(doc(db!,'stores','doce-cacau','stock_movements',movement.id),movement)
            })
          }
        })
      } else {
        let movements=data.movements
        if(o.deliveryStatus==='Reservado' && updated.deliveryStatus==='Entregue'){
          movements=[...o.items.map(i=>({id:uid(),productId:i.productId,productName:i.name,type:'Saída' as const,quantity:i.quantity,date:dateNow(),user:user.name,detail:`Entrega da reserva ${o.id.slice(0,6)}`})),...movements]
        }
        await persist({...data,orders:data.orders.map(x=>x.id===o.id?updated:x),movements})
      }
      notify('Pedido atualizado.')
    } catch(e) { notify('Falha ao atualizar pedido: '+(e as Error).message) }
  }
  async function saveOrderEdit(original:Order, patch:Pick<Order,'customer'|'phone'|'items'|'discount'|'notes'|'pickupDate'>){
    if(original.isCanceled){notify('Uma venda estornada não pode ser editada.');return}
    const hasFifoLots=original.items.some(item=>(item as any).lotAllocations?.length)
    const originalQuantities=new Map<string,number>(), editedQuantities=new Map<string,number>()
    original.items.forEach(item=>originalQuantities.set(item.productId,(originalQuantities.get(item.productId)||0)+item.quantity))
    patch.items.forEach(item=>editedQuantities.set(item.productId,(editedQuantities.get(item.productId)||0)+item.quantity))
    const quantityChanged=[...new Set([...originalQuantities.keys(),...editedQuantities.keys()])].some(id=>(originalQuantities.get(id)||0)!==(editedQuantities.get(id)||0))
    if(quantityChanged){notify(hasFifoLots?'Esta venda já possui lotes FIFO vinculados. Para alterar quantidades sem perder a rastreabilidade, estorne a venda e registre uma nova.':'Para manter o saldo dos lotes FIFO correto, alterações de quantidade em vendas antigas devem ser feitas por estorno e novo registro. Os demais dados podem ser editados normalmente.');return}
    const subtotal=patch.items.reduce((sum,item)=>sum+item.quantity*item.unitPrice,0)
    const discount=Math.min(subtotal,Math.max(0,Number(patch.discount)||0))
    const total=Math.max(0,subtotal-discount)
    const received=sumOrderPayments(original)
    if(total+0.001<received){notify('O novo total não pode ser menor que os pagamentos já recebidos. Faça a conferência financeira antes de editar.');return}
    const oldQty=new Map<string,number>(), newQty=new Map<string,number>()
    original.items.forEach(i=>oldQty.set(i.productId,(oldQty.get(i.productId)||0)+i.quantity))
    patch.items.forEach(i=>newQty.set(i.productId,(newQty.get(i.productId)||0)+i.quantity))
    const productIds=[...new Set([...oldQty.keys(),...newQty.keys()])]
    const updated:Order={...original,...patch,subtotal,discount,total,paid:received,paymentStatus:received>=total-0.001?'Pago':received>0?'Parcial':'A pagar',updatedBy:user.name}
    try{
      if(db&&auth?.currentUser){
        await runTransaction(db,async tx=>{
          const orderRef=doc(db!,'stores','doce-cacau','orders',original.id)
          const orderSnap=await tx.get(orderRef)
          if(!orderSnap.exists())throw new Error('Venda não encontrada.')
          const current=orderSnap.data() as Order
          if(current.isCanceled)throw new Error('Esta venda já foi estornada.')
          if(total+0.001<sumOrderPayments(current))throw new Error('O novo total é menor que os recebimentos registrados.')
          const refs=productIds.map(id=>({id,ref:doc(db!,'stores','doce-cacau','products',id)}))
          const snaps=await Promise.all(refs.map(x=>tx.get(x.ref)))
          snaps.forEach((snap,index)=>{
            if(!snap.exists())throw new Error('Produto não encontrado ao ajustar estoque.')
            const delta=(oldQty.get(refs[index].id)||0)-(newQty.get(refs[index].id)||0)
            const product=snap.data() as Product
            if(delta<0&&Number(product.stock)<-delta)throw new Error(`Estoque insuficiente para aumentar ${product.name}.`)
          })
          snaps.forEach((snap,index)=>{
            const id=refs[index].id, delta=(oldQty.get(id)||0)-(newQty.get(id)||0)
            if(!delta)return
            const product=snap.data() as Product, next=Number(product.stock)+delta
            tx.update(refs[index].ref,{stock:next,outOfStockSince:next>0?null:product.outOfStockSince||new Date().toISOString(),updatedAt:serverTimestamp()})
            const movement=addMovement({...product,id},delta>0?'Entrada':'Saída',Math.abs(delta),`Ajuste por edição da venda ${original.id.slice(0,7)}`)
            tx.set(doc(db!,'stores','doce-cacau','stock_movements',movement.id),movement)
          })
          const itemsWithCost=patch.items.map(item=>{
            const oldItem=current.items.find(existing=>existing.productId===item.productId)
            const oldQuantity=oldQty.get(item.productId)||0
            const newQuantity=newQty.get(item.productId)||0
            const productIndex=refs.findIndex(ref=>ref.id===item.productId)
            const product=snaps[productIndex].data() as Product
            const unitCost=oldItem&&oldQuantity===newQuantity&&oldItem.unitCost!==undefined
              ?Number(oldItem.unitCost)
              :Math.max(0,Number(product.cost)||0)
            return {...item,unitCost,lotAllocations:oldItem?.lotAllocations}
          })
          tx.update(orderRef,{...patch,items:itemsWithCost,subtotal,discount,total,paid:sumOrderPayments(current),paymentStatus:sumOrderPayments(current)>=total-0.001?'Pago':sumOrderPayments(current)>0?'Parcial':'A pagar',updatedAt:serverTimestamp(),updatedBy:auth!.currentUser!.uid,updatedByName:user.name})
        })
      }else{
        const itemsWithCost=patch.items.map(item=>{
          const oldItem=original.items.find(existing=>existing.productId===item.productId)
          const oldQuantity=oldQty.get(item.productId)||0
          const newQuantity=newQty.get(item.productId)||0
          const product=data.products.find(p=>p.id===item.productId)!
          const unitCost=oldItem&&oldQuantity===newQuantity&&oldItem.unitCost!==undefined
            ?Number(oldItem.unitCost)
            :Math.max(0,Number(product.cost)||0)
          return {...item,unitCost,lotAllocations:oldItem?.lotAllocations}
        })
        const updatedWithCost={...updated,items:itemsWithCost}
        const products=data.products.map(p=>{const delta=(oldQty.get(p.id)||0)-(newQty.get(p.id)||0);return delta?{...p,stock:p.stock+delta}:p})
        const movements=productIds.flatMap(id=>{const delta=(oldQty.get(id)||0)-(newQty.get(id)||0);const p=data.products.find(x=>x.id===id);return delta&&p?[addMovement(p,delta>0?'Entrada':'Saída',Math.abs(delta),`Ajuste por edição da venda ${original.id.slice(0,7)}`)]:[]})
        await persist({...data,products,orders:data.orders.map(o=>o.id===original.id?updatedWithCost:o),movements:[...movements,...data.movements]})
      }
      setOrderEditor(null);notify('Venda atualizada e estoque ajustado.')
    }catch(e){notify('Não foi possível editar a venda: '+(e as Error).message)}
  }
  async function cancelOrder(order:Order,reason:string){
    if(order.isCanceled){notify('Esta venda já foi estornada.');return}
    if(!reason.trim()){notify('Informe o motivo do estorno.');return}
    try{
      if(db&&auth?.currentUser){
        if((order as any).source==='loja_virtual'&&order.id.startsWith('web-')){
          const token=order.id.slice(4)
          const idToken=await getAdminToken()
          const response=await fetch(`/api/loja/admin/pedidos/${encodeURIComponent(token)}/estornar`,{
            method:'POST',
            headers:{Authorization:`Bearer ${idToken}`,'Content-Type':'application/json'},
            body:JSON.stringify({reason:reason.trim()})
          })
          const result=await response.json().catch(()=>({}))
          if(!response.ok)throw new Error(result.error||'Não foi possível estornar o pedido da loja virtual.')
        }else{
        await runTransaction(db,async tx=>{
          const orderRef=doc(db!,'stores','doce-cacau','orders',order.id), orderSnap=await tx.get(orderRef)
          if(!orderSnap.exists())throw new Error('Venda não encontrada.')
          const current=orderSnap.data() as Order
          if(current.isCanceled)throw new Error('Esta venda já foi estornada.')
          const refs=current.items.map(item=>({item,ref:doc(db!,'stores','doce-cacau','products',item.productId)}))
          const snaps=await Promise.all(refs.map(x=>tx.get(x.ref)))
          snaps.forEach((snap,index)=>{if(!snap.exists())throw new Error(`Produto não encontrado: ${refs[index].item.name}`)})
          const allocationRefs=current.items.flatMap(item=>(item as any).lotAllocations||[]).map((allocation:any)=>({allocation,ref:doc(db!,'stores','doce-cacau','stock_batches',String(allocation.batchId))}))
          const allocationSnaps=await Promise.all(allocationRefs.map(entry=>tx.get(entry.ref)))
          refs.forEach((entry,index)=>{
            const snap=snaps[index], item=entry.item, product=snap.data() as Product, next=Number(product.stock)+item.quantity
            tx.update(entry.ref,{stock:next,outOfStockSince:null,updatedAt:serverTimestamp()})
            const movement=addMovement({...product,id:snap.id},'Entrada',item.quantity,`Estorno da venda ${order.id.slice(0,7)}: ${reason.trim()}`)
            tx.set(doc(db!,'stores','doce-cacau','stock_movements',movement.id),movement)
          })
          allocationRefs.forEach((entry,index)=>{
            const snap=allocationSnaps[index], allocation=entry.allocation
            if(!snap.exists())throw new Error(`Lote ${allocation.batchId} não encontrado para devolver o estoque.`)
            tx.update(entry.ref,{remainingQuantity:Math.max(0,Number(snap.data().remainingQuantity)||0)+Number(allocation.quantity||0),updatedAt:serverTimestamp()})
          })
          // Pedidos antigos sem rastreio de lote são devolvidos a um lote de ajuste,
          // sem atribuir origem fictícia às vendas históricas.
          current.items.filter(item=>!(item as any).lotAllocations?.length).forEach(item=>{
            const batchId=`return-${order.id}-${item.productId}`
            tx.set(doc(db!,'stores','doce-cacau','stock_batches',batchId),{id:batchId,productId:item.productId,productName:item.name,purchaseId:`return-${order.id}`,purchaseDate:dateNow(),supplier:'Devolução de venda antiga',initialQuantity:item.quantity,remainingQuantity:item.quantity,unitCost:Math.max(0,Number(item.unitCost)||0),source:'opening',createdAt:dateNow()})
          })
          tx.update(orderRef,{isCanceled:true,canceledAt:dateNow(),canceledBy:auth!.currentUser!.uid,canceledByName:user.name,cancelReason:reason.trim(),updatedAt:serverTimestamp(),updatedBy:auth!.currentUser!.uid,updatedByName:user.name})
        })
        }
      }else{
        const products=data.products.map(p=>{const qty=order.items.filter(i=>i.productId===p.id).reduce((a,i)=>a+i.quantity,0);return qty?{...p,stock:p.stock+qty,outOfStockSince:null}:p})
        const movements=order.items.map(i=>{const p=data.products.find(x=>x.id===i.productId)!;return addMovement(p,'Entrada',i.quantity,`Estorno da venda ${order.id.slice(0,7)}: ${reason.trim()}`)})
        await persist({...data,products,orders:data.orders.map(o=>o.id===order.id?{...o,isCanceled:true,canceledAt:dateNow(),canceledByName:user.name,cancelReason:reason.trim()}:o),movements:[...movements,...data.movements]})
      }
      setCancelTarget(null);notify('Venda estornada. Estoque devolvido e histórico preservado. Os pagamentos registrados foram mantidos para conferência.')
    }catch(e){notify('Não foi possível estornar: '+(e as Error).message)}
  }
  async function registerPayment(o:Order,paymentInputs:{amount:number;method:PaymentRecord['method']}[],changeInfo?:{cashTendered:number;changeAmount:number;changeMethod:'Dinheiro'|'Pix'}){
    if(o.isCanceled){notify('Não é possível receber pagamento de uma venda estornada.');return}
    const validPayments=paymentInputs.filter(p=>Number.isFinite(p.amount)&&p.amount>0)
    const amount=validPayments.reduce((sum,p)=>sum+p.amount,0)
    if(!validPayments.length||validPayments.length>2){notify('Informe uma ou duas formas de pagamento válidas.');return}
    const payments:PaymentRecord[]=validPayments.map(p=>({id:uid(),amount:p.amount,method:p.method,date:dateNow(),user:user.name,userId:auth?.currentUser?.uid}))
    try{
      if(db && auth?.currentUser){
        await runTransaction(db,async tx=>{
          const ref=doc(db!,'stores','doce-cacau','orders',o.id)
          const snap=await tx.get(ref)
          if(!snap.exists()) throw new Error('Pedido não encontrado.')
          const current=snap.data() as Order
          if(current.isCanceled)throw new Error('Esta venda foi estornada.')
          const currentPaid=sumOrderPayments(current)
          const remaining=Math.max(0,Number(current.total)-currentPaid)
          if(amount>remaining+0.001) throw new Error('A soma dos pagamentos é maior que o saldo pendente.')
          const nextPaid=Math.min(Number(current.total),currentPaid+amount)
          const allPayments=[...(current.payments||[]),...payments]
          const changes=[...(((current as any).changeRecords||[]) as any[])]
          if(changeInfo&&changeInfo.changeAmount>0)changes.push({...changeInfo,date:dateNow(),user:user.name})
          tx.update(ref,{paid:nextPaid,paymentStatus:nextPaid>=Number(current.total)-0.001?'Pago':'Parcial',payments:allPayments,...(changeInfo?{changeRecords:changes}:{}),updatedAt:serverTimestamp(),updatedBy:auth!.currentUser!.uid,updatedByName:user.name})
        })
      }else{
        const current=data.orders.find(x=>x.id===o.id)
        if(!current) throw new Error('Pedido não encontrado.')
        const currentPaid=sumOrderPayments(current)
        const remaining=Math.max(0,current.total-currentPaid)
        if(amount>remaining+0.001) throw new Error('A soma dos pagamentos é maior que o saldo pendente.')
        const nextPaid=Math.min(current.total,currentPaid+amount)
        const changes=[...((((current as any).changeRecords||[]) as any[]))]
        if(changeInfo&&changeInfo.changeAmount>0)changes.push({...changeInfo,date:dateNow(),user:user.name})
        const updated={...current,paid:nextPaid,paymentStatus:(nextPaid>=current.total-0.001?'Pago':'Parcial') as Order['paymentStatus'],payments:[...(current.payments||[]),...payments],...(changeInfo?{changeRecords:changes}:{})}
        await persist({...data,orders:data.orders.map(x=>x.id===o.id?updated:x)})
      }
      setPaymentOrder(null)
      notify('Pagamento registrado com sucesso.')
    }catch(e){notify('Não foi possível registrar o pagamento: '+(e as Error).message)}
  }
  async function adjustStock(p:Product,qty:number,detail:string){
    try {
      if(db && auth?.currentUser){
        await runTransaction(db,async tx=>{
          const ref=doc(db!,'stores','doce-cacau','products',p.id)
          const snap=await tx.get(ref)
          if(!snap.exists()) throw new Error('Produto não encontrado.')
          const current=snap.data() as Product
          const nextStock=Number(current.stock)+qty
          if(nextStock<0) throw new Error('A quantidade de saída é maior que o estoque disponível.')
          const batchIds=(Array.isArray((current as any).stockBatchIds)&&(current as any).stockBatchIds.length?(current as any).stockBatchIds:stockBatches.filter(batch=>batch.productId===p.id).map(batch=>batch.id)) as string[]
          const batchRefs=[...new Set(batchIds)].map(id=>doc(db!,'stores','doce-cacau','stock_batches',id))
          const batchSnaps=await Promise.all(batchRefs.map(batchRef=>tx.get(batchRef)))
          const movement=addMovement({...current,id:p.id},qty>=0?'Entrada':'Ajuste',Math.abs(qty),detail)
          let touchedBatchIds:string[]=[]
          if(qty<0){
            const batches=batchSnaps.map(batch=>batch.exists()?({id:batch.id,ref:batch.ref,data:batch.data()}):null).filter(Boolean) as FifoBatchDoc[]
            const plan=planFifoAllocation(p.id,current.name,Number(current.stock),Number(current.cost)||0,Math.abs(qty),batches,`opening-fifo-${p.id}`)
            touchedBatchIds=plan.updates.map(update=>update.batchId)
            plan.updates.forEach(update=>{
              const batchRef=update.ref||doc(db!,'stores','doce-cacau','stock_batches',update.batchId)
              if(update.createData)tx.set(batchRef,update.createData)
              else tx.update(batchRef,{remainingQuantity:update.remainingQuantity,updatedAt:serverTimestamp()})
            })
            tx.set(doc(db!,'stores','doce-cacau','stock_movements',movement.id),{...movement,lotAllocations:plan.allocations})
          }else{
            const batchId=`adjustment-${movement.id}`
            tx.set(doc(db!,'stores','doce-cacau','stock_batches',batchId),{id:batchId,productId:p.id,productName:current.name,purchaseId:`adjustment-${movement.id}`,purchaseDate:dateNow(),supplier:'Ajuste manual',initialQuantity:qty,remainingQuantity:qty,unitCost:Math.max(0,Number(current.cost)||0),source:'opening',createdAt:dateNow(),note:detail})
            tx.set(doc(db!,'stores','doce-cacau','stock_movements',movement.id),movement)
          }
          tx.update(ref,{stock:nextStock,stockBatchIds:[...new Set([...((current as any).stockBatchIds||[]),...(qty<0?[...batchRefs.map(batchRef=>batchRef.id),...touchedBatchIds]:[`adjustment-${movement.id}`])])],outOfStockSince:nextStock>0?null:(current as any).outOfStockSince||new Date().toISOString(),updatedAt:serverTimestamp(),updatedBy:auth!.currentUser!.uid,updatedByName:user.name})
        })
      } else {
        const nextStock=Math.max(0,p.stock+qty);const nextP={...p,stock:nextStock,outOfStockSince:nextStock>0?undefined:(p as any).outOfStockSince||new Date().toISOString()}
        await persist({...data,products:data.products.map(x=>x.id===p.id?nextP:x),movements:[addMovement(p,qty>=0?'Entrada':'Ajuste',Math.abs(qty),detail),...data.movements]})
      }
      setModal(null);notify('Estoque atualizado.')
    } catch(e) { notify('Falha ao movimentar estoque: '+(e as Error).message) }
  }
  const activeProducts=data.products.filter(p=>!(p as any).archived)
  const archivedProducts=data.products.filter(p=>Boolean((p as any).archived))
  const low=activeProducts.filter(p=>p.stock<=p.minStock)
  const monthOrders=data.orders.filter(o=>!o.isCanceled&&new Date(o.createdAt).getMonth()===new Date().getMonth()&&new Date(o.createdAt).getFullYear()===new Date().getFullYear())
  const monthTotal=monthOrders.reduce((s,o)=>s+o.total,0)
  const unpaid=data.orders.filter(o=>!o.isCanceled).reduce((s,o)=>s+Math.max(0,o.total-sumOrderPayments(o)),0)
  const filteredProducts=activeProducts.filter(p=>(p.name+' '+p.barcode+' '+p.category).toLowerCase().includes(search.toLowerCase()))
  const filteredOrders=data.orders.filter(o=>(o.customer+' '+o.seller+' '+o.id).toLowerCase().includes(search.toLowerCase()))
  if(!logged) return <div className="login-screen"><div className="login-card"><img src="/logo-doce-cacau.jpeg"/><h1>Bem-vindo à Doce Cacau</h1><p>Gestão inteligente da sua chocolateria</p><form onSubmit={login}><label>E-mail<input type="email" value={loginEmail} onChange={e=>setLoginEmail(e.target.value)} required/></label><label>Senha<input type="password" value={loginPass} onChange={e=>setLoginPass(e.target.value)} required/></label>{loginError&&<p className="error">{loginError}</p>}<button className="primary full">Entrar</button></form><small>Cadastre os usuários no Firebase Authentication.</small></div></div>
  function isWithinReportPeriod(value?:string){
    if(!value) return false
    const date=new Date(value)
    const from=reportFrom?new Date(`${reportFrom}T00:00:00`):null
    const to=reportTo?new Date(`${reportTo}T23:59:59.999`):null
    return (!from||date>=from)&&(!to||date<=to)
  }
  function getReportOrders(){
    return data.orders.filter(o=>!o.isCanceled&&isWithinReportPeriod(o.createdAt))
      .sort((a,b)=>b.createdAt.localeCompare(a.createdAt))
  }
  function getReportCancellations(){
    return data.orders.filter(o=>o.isCanceled&&isWithinReportPeriod(o.canceledAt||o.createdAt))
      .sort((a,b)=>(b.canceledAt||b.createdAt).localeCompare(a.canceledAt||a.createdAt))
  }
  function getProfitReport(orders:Order[]){
    const products=new Map<string,{productId:string;name:string;quantity:number;revenue:number;cost:number;profit:number;estimatedQuantity:number;missingQuantity:number}>()
    let productRevenue=0,totalCost=0,estimatedQuantity=0,missingQuantity=0
    for(const order of orders){
      const lineSubtotal=order.items.reduce((sum,item)=>sum+Math.max(0,Number(item.unitPrice)||0)*Math.max(0,Number(item.quantity)||0),0)
      const recordedSubtotal=Number.isFinite(Number(order.subtotal))?Number(order.subtotal):lineSubtotal
      const discount=Math.max(0,Number(order.discount)||Math.max(0,lineSubtotal-recordedSubtotal))
      for(const item of order.items){
        const quantity=Math.max(0,Number(item.quantity)||0)
        const lineGross=Math.max(0,Number(item.unitPrice)||0)*quantity
        const allocatedDiscount=lineSubtotal>0?discount*(lineGross/lineSubtotal):0
        const revenue=Math.max(0,lineGross-allocatedDiscount)
        const product=data.products.find(p=>p.id===item.productId)
        const hasSnapshot=item.unitCost!==undefined&&item.unitCost!==null&&Number.isFinite(Number(item.unitCost))
        const hasCurrentCost=!!product&&Number.isFinite(Number(product.cost))
        const hasCost=hasSnapshot||hasCurrentCost
        const unitCost=hasSnapshot?Math.max(0,Number(item.unitCost)):hasCurrentCost?Math.max(0,Number(product!.cost)):0
        const cost=hasCost?unitCost*quantity:0
        const estimated=!hasSnapshot&&hasCurrentCost
        productRevenue+=revenue
        totalCost+=cost
        if(estimated)estimatedQuantity+=quantity
        if(!hasCost)missingQuantity+=quantity
        const row=products.get(item.productId)||{productId:item.productId,name:item.name||product?.name||'Produto',quantity:0,revenue:0,cost:0,profit:0,estimatedQuantity:0,missingQuantity:0}
        row.quantity+=quantity
        row.revenue+=revenue
        row.cost+=cost
        row.profit+=hasCost?revenue-cost:0
        if(estimated)row.estimatedQuantity+=quantity
        if(!hasCost)row.missingQuantity+=quantity
        products.set(item.productId,row)
      }
    }
    const profit=missingQuantity>0?null:productRevenue-totalCost
    return {
      productRevenue,totalCost,profit,
      margin:profit===null||productRevenue<=0?null:(profit/productRevenue)*100,
      estimatedQuantity,missingQuantity,
      products:[...products.values()].sort((a,b)=>b.profit-a.profit)
    }
  }
  async function exportProductCatalogPdf(){
    const availableProducts=activeProducts
      .filter(p=>Number(p.stock)>0)
      .sort((a,b)=>(a.category||'').localeCompare(b.category||'','pt-BR')||a.name.localeCompare(b.name,'pt-BR'))
    if(!availableProducts.length){notify('Não há produtos com estoque disponível para incluir no catálogo.');return}
    if(catalogProgress)return

    // Reserva o destino durante o clique para funcionar também no PWA instalado.
    const fallbackWindow=window.open('about:blank','_blank')
    setCatalogProgress({current:0,total:availableProducts.length})

    try {
      const pdf=new jsPDF({orientation:'portrait',unit:'mm',format:'a4'})
      const pageW=210,pageH=297,margin=14
      const brown:[number,number,number]=[91,58,43]
      const muted:[number,number,number]=[145,119,104]
      const cream:[number,number,number]=[250,244,238]
      const gold:[number,number,number]=[190,145,111]
      const columns=3,cardGap=5
      const cardW=(pageW-margin*2-cardGap*(columns-1))/columns
      const cardH=103,startY=56,rowGap=5,cardsPerPage=6
      const dateText=new Date().toLocaleDateString('pt-BR')
      const token=await getAdminToken()
      const batchSize=4
      let completed=0

      const resolveDriveId=(p:Product)=>{
        if(p.driveFileId)return p.driveFileId
        const url=String(p.image||'')
        return url.match(/[?&]id=([a-zA-Z0-9_-]+)/)?.[1] || url.match(/\/d\/([a-zA-Z0-9_-]+)/)?.[1] || ''
      }

      const loadProductImage=async(fileId:string)=>{
        if(!fileId)return null
        // Uma tentativa adicional ajuda em falhas transitórias de rede/Drive.
        for(let attempt=0;attempt<2;attempt++){
          let bitmap:ImageBitmap|undefined
          try{
            const response=await fetch(`/api/drive/image/${encodeURIComponent(fileId)}`,{
              headers:{Authorization:`Bearer ${token}`},
              cache:'force-cache'
            })
            if(!response.ok){
              const detail=await response.text().catch(()=> '')
              if(attempt===0&&(response.status===429||response.status>=500))continue
              throw new Error(`API de imagem (${response.status}) ${detail.slice(0,120)}`)
            }
            const blob=await response.blob()
            if(!blob.type.startsWith('image/'))throw new Error(`Arquivo inválido recebido do Drive (${blob.type||'sem tipo'}).`)
            bitmap=await createImageBitmap(blob)
            const maxSide=1000
            const ratio=Math.min(1,maxSide/Math.max(bitmap.width,bitmap.height))
            const canvas=document.createElement('canvas')
            canvas.width=Math.max(1,Math.round(bitmap.width*ratio))
            canvas.height=Math.max(1,Math.round(bitmap.height*ratio))
            const context=canvas.getContext('2d')
            if(!context)throw new Error('Não foi possível preparar a imagem.')
            context.fillStyle='#ffffff'
            context.fillRect(0,0,canvas.width,canvas.height)
            context.drawImage(bitmap,0,0,canvas.width,canvas.height)
            const dataUrl=canvas.toDataURL('image/jpeg',0.72)
            return dataUrl
          }catch(error){
            if(attempt===1){
              console.warn('Foto não incluída no catálogo:',fileId,error)
              return null
            }
          }finally{
            bitmap?.close()
          }
        }
        return null
      }

      const drawHeader=(page:number)=>{
        pdf.setFillColor(...cream);pdf.rect(0,0,pageW,43,'F')
        pdf.setFillColor(...brown);pdf.rect(0,0,5,pageH,'F')
        pdf.setTextColor(...brown);pdf.setFont('helvetica','bold');pdf.setFontSize(22);pdf.text('DOCE CACAU',margin,18)
        pdf.setFont('helvetica','normal');pdf.setFontSize(9);pdf.setTextColor(...muted);pdf.text('CHOCOLATES DISPONÍVEIS',margin,25)
        pdf.setFont('helvetica','bold');pdf.setFontSize(12);pdf.setTextColor(...brown);pdf.text('CATÁLOGO DE PRODUTOS',margin,37)
        pdf.setFont('helvetica','normal');pdf.setFontSize(8);pdf.setTextColor(...muted);pdf.text(`Atualizado em ${dateText}`,pageW-margin,18,{align:'right'});pdf.text('Consulte disponibilidade antes de finalizar seu pedido.',pageW-margin,25,{align:'right'})
        pdf.setDrawColor(...gold);pdf.setLineWidth(.35);pdf.line(margin,45,pageW-margin,45)
        pdf.setFontSize(8);pdf.setTextColor(...muted);pdf.text(`${availableProducts.length} produto(s) disponível(is)`,margin,51);pdf.text(`Página ${page}`,pageW-margin,51,{align:'right'})
      }
      const drawFooter=()=>{
        pdf.setDrawColor(232,218,207);pdf.line(margin,pageH-14,pageW-margin,pageH-14)
        pdf.setFont('helvetica','normal');pdf.setFontSize(7);pdf.setTextColor(...muted)
        pdf.text('Doce Cacau · Catálogo gerado automaticamente pelo estoque da loja',pageW/2,pageH-9,{align:'center'})
      }

      // Busca até quatro fotos simultaneamente. Isso reduz o tempo sem abrir
      // dezenas de requisições e sem manter todas as imagens na memória.
      for(let batchStart=0;batchStart<availableProducts.length;batchStart+=batchSize){
        const batch=availableProducts.slice(batchStart,batchStart+batchSize)
        const images=await Promise.all(batch.map(p=>loadProductImage(resolveDriveId(p))))
        for(let batchIndex=0;batchIndex<batch.length;batchIndex++){
          const index=batchStart+batchIndex
          const p=batch[batchIndex]
          const image=images[batchIndex]
          const page=Math.floor(index/cardsPerPage)+1,local=index%cardsPerPage
          if(local===0){if(index>0)pdf.addPage();drawHeader(page)}
          const col=local%columns,row=Math.floor(local/columns)
          const x=margin+col*(cardW+cardGap),y=startY+row*(cardH+rowGap)
          pdf.setFillColor(255,253,250);pdf.setDrawColor(232,218,207);pdf.setLineWidth(.3)
          pdf.roundedRect(x,y,cardW,cardH,2.5,2.5,'FD')
          const imageX=x+2.5,imageY=y+2.5,imageW=cardW-5,imageH=75
          pdf.setFillColor(...cream);pdf.roundedRect(imageX,imageY,imageW,imageH,1.8,1.8,'F')
          if(image){
            try{
              const dims=pdf.getImageProperties(image)
              const scale=Math.min(imageW/dims.width,imageH/dims.height)
              const fittedW=dims.width*scale,fittedH=dims.height*scale
              pdf.addImage(image,'JPEG',imageX+(imageW-fittedW)/2,imageY+(imageH-fittedH)/2,fittedW,fittedH,`product-${p.id}`,'FAST')
            }catch(error){
              console.warn('Não foi possível inserir imagem no PDF:',p.id,error)
              pdf.setFont('helvetica','normal');pdf.setFontSize(6);pdf.setTextColor(...muted)
              pdf.text('FOTO INDISPONÍVEL',imageX+imageW/2,imageY+imageH/2,{align:'center'})
            }
          }else{
            pdf.setFont('helvetica','normal');pdf.setFontSize(6);pdf.setTextColor(...muted)
            pdf.text('FOTO INDISPONÍVEL',imageX+imageW/2,imageY+imageH/2,{align:'center'})
          }
          const titleY=y+82
          pdf.setFont('helvetica','bold');pdf.setFontSize(7);pdf.setTextColor(...brown)
          const name=pdf.splitTextToSize(p.name||'Produto',cardW-7).slice(0,1)
          pdf.text(name,x+3.5,titleY)
          const meta=[p.brand,p.category].filter(Boolean).join(' · ')
          pdf.setFont('helvetica','normal');pdf.setFontSize(5.5);pdf.setTextColor(...muted)
          if(meta)pdf.text(pdf.splitTextToSize(meta,cardW-7).slice(0,1),x+3.5,y+89)
          pdf.setFont('helvetica','bold');pdf.setFontSize(8);pdf.setTextColor(...brown);pdf.text(money(p.price),x+3.5,y+98)
          pdf.setFont('helvetica','normal');pdf.setFontSize(5.5);pdf.setTextColor(83,126,91);pdf.text('DISPONÍVEL',x+cardW-3.5,y+98,{align:'right'})
          completed++
          setCatalogProgress({current:completed,total:availableProducts.length})
        }
      }

      drawFooter()
      const filename=`doce-cacau-catalogo-${new Date().toISOString().slice(0,10)}.pdf`
      const blob=pdf.output('blob')
      // Não chamar navigator.share aqui: após a geração assíncrona do PDF,
      // o navegador/PWA perde a autorização do gesto original do usuário.
      // A janela foi reservada no clique inicial e recebe o PDF pronto.
      const objectUrl=URL.createObjectURL(blob)
      if(fallbackWindow&&!fallbackWindow.closed){
        fallbackWindow.location.href=objectUrl
      }else{
        const link=document.createElement('a')
        link.href=objectUrl
        link.download=filename
        link.target='_blank'
        link.rel='noopener'
        document.body.appendChild(link)
        link.click()
        link.remove()
      }
      window.setTimeout(()=>URL.revokeObjectURL(objectUrl),5*60*1000)
      notify('Catálogo gerado. O PDF foi aberto; use as opções do visualizador para salvar ou compartilhar.')
    }catch(error){
      if(fallbackWindow&&!fallbackWindow.closed)fallbackWindow.close()
      console.error('Falha ao gerar catálogo PDF:',error)
      const detail=error instanceof Error?error.message:String(error)
      notify(`Falha ao gerar catálogo: ${detail.slice(0,150)}`)
    }finally{
      setCatalogProgress(null)
    }
  }

  function exportReportCsv(){
    const orders=getReportOrders(), cancellations=getReportCancellations()
    const gross=orders.reduce((s,o)=>s+o.total,0)
    const canceled=cancellations.reduce((s,o)=>s+o.total,0)
    const rows=[
      ['Relatório de vendas, estornos e recebimentos - Doce Cacau'],
      ['Período',reportFrom||'Desde o início','até',reportTo||'Hoje'],
      ['Vendas válidas',gross,'Estornos',canceled,'Vendas líquidas',gross-canceled],
      [],
      ['CUSTO E LUCRO DOS PRODUTOS'],
      ['Venda líquida de produtos',getProfitReport(orders).productRevenue,'Custo dos produtos vendidos',getProfitReport(orders).totalCost,'Lucro bruto',getProfitReport(orders).profit??'Incompleto','Margem (%)',getProfitReport(orders).margin??'Incompleta'],
      ['Quantidade com custo atual estimado',getProfitReport(orders).estimatedQuantity,'Quantidade sem custo disponível',getProfitReport(orders).missingQuantity],
      [],
      ['LUCRO POR PRODUTO'],
      ['Produto','Quantidade','Venda líquida','Custo','Lucro','Unidades estimadas','Unidades sem custo'],
      ...getProfitReport(orders).products.map(p=>[p.name,p.quantity,p.revenue,p.cost,p.missingQuantity?'Incompleto':p.profit,p.estimatedQuantity,p.missingQuantity]),
      [],
      ['VENDAS'],
      ['Pedido','Data','Cliente','Vendedor','Total do pedido','Total recebido','Saldo pendente','Status pagamento','Entrega'],
      ...orders.map(o=>[o.id,new Date(o.createdAt).toLocaleString('pt-BR'),o.customer,o.seller,o.total,sumOrderPayments(o),Math.max(0,o.total-sumOrderPayments(o)),o.paymentStatus,o.deliveryStatus]),
      [],
      ['ESTORNOS DE VENDAS'],
      ['Pedido','Data do estorno','Cliente','Vendedor','Valor estornado','Motivo','Responsável','Produtos devolvidos'],
      ...cancellations.map(o=>[o.id,new Date(o.canceledAt||o.createdAt).toLocaleString('pt-BR'),o.customer,o.seller,-Math.abs(o.total),o.cancelReason||'',o.canceledByName||o.updatedByName||'',o.items.map(i=>`${i.name} x${i.quantity}`).join(' | ')]),
      [],
      ['RECEBIMENTOS PRESERVADOS EM VENDAS ESTORNADAS (HISTÓRICO)'],
      ['Pedido','Data do recebimento','Cliente','Responsável','Forma','Valor histórico'],
      ...cancellations.flatMap(o=>(o.payments||[]).map(p=>[o.id,new Date(p.date).toLocaleString('pt-BR'),o.customer,p.user,p.method,p.amount])),
      [],
      ['RECEBIMENTOS DE VENDAS VÁLIDAS'],
      ['Pedido','Data do recebimento','Cliente','Responsável','Forma','Valor'],
      ...orders.flatMap(o=>(o.payments||[]).map(p=>[o.id,new Date(p.date).toLocaleString('pt-BR'),o.customer,p.user,p.method,p.amount]))
    ]
    const csv='\\ufeff'+rows.map(row=>row.map(value=>`"${String(value??'').replace(/"/g,'""')}"`).join(';')).join('\\r\\n')
    const url=URL.createObjectURL(new Blob([csv],{type:'text/csv;charset=utf-8;'}))
    const a=document.createElement('a');a.href=url;a.download=`doce-cacau-relatorio-${reportFrom||'inicio'}-${reportTo||'hoje'}.csv`;a.click();URL.revokeObjectURL(url)
  }
  function exportReportPdf(){
    const orders=getReportOrders(), cancellations=getReportCancellations()
    const receipts=orders.flatMap(o=>(o.payments||[]).map(p=>({...p,order:o})))
      .sort((a,b)=>b.date.localeCompare(a.date))
    const canceledReceipts=cancellations.flatMap(o=>(o.payments||[]).map(p=>({...p,order:o})))
      .sort((a,b)=>b.date.localeCompare(a.date))
    const sold=orders.reduce((s,o)=>s+o.total,0)
    const canceled=cancellations.reduce((s,o)=>s+o.total,0)
    const net=sold-canceled
    const received=receipts.reduce((s,p)=>s+p.amount,0)
    const pending=orders.reduce((s,o)=>s+Math.max(0,o.total-sumOrderPayments(o)),0)
    const profitReport=getProfitReport(orders)
    const docPdf=new jsPDF({orientation:'landscape',unit:'mm',format:'a4'})
    const pageW=297, pageH=210, margin=15
    const brown: [number, number, number]=[91,58,43], muted: [number, number, number]=[145,119,104], cream: [number, number, number]=[250,244,238], gold: [number, number, number]=[190,145,111]
    const currency=(v:number)=>money(v)
    const dateLabel=(v:string)=>v?new Date(`${v}T12:00:00`).toLocaleDateString('pt-BR'):'—'
    const addHeader=(continued=false)=>{
      docPdf.setFillColor(...cream);docPdf.rect(0,0,pageW,38,'F')
      docPdf.setFillColor(...brown);docPdf.rect(0,0,5,pageH,'F')
      docPdf.setTextColor(...brown);docPdf.setFont('helvetica','bold');docPdf.setFontSize(20)
      docPdf.text('DOCE CACAU',margin,17)
      docPdf.setFont('helvetica','normal');docPdf.setFontSize(8);docPdf.setTextColor(...muted)
      docPdf.text('CHOCOLATERIA  |  RELATORIO GERENCIAL',margin,23)
      docPdf.setFont('helvetica','bold');docPdf.setFontSize(15);docPdf.setTextColor(...brown)
      docPdf.text(continued?'RELATORIO DE VENDAS E RECEBIMENTOS (CONT.)':'RELATORIO DE VENDAS E RECEBIMENTOS',margin,33)
      docPdf.setFont('helvetica','normal');docPdf.setFontSize(8);docPdf.setTextColor(...muted)
      docPdf.text(`Periodo: ${dateLabel(reportFrom)} ate ${dateLabel(reportTo)}   |   Emitido em ${new Date().toLocaleString('pt-BR')}`,pageW-margin,17,{align:'right'})
    }
    const addFooter=(page:number)=>{
      docPdf.setDrawColor(225,211,200);docPdf.line(margin,pageH-12,pageW-margin,pageH-12)
      docPdf.setFont('helvetica','normal');docPdf.setFontSize(8);docPdf.setTextColor(...muted)
      docPdf.text('Doce Cacau - Controle interno de vendas e recebimentos',margin,pageH-7)
      docPdf.text(`Pagina ${page}`,pageW-margin,pageH-7,{align:'right'})
    }
    let page=1,y=48
    addHeader()
    const metric=(x:number,label:string,value:string)=>{
      docPdf.setFillColor(255,252,249);docPdf.setDrawColor(230,211,196);docPdf.roundedRect(x,y,63,22,3,3,'FD')
      docPdf.setFont('helvetica','normal');docPdf.setFontSize(8);docPdf.setTextColor(...muted);docPdf.text(label,x+4,y+7)
      docPdf.setFont('helvetica','bold');docPdf.setFontSize(12);docPdf.setTextColor(...brown);docPdf.text(value,x+4,y+16)
    }
    metric(margin,'VENDAS VÁLIDAS',currency(sold))
    metric(margin+67,'ESTORNOS',`-${currency(canceled)}`)
    metric(margin+134,'VENDAS LÍQUIDAS',currency(net))
    metric(margin+201,'TOTAL RECEBIDO',currency(received))
    y+=31
    metric(margin,'CUSTO DOS PRODUTOS',currency(profitReport.totalCost))
    metric(margin+67,'LUCRO BRUTO',profitReport.profit===null?'INCOMPLETO':currency(profitReport.profit))
    metric(margin+134,'MARGEM BRUTA',profitReport.margin===null?'—':`${profitReport.margin.toFixed(1)}%`)
    metric(margin+201,'CUSTO ESTIMADO',String(profitReport.estimatedQuantity))
    y+=31
    const section=(title:string)=>{
      if(y>pageH-28){addFooter(page);docPdf.addPage();page++;addHeader(true);y=48}
      docPdf.setFont('helvetica','bold');docPdf.setFontSize(11);docPdf.setTextColor(...brown);docPdf.text(title,margin,y);y+=7
    }
    const table=(headers:string[],rows:string[][],widths:number[])=>{
      const rowH=8
      const drawRow=(cells:string[],header=false)=>{
        if(y>pageH-20){addFooter(page);docPdf.addPage();page++;addHeader(true);y=48}
        docPdf.setFillColor(...(header?brown:cream));docPdf.setDrawColor(232,220,211)
        docPdf.rect(margin,y-5,pageW-2*margin,rowH, 'FD')
        docPdf.setFont('helvetica',header?'bold':'normal');docPdf.setFontSize(header?7:7);docPdf.setTextColor(...(header?[255,255,255] as [number, number, number]:brown))
        let x=margin+2
        cells.forEach((cell,i)=>{const max=Math.max(12,widths[i]-3);const text=docPdf.splitTextToSize(String(cell??''),max)[0]||'';docPdf.text(text,x,y);x+=widths[i]})
        y+=rowH
      }
      drawRow(headers,true);rows.forEach(row=>drawRow(row))
      y+=5
    }
    section('LUCRO POR PRODUTO')
    table(['Produto','Qtd.','Venda liquida','Custo','Lucro'],
      profitReport.products.map(p=>[p.name,String(p.quantity),currency(p.revenue),currency(p.cost),p.missingQuantity?'Incompleto':currency(p.profit)]),
      [75,18,48,48,48])
    if(profitReport.estimatedQuantity||profitReport.missingQuantity){
      docPdf.setFont('helvetica','normal');docPdf.setFontSize(7);docPdf.setTextColor(...muted)
      docPdf.text(`Unidades com custo atual estimado: ${profitReport.estimatedQuantity} | Unidades sem custo disponivel: ${profitReport.missingQuantity}`,margin,y)
      y+=7
    }
    section('VENDAS')
    table(['Pedido','Data','Cliente','Vendedor','Total','Recebido','Pendente','Pagamento','Entrega'],
      orders.map(o=>[o.id.slice(0,8),new Date(o.createdAt).toLocaleDateString('pt-BR'),o.customer||'Nao informado',o.seller,currency(o.total),currency(sumOrderPayments(o)),currency(Math.max(0,o.total-sumOrderPayments(o))),o.paymentStatus,o.deliveryStatus]),
      [19,19,39,28,25,25,25,25,22])
    section('ESTORNOS DE VENDAS')
    table(['Pedido','Data do estorno','Cliente','Responsavel','Valor estornado','Motivo'],
      cancellations.map(o=>[o.id.slice(0,8),new Date(o.canceledAt||o.createdAt).toLocaleString('pt-BR'),o.customer||'Nao informado',o.canceledByName||o.updatedByName||'',`-${currency(o.total)}`,o.cancelReason||'Nao informado']),
      [22,36,42,34,30,83])
    if(canceledReceipts.length){
      section('RECEBIMENTOS PRESERVADOS EM VENDAS ESTORNADAS (HISTORICO)')
      table(['Pedido','Data','Cliente','Responsavel','Forma','Valor historico'],
        canceledReceipts.map(p=>[p.order.id.slice(0,8),new Date(p.date).toLocaleString('pt-BR'),p.order.customer||'Nao informado',p.user,p.method,currency(p.amount)]),
        [22,34,48,38,55,30])
    }
    section('RECEBIMENTOS REGISTRADOS EM VENDAS VALIDAS')
    table(['Pedido','Data','Cliente','Responsavel','Forma de pagamento','Valor'],
      receipts.map(p=>[p.order.id.slice(0,8),new Date(p.date).toLocaleString('pt-BR'),p.order.customer||'Nao informado',p.user,p.method,currency(p.amount)]),
      [22,34,48,38,55,30])
    if(!orders.length&&!cancellations.length){docPdf.setFont('helvetica','normal');docPdf.setFontSize(9);docPdf.setTextColor(...muted);docPdf.text('Nenhum pedido ou estorno encontrado no periodo selecionado.',margin,y)}
    addFooter(page)
    const pdfBlob=docPdf.output('blob')
    const pdfUrl=URL.createObjectURL(pdfBlob)
    const downloadLink=document.createElement('a')
    downloadLink.href=pdfUrl
    downloadLink.download=`doce-cacau-relatorio-${reportFrom||'inicio'}-${reportTo||'hoje'}.pdf`
    downloadLink.style.display='none'
    document.body.appendChild(downloadLink)
    downloadLink.click()
    downloadLink.remove()
    window.setTimeout(()=>URL.revokeObjectURL(pdfUrl),1000)
  }

  return <div className="app-shell">
    <aside className={`sidebar ${mobileOpen?'open':''}`}><div className="brand"><img src="/logo-doce-cacau.jpeg"/>{newPublicOrders>0&&<button className="dc-new-orders-badge" title={`${newPublicOrders} pedido(s) novo(s) aguardando atendimento`} onClick={()=>setPage('pedidos-loja')}>{newPublicOrders>99?'99+':newPublicOrders}</button>}<button className="mobile-close" onClick={()=>setMobileOpen(false)}><X/></button></div><div className="store-label"><Store size={15}/> PAINEL DA CHOCOLATERIA</div><nav>{nav.map(n=>{const Icon=n.icon;return <button key={n.id} className={page===n.id?'nav-item active':'nav-item'} onClick={()=>{setPage(n.id);setMobileOpen(false);setSearch('')}}><Icon size={19}/>{n.label}{n.id==='pedidos-loja'&&newPublicOrders>0&&<span className="nav-count-badge">{newPublicOrders>99?'99+':newPublicOrders}</span>}{n.id==='orders'&&data.orders.some(o=>o.deliveryStatus==='Reservado')&&<i/>}</button>})}</nav><div className="sidebar-bottom"><div className="user-chip"><div className="avatar">{user.name.slice(0,1).toUpperCase()}</div><div><b>{user.name}</b><small>{user.email}</small></div></div><button className="nav-item" onClick={logout}><LogOut size={18}/> Sair</button></div></aside>
    {mobileOpen&&<div className="mobile-scrim" onClick={()=>setMobileOpen(false)}/>}
    <main className="main"><header className="topbar"><button className="icon-btn menu-toggle" onClick={()=>setMobileOpen(true)}><Menu/></button><div><span className="eyebrow">DOCE CACAU /</span><b>{nav.find(n=>n.id===page)?.label}</b></div><div className="top-actions">{logged&&<button className={`push-toggle ${pushEnabled?'enabled':''}`} onClick={()=>void activatePushNotifications()} disabled={pushBusy||pushEnabled} title={pushEnabled?'Notificações ativadas neste dispositivo':'Ativar notificações de novos pedidos'}><Bell size={17}/>{pushBusy?'Ativando...':pushEnabled?'Notificações ativadas':'Ativar notificações'}</button>}<div className="avatar" title={user.name}>{user.name.slice(0,1).toUpperCase()}</div></div></header>
    <section className="content">
      {page==='dashboard'&&<><div className="welcome"><div><span className="eyebrow">{new Date().toLocaleDateString('pt-BR',{weekday:'long'}).toLocaleUpperCase('pt-BR')} • DOCE CACAU</span><h1>Olá, {user.name.split(' ')[0]}! <span>☕</span></h1><p>Veja como está a sua chocolateria hoje.</p></div><button className="primary" onClick={()=>setPage('pos')}><Plus size={18}/> Nova venda</button></div><div className="stats-grid"><Stat icon={<Wallet/>} label="Vendas do mês" value={money(monthTotal)} hint={`${monthOrders.length} pedidos registrados`}/><Stat icon={<ClipboardList/>} label="Reservas pendentes" value={String(data.orders.filter(o=>o.deliveryStatus==='Reservado'&&!o.isCanceled).length)} hint="Aguardando retirada"/><Stat icon={<TrendingUp/>} label="A receber" value={money(unpaid)} hint="Saldo de pedidos em aberto"/><Stat icon={<Package/>} label="Produtos cadastrados" value={String(activeProducts.length)} hint={`${low.length} com estoque baixo`}/></div><div className="dashboard-grid"><div className="panel"><div className="panel-title"><div><h2>Movimentações recentes</h2><p>Últimas atividades registradas</p></div><button className="text-btn" onClick={()=>setPage('stock')}>Ver estoque</button></div>{data.movements.slice(0,6).length?data.movements.slice(0,6).map(m=><div className="activity" key={m.id}><span className="activity-icon"><Package size={17}/></span><div><b>{m.productName}</b><small>{m.detail} · {m.user}</small></div><strong className={m.type==='Entrada'?'positive':''}>{m.type==='Entrada'?'+':'−'}{m.quantity}</strong></div>):<Empty text="As movimentações aparecerão aqui quando você cadastrar produtos e registrar vendas."/>}</div><div className="panel"><div className="panel-title"><div><h2>Atenção ao estoque</h2><p>Produtos no limite mínimo</p></div><AlertTriangle size={19} className="warning-text"/></div>{low.length?low.slice(0,6).map(p=><div className="stock-alert" key={p.id}><div><b>{p.name}</b><small>Mínimo: {p.minStock} unidades</small></div><span className="badge danger">{p.stock} un.</span></div>):<Empty text="Nenhum produto com estoque baixo."/>}</div></div><div className="panel"><div className="panel-title"><div><h2>Reservas recentes</h2><p>Pedidos aguardando retirada</p></div><button className="text-btn" onClick={()=>setPage('orders')}>Ver todas</button></div><OrderTable orders={data.orders.filter(o=>o.deliveryStatus==='Reservado'&&!o.isCanceled).slice(0,5)} onChange={changeOrder} onPay={setPaymentOrder} onEdit={setOrderEditor} onCancel={setCancelTarget} onDetails={setOrderDetails}/></div></>}
      {page==='products'&&<><PageHeading title="Produtos" desc="Cadastre e organize os chocolates da sua loja." action={<div className="products-heading-actions"><button className="secondary" onClick={()=>setPurchaseModal(true)}><PackagePlus size={17}/> Registrar compra</button><button className="secondary" onClick={()=>void exportProductCatalogPdf()} disabled={!!catalogProgress}><FileText size={17}/> {catalogProgress?`Gerando ${catalogProgress.current}/${catalogProgress.total}`:'Catálogo'}</button><button className="primary" onClick={()=>openProduct()}><Plus size={18}/> Novo produto</button></div>}/><div className="toolbar"><div className="search"><Search/><input placeholder="Buscar por nome, categoria ou código..." value={search} onChange={e=>setSearch(e.target.value)}/></div><button className="secondary" onClick={()=>{setScanTarget('product');setScannerOpen(true)}}><ScanBarcode size={18}/> Ler código</button></div><div className="panel table-panel"><div className="table-wrap"><table><thead><tr><th>Produto</th><th>Código de barras</th><th>Categoria</th><th>Custo</th><th>Preço</th><th>Estoque</th><th></th></tr></thead><tbody>{filteredProducts.map(p=><tr key={p.id}><td><b>{p.name}</b><small>{p.brand} · {p.updatedByName||p.createdByName||'Responsável não identificado'}</small></td><td>{p.barcode||'—'}</td><td>{p.category}</td><td>{money(p.cost)}</td><td><b>{money(p.price)}</b></td><td><span className={`badge ${p.stock<=p.minStock?'danger':'success'}`}>{p.stock} un.</span></td><td><button className="icon-btn" onClick={()=>openProduct(p)}><Pencil size={16}/></button></td></tr>)}</tbody></table>{!filteredProducts.length&&<Empty text="Nenhum produto cadastrado. Comece adicionando seu primeiro chocolate."/>}</div></div>{purchases.length>0&&<div className="panel table-panel purchase-history-panel"><div className="panel-title purchase-history-title"><div><h2>Histórico de compras</h2><p>Consulte as compras e abra cada registro para ver os produtos.</p></div><span className="badge info">{purchases.length} compra(s)</span></div><div className="table-wrap"><table><thead><tr><th>Data</th><th>Fornecedor</th><th>Quantidade de itens</th><th>Valor total</th></tr></thead><tbody>{purchases.slice(0,12).map(purchase=><tr key={purchase.id} className="purchase-history-row" tabIndex={0} role="button" onClick={()=>setSelectedPurchase(purchase)} onKeyDown={e=>{if(e.key==='Enter'||e.key===' '){e.preventDefault();setSelectedPurchase(purchase)}}} title="Abrir detalhes da compra"><td>{new Date(`${purchase.date}T12:00:00`).toLocaleDateString('pt-BR')}</td><td>{purchase.supplier||'Não informado'}</td><td>{purchase.items.reduce((sum,item)=>sum+item.quantity,0)}</td><td><b>{money(purchase.total)}</b></td></tr>)}</tbody></table></div></div>}{archivedProducts.length>0&&<div className="panel table-panel"><div className="panel-title"><div><h2>Produtos arquivados</h2><p>{archivedProducts.length} produto(s) sem estoque há mais de 90 dias. Histórico preservado.</p></div></div><div className="table-wrap"><table><thead><tr><th>Produto</th><th>Arquivado em</th><th>Último estoque</th><th>Ação</th></tr></thead><tbody>{archivedProducts.map(p=><tr key={p.id}><td><b>{p.name}</b><small>{p.brand} · {p.category}</small></td><td>{(p as any).archivedAt?new Date((p as any).archivedAt).toLocaleDateString('pt-BR'):'—'}</td><td>{p.stock} un.</td><td><button className="secondary small" onClick={async()=>{try{if(db){await setDoc(doc(db,'stores','doce-cacau','products',p.id),{archived:false,archivedAt:null,archiveReason:null,outOfStockSince:p.stock>0?null:new Date().toISOString()},{merge:true})}else{await persist({...data,products:data.products.map(x=>x.id===p.id?({...x,archived:false,archivedAt:null,outOfStockSince:x.stock>0?undefined:new Date().toISOString()} as Product):x)})}notify('Produto reativado com sucesso.')}catch(e){notify('Não foi possível reativar: '+(e as Error).message)}}}>Reativar produto</button></td></tr>)}</tbody></table></div></div>}</>}
      {page==='pos'&&<><PageHeading title="Frente de caixa" desc="Registre vendas e reservas de forma rápida."/><div className="pos-layout"><div className="panel"><div className="panel-title"><div><h2>Adicionar produtos</h2><p>Busque pelo nome ou leia um código de barras.</p></div><div className="pos-actions"><button className="secondary" onClick={()=>setPickerOpen(v=>!v)}><Package size={18}/>{pickerOpen?'Ocultar produtos':'Ver produtos'}</button><button className="secondary" onClick={()=>{setScanTarget('cart');setScannerOpen(true)}}><ScanBarcode size={18}/> Câmera</button></div></div><div className="product-search-area"><div className="search"><Search/><input placeholder="Toque para buscar ou digite o produto..." value={search} onFocus={()=>setPickerOpen(true)} onChange={e=>{setSearch(e.target.value);setPickerOpen(true)}}/></div><div className={`product-picker ${pickerOpen?'open':''}`}>{activeProducts.filter(p=>(p.name+' '+p.barcode).toLowerCase().includes(search.toLowerCase())).map(p=><button className="picker-item" key={p.id} onClick={()=>addToCart(p)} disabled={p.stock<=0}><span className="product-thumb">🍫</span><span><b>{p.name}</b><small>{p.stock} disponíveis</small></span><strong>{money(p.price)}</strong><Plus size={17}/></button>)}</div></div></div><div className="panel cart-panel"><div className="panel-title"><div><h2>Seu pedido</h2><p>{cart.reduce((s,i)=>s+i.quantity,0)} itens no carrinho</p></div><button className="text-btn" onClick={()=>setCart([])}>Limpar</button></div>{cart.map(i=><div className="cart-item" key={i.productId}><div><b>{i.name}</b><small>{money(i.unitPrice)} cada</small></div><div className="qty"><button onClick={()=>setCart(c=>c.flatMap(x=>x.productId!==i.productId?[x]:x.quantity>1?[{...x,quantity:x.quantity-1}]:[]))}><Minus size={13}/></button><b>{i.quantity}</b><button onClick={()=>setCart(c=>c.map(x=>x.productId===i.productId?{...x,quantity:x.quantity+1}:x))}><Plus size={13}/></button></div><strong>{money(i.quantity*i.unitPrice)}</strong></div>)}{!cart.length&&<Empty text="Adicione produtos para iniciar a venda."/>}<div className="cart-total"><span>Total</span><strong>{money(total)}</strong></div><button className="primary full" disabled={!cart.length} onClick={()=>setModal('order')}>Continuar pedido</button></div></div></>}
      {page==='orders'&&<><PageHeading title="Vendas e reservas" desc="Acompanhe pagamentos, retiradas e responsáveis."/><div className="toolbar"><div className="search"><Search/><input placeholder="Buscar cliente, vendedor ou pedido..." value={search} onChange={e=>setSearch(e.target.value)}/></div><div className="filter-count">{data.orders.length} pedidos</div></div><div className="panel table-panel"><OrderTable orders={filteredOrders} onChange={changeOrder} onPay={setPaymentOrder} onEdit={setOrderEditor} onCancel={setCancelTarget} onDetails={setOrderDetails}/></div></>}
      {page==='stock'&&<><PageHeading title="Controle de estoque" desc="Entradas, saídas e histórico de movimentações."/>
      <div className="panel table-panel"><div className="table-wrap"><table><thead><tr><th>Produto</th><th>Estoque atual</th><th>Estoque mínimo</th><th>Status</th><th>Ação</th></tr></thead><tbody>{activeProducts.map(p=><tr key={p.id}><td><b>{p.name}</b><small>{p.barcode}</small></td><td>{p.stock}</td><td>{p.minStock}</td><td><div style={{display:'flex',flexDirection:'column',alignItems:'flex-start',gap:5}}><span className={`badge ${p.stock<=p.minStock?'danger':'success'}`}>{p.stock<=p.minStock?'Estoque baixo':'Normal'}</span>{Number(p.stock)<=0&&(()=>{const since=(p as any).outOfStockSince;const elapsed=since?Math.max(0,Math.floor((Date.now()-new Date(since).getTime())/86400000)):0;const remaining=Math.max(0,90-elapsed);const progress=Math.min(100,elapsed/90*100);return <div style={{display:'flex',alignItems:'center',gap:6}} title={`Sem estoque há ${elapsed} dia(s). Arquivamento em ${remaining} dia(s).`}><div style={{width:58,height:4,background:'var(--surface-tertiary)',borderRadius:99,overflow:'hidden'}}><div style={{height:'100%',width:`${progress}%`,background:remaining<=10?'#d97706':'#b77945',borderRadius:99}}/></div><small style={{fontSize:10,color:remaining<=10?'#b45309':'var(--muted)',whiteSpace:'nowrap'}}>{remaining}d p/ arquivar</small></div>})()}</div></td><td><button className="secondary small" onClick={()=>{setEditing(p);setModal('stock')}}>Movimentar</button></td></tr>)}</tbody></table>{!activeProducts.length&&<Empty text="Cadastre produtos para controlar seu estoque."/>}</div></div><div className="panel"><div className="panel-title"><div><h2>Histórico de movimentações</h2><p>Registro de entradas, saídas e reservas</p></div></div>{data.movements.slice(0,30).map(m=><div className="activity" key={m.id}><span className="activity-icon"><RefreshCw size={16}/></span><div><b>{m.productName} · {m.type}</b><small>{m.detail} · {m.user} · {new Date(m.date).toLocaleString('pt-BR')}</small></div><strong>{m.quantity} un.</strong></div>)}</div></>}
      {page==='finance'&&(()=>{
        const now=new Date()
        const start=new Date(now); start.setHours(0,0,0,0)
        if(financeRange==='7days') start.setDate(start.getDate()-6)
        if(financeRange==='30days') start.setDate(start.getDate()-29)
        if(financeRange==='all') start.setTime(0)
        const records=data.orders.filter(order=>!order.isCanceled).flatMap(order=>(order.payments||[]).map(payment=>({ ...payment, orderId:order.id, customer:order.customer, seller:order.seller })))
          .filter(payment=>financeRange==='all'||new Date(payment.date)>=start)
          .sort((a,b)=>b.date.localeCompare(a.date))
        const received=records.reduce((sum,p)=>sum+p.amount,0)
        const byMethod=records.reduce((acc,p)=>{acc[p.method]=(acc[p.method]||0)+p.amount;return acc},{} as Record<string,number>)
        const pending=data.orders.reduce((sum,o)=>sum+Math.max(0,o.total-sumOrderPayments(o)),0)
        return <><PageHeading title="Financeiro" desc="Acompanhe automaticamente tudo o que foi recebido e o que ainda falta receber."/>
          <div className="toolbar finance-filters">
            <div className="segmented">
              {([['today','Hoje'],['7days','7 dias'],['30days','30 dias'],['all','Tudo']] as const).map(([value,label])=><button key={value} className={financeRange===value?'active':''} onClick={()=>setFinanceRange(value)}>{label}</button>)}
            </div>
          </div>
          <div className="stats-grid">
            <Stat icon={<Wallet/>} label="Total recebido" value={money(received)} hint="Pagamentos registrados no período"/>
            <Stat icon={<CalendarDays/>} label="Recebimentos" value={String(records.length)} hint="Lançamentos de pagamento"/>
            <Stat icon={<AlertTriangle/>} label="Saldo a receber" value={money(pending)} hint="Todos os pedidos em aberto"/>
            <Stat icon={<ShoppingCart/>} label="Pedidos com recebimento" value={String(new Set(records.map(p=>p.orderId)).size)} hint="Pedidos que tiveram pagamento"/>
          </div>
          <div className="grid-two finance-methods">
            <div className="panel"><div className="panel-title"><div><h2>Recebido por forma de pagamento</h2><p>Somente valores efetivamente registrados</p></div></div>
              {Object.entries(byMethod).length?Object.entries(byMethod).sort((a,b)=>b[1]-a[1]).map(([method,value])=><div className="activity" key={method}><div><b>{method}</b></div><strong>{money(value)}</strong></div>):<Empty text="Ainda não há recebimentos neste período."/>}
            </div>
            <div className="panel"><div className="panel-title"><div><h2>Contas a receber</h2><p>Pedidos com saldo pendente</p></div></div>
              {data.orders.filter(o=>!o.isCanceled&&o.total-sumOrderPayments(o)>0.001).sort((a,b)=>b.createdAt.localeCompare(a.createdAt)).slice(0,8).map(o=><div className="activity finance-due-row" key={o.id}><div><b>{o.customer||'Cliente não informado'}</b><small>{o.seller} · {o.paymentStatus} · Pedido #{o.id.slice(0,7)}</small></div><strong>{money(o.total-sumOrderPayments(o))}</strong><button className="primary small" onClick={()=>setPaymentOrder(o)}>Registrar pagamento</button></div>)}
              {!data.orders.some(o=>!o.isCanceled&&o.total-sumOrderPayments(o)>0.001)&&<Empty text="Nenhum valor pendente."/>}
            </div>
          </div>
          <div className="panel"><div className="panel-title"><div><h2>Histórico de recebimentos</h2><p>Data, pedido, responsável e forma de pagamento</p></div></div>
            {records.length?records.map((p)=><div className="activity finance-record" key={p.id}><div><b>{money(p.amount)} · {p.customer||'Cliente não informado'}</b><small>Pedido #{p.orderId.slice(0,8)} · {p.method} · {p.user} · {new Date(p.date).toLocaleString('pt-BR')}</small></div><strong>{p.seller}</strong></div>):<Empty text="Nenhum recebimento registrado neste período."/>}
          </div>
        </>
      })()}
      {page==='reports'&&(()=>{
        const orders=getReportOrders(), cancellations=getReportCancellations()
        const receipts=orders.flatMap(o=>(o.payments||[]).map(p=>({...p,order:o})))
          .sort((a,b)=>b.date.localeCompare(a.date))
        const received=receipts.reduce((s,p)=>s+p.amount,0)
        const sold=orders.reduce((s,o)=>s+o.total,0)
        const canceled=cancellations.reduce((s,o)=>s+o.total,0)
        const net=sold-canceled
        const pending=orders.reduce((s,o)=>s+Math.max(0,o.total-sumOrderPayments(o)),0)
        const profitReport=getProfitReport(orders)
        const methods=receipts.reduce((a,p)=>{a[p.method]=(a[p.method]||0)+p.amount;return a},{} as Record<string,number>)
        const sellers=orders.reduce((a,o)=>{a[o.seller]??={count:0,total:0,received:0};a[o.seller].count++;a[o.seller].total+=o.total;a[o.seller].received+=sumOrderPayments(o);return a},{} as Record<string,{count:number,total:number,received:number}>)
        return <div className="reports-print-area">
          <PageHeading title="Relatórios" desc="Vendas e recebimentos no período selecionado." action={<div className="report-actions"><button className="secondary" onClick={exportReportCsv}><FileSpreadsheet size={16}/> Exportar Excel</button><button type="button" className="primary" onClick={exportReportPdf}><FileText size={16}/> Exportar PDF</button></div>}/>
          <div className="report-tabs"><button type="button" className={reportView==='general'?'active':''} onClick={()=>setReportView('general')}>Relatórios gerais</button><button type="button" className={reportView==='purchases'?'active':''} onClick={()=>setReportView('purchases')}>Desempenho das compras</button></div>
          {reportView==='purchases'&&(()=>{
            const rows=purchases.filter(p=>(!reportFrom||p.date>=reportFrom)&&(!reportTo||p.date<=reportTo)).map(p=>{
              const batchesForPurchase=stockBatches.filter(b=>b.purchaseId===p.id)
              const remaining=batchesForPurchase.reduce((sum,b)=>sum+Math.max(0,Number(b.remainingQuantity)||0),0)
              const remainingCost=batchesForPurchase.reduce((sum,b)=>sum+Math.max(0,Number(b.remainingQuantity)||0)*Math.max(0,Number(b.unitCost)||0),0)
              let soldQty=0,revenue=0,costSold=0
              data.orders.filter(o=>!o.isCanceled).forEach(order=>{
                const orderItems=order.items||[]
                const grossSubtotal=orderItems.reduce((sum,item)=>sum+Math.max(0,Number(item.unitPrice)||0)*Math.max(0,Number(item.quantity)||0),0)
                const recordedSubtotal=Number.isFinite(Number(order.subtotal))?Number(order.subtotal):grossSubtotal
                const discount=Math.max(0,Number(order.discount)||Math.max(0,grossSubtotal-recordedSubtotal))
                orderItems.forEach(item=>{
                  const itemGross=Math.max(0,Number(item.unitPrice)||0)*Math.max(0,Number(item.quantity)||0)
                  const itemDiscount=grossSubtotal>0?discount*(itemGross/grossSubtotal):0
                  const netUnitPrice=Math.max(0,itemGross-itemDiscount)/Math.max(1,Number(item.quantity)||0)
                  ;(item.lotAllocations||[]).filter(a=>a.purchaseId===p.id).forEach(a=>{
                    const q=Math.max(0,Number(a.quantity)||0)
                    soldQty+=q;revenue+=q*netUnitPrice;costSold+=q*(Number(a.unitCost)||0)
                  })
                })
              })
              const invested=Number(p.total)||0
              const expectedRevenue=p.items.every(i=>Number.isFinite(Number(i.salePrice)))?p.items.reduce((sum,i)=>sum+i.quantity*(Number(i.salePrice)||0),0):null
              const expectedProfit=expectedRevenue===null?null:expectedRevenue-invested
              const realizedProfit=revenue-costSold
              const remainingPotential=p.items.every(i=>Number.isFinite(Number(i.salePrice)))?p.items.reduce((sum,i)=>{
                const batch=batchesForPurchase.find(b=>b.id===i.batchId)
                return sum+(Math.max(0,Number(batch?.remainingQuantity)||0)*(Number(i.salePrice)||0))
              },0):null
              const progressQty=p.items.reduce((sum,i)=>sum+i.quantity,0)
              return {purchase:p,invested,soldQty,revenue,costSold,realizedProfit,remaining,remainingCost,remainingPotential,expectedRevenue,expectedProfit,progress:progressQty?soldQty/progressQty*100:0}
            })
            const totals=rows.reduce((acc,r)=>({invested:acc.invested+r.invested,revenue:acc.revenue+r.revenue,realizedProfit:acc.realizedProfit+r.realizedProfit,remainingCost:acc.remainingCost+r.remainingCost}),{invested:0,revenue:0,realizedProfit:0,remainingCost:0})
            return <div className="panel"><div className="panel-title"><div><h2>Desempenho das compras</h2><p>Compare o investimento de cada compra com as vendas vinculadas aos seus lotes FIFO. Compras antigas sem preço de venda histórico aparecem sem previsão.</p></div></div>
              <div className="stats-grid purchase-performance-summary">
                <Stat icon={<Wallet/>} label="Total investido" value={money(totals.invested)} hint={`${rows.length} compra(s) no período`}/>
                <Stat icon={<ShoppingCart/>} label="Faturamento gerado" value={money(totals.revenue)} hint="Vendas vinculadas aos lotes FIFO"/>
                <Stat icon={<TrendingUp/>} label="Lucro realizado" value={money(totals.realizedProfit)} hint="Faturamento menos custo vendido"/>
                <Stat icon={<Package/>} label="Estoque restante" value={money(totals.remainingCost)} hint="Valor pelo custo dos lotes disponíveis"/>
              </div>
              {rows.length?<div className="table-wrap"><table><thead><tr><th>Compra / fornecedor</th><th>Investimento</th><th>Vendido</th><th>Faturamento</th><th>Lucro realizado</th><th>Estoque restante</th><th>Lucro previsto</th><th>Lucro previsto realizado</th></tr></thead><tbody>
                {rows.map(r=><tr key={r.purchase.id}><td><b>{new Date(r.purchase.date+'T12:00:00').toLocaleDateString('pt-BR')}</b><small>{r.purchase.supplier||'Fornecedor não informado'} · {r.purchase.items.length} produto(s)</small></td><td>{money(r.invested)}</td><td>{r.soldQty} un. ({r.progress.toFixed(0)}%)</td><td>{money(r.revenue)}</td><td><b>{money(r.realizedProfit)}</b></td><td>{r.remaining} un.{r.remainingPotential!==null&&<small>Potencial de venda: {money(r.remainingPotential)}</small>}</td><td>{r.expectedProfit===null?'Sem histórico':money(r.expectedProfit)}</td><td>{r.expectedProfit===null||r.expectedProfit<=0?'—':`${(r.realizedProfit/r.expectedProfit*100).toFixed(1).replace('.',',')}%`}</td></tr>)}
              </tbody></table></div>:<Empty text="Nenhuma compra encontrada no período selecionado."/>}
              <p className="muted-note">O lucro realizado considera somente vendas não estornadas e custos registrados nas alocações FIFO. O lucro previsto usa o preço de venda salvo na compra. Compras anteriores à implantação desse histórico não recebem estimativas retroativas.</p>
            </div>
          })()}
          {reportView==='general'&&<>
          <div className="panel report-period"><div className="panel-title"><div><h2>Período do relatório</h2><p>Escolha as datas para atualizar os indicadores e as exportações.</p></div></div><div className="report-date-fields"><label>Data inicial<input type="date" value={reportFrom} max={reportTo||undefined} onChange={e=>setReportFrom(e.target.value)}/></label><label>Data final<input type="date" value={reportTo} min={reportFrom||undefined} onChange={e=>setReportTo(e.target.value)}/></label></div></div>
          <details className="report-collapsible"><summary><span><b>Indicadores de vendas e recebimentos</b><small>Vendas válidas, estornos, vendas líquidas e total recebido</small></span><span className="collapse-action">Ver detalhes</span></summary>
          <div className="stats-grid">
            <Stat icon={<Wallet/>} label="Vendas válidas" value={money(sold)} hint={`${orders.length} pedidos não estornados`}/>
            <Stat icon={<Undo2/>} label="Total estornado" value={money(canceled)} hint={`${cancellations.length} estorno(s) no período`}/>
            <Stat icon={<TrendingUp/>} label="Vendas líquidas" value={money(net)} hint="Vendas válidas menos estornos"/>
            <Stat icon={<Check/>} label="Total recebido" value={money(received)} hint="Pagamentos de vendas válidas"/>
          </div></details>
          <details className="report-collapsible"><summary><span><b>Indicadores operacionais</b><small>Saldo a receber e pedidos entregues</small></span><span className="collapse-action">Ver detalhes</span></summary>
          <div className="stats-grid">
            <Stat icon={<AlertTriangle/>} label="Saldo a receber" value={money(pending)} hint="Somente pedidos não estornados"/>
            <Stat icon={<CalendarDays/>} label="Pedidos entregues" value={String(orders.filter(o=>o.deliveryStatus==='Entregue').length)} hint="Entregas concluídas"/>
          </div></details>
          <details className="report-collapsible"><summary><span><b>Indicadores de custos e lucratividade</b><small>Custo dos produtos, lucro bruto, margem e custos estimados</small></span><span className="collapse-action">Ver detalhes</span></summary>
          <div className="stats-grid">
            <Stat icon={<Package/>} label="Custo dos produtos" value={money(profitReport.totalCost)} hint="Custo histórico ou estimado"/>
            <Stat icon={<TrendingUp/>} label="Lucro bruto" value={profitReport.profit===null?'Incompleto':money(profitReport.profit)} hint={profitReport.missingQuantity?'Há itens sem custo disponível':'Venda líquida dos produtos menos custos'}/>
            <Stat icon={<BarChart3/>} label="Margem bruta" value={profitReport.margin===null?'—':`${profitReport.margin.toFixed(1).replace('.',',')}%`} hint="Lucro bruto ÷ venda líquida dos produtos"/>
            <Stat icon={<AlertTriangle/>} label="Custo estimado" value={`${profitReport.estimatedQuantity} un.`} hint={`${profitReport.missingQuantity} un. sem custo disponível`}/>
          </div></details>
          <details className="report-collapsible"><summary><span><b>Lucro por produto</b><small>Venda líquida, custo e lucro dos itens vendidos</small></span><span className="collapse-action">Ver detalhes</span></summary>
          <div className="panel">
            <div className="panel-title"><div><h2>Lucro por produto</h2><p>Venda líquida, custo e lucro dos itens vendidos no período.</p></div></div>
            {profitReport.products.length?<div className="table-wrap"><table><thead><tr><th>Produto</th><th>Quantidade</th><th>Venda líquida</th><th>Custo</th><th>Lucro</th></tr></thead><tbody>
              {profitReport.products.map(p=><tr key={p.productId}><td><b>{p.name}</b>{p.estimatedQuantity>0&&<small>Custo atual estimado em {p.estimatedQuantity} unidade(s)</small>}{p.missingQuantity>0&&<small>Sem custo cadastrado para {p.missingQuantity} unidade(s)</small>}</td><td>{p.quantity}</td><td>{money(p.revenue)}</td><td>{money(p.cost)}</td><td><b>{p.missingQuantity?'Incompleto':money(p.profit)}</b></td></tr>)}
            </tbody></table></div>:<Empty text="Nenhuma venda de produto neste período."/>}
            {(profitReport.estimatedQuantity>0||profitReport.missingQuantity>0)&&<p className="muted-note">Vendas antigas sem custo histórico usam o custo atual do cadastro como estimativa. Itens sem custo disponível não entram no cálculo do lucro total.</p>}
          </div></details>
          <div className="panel product-sales-filter-panel">
            <div className="panel-title"><div><h2>Vendas por produto</h2><p>Selecione um produto para localizar todas as vendas que incluem esse item no período escolhido.</p></div></div>
            <div className="report-date-fields product-sales-filter-fields">
              <label>Produto
                <select value={productSalesFilter} onChange={e=>setProductSalesFilter(e.target.value)}>
                  <option value="">Selecione um produto</option>
                  {[...data.products].sort((a,b)=>a.name.localeCompare(b.name,'pt-BR')).map(product=><option key={product.id} value={product.id}>{product.name}</option>)}
                </select>
              </label>
              {productSalesFilter&&<button type="button" className="secondary" onClick={()=>setProductSalesFilter('')}>Limpar filtro</button>}
            </div>
            {productSalesFilter&&(()=>{
              const matching=orders.flatMap(order=>{
                const lineSubtotal=order.items.reduce((sum,item)=>sum+Math.max(0,Number(item.unitPrice)||0)*Math.max(0,Number(item.quantity)||0),0)
                const recordedSubtotal=Number.isFinite(Number(order.subtotal))?Number(order.subtotal):lineSubtotal
                const discount=Math.max(0,Number(order.discount)||Math.max(0,lineSubtotal-recordedSubtotal))
                return order.items.filter(item=>item.productId===productSalesFilter).map(item=>{
                  const quantity=Math.max(0,Number(item.quantity)||0)
                  const gross=Math.max(0,Number(item.unitPrice)||0)*quantity
                  const allocatedDiscount=lineSubtotal>0?discount*(gross/lineSubtotal):0
                  return {order,item,quantity,revenue:Math.max(0,gross-allocatedDiscount)}
                })
              })
              const quantity=matching.reduce((sum,row)=>sum+row.quantity,0)
              const revenue=matching.reduce((sum,row)=>sum+row.revenue,0)
              return <><div className="stats-grid"><Stat icon={<ShoppingCart/>} label="Vendas encontradas" value={String(matching.length)} hint="Pedidos válidos no período"/><Stat icon={<Package/>} label="Unidades vendidas" value={String(quantity)} hint="Quantidade deste produto"/><Stat icon={<Wallet/>} label="Venda líquida do produto" value={money(revenue)} hint="Desconto rateado proporcionalmente"/></div>
                {matching.length?<div className="table-wrap"><table><thead><tr><th>Venda / Cliente</th><th>Data</th><th>Vendedor</th><th>Quantidade</th><th>Preço unitário</th><th>Valor líquido</th><th>Pagamento</th><th>Entrega</th></tr></thead><tbody>
                  {matching.map(({order,item,quantity,revenue})=><tr key={`${order.id}-${item.productId}`}><td><b>{order.customer||'Cliente não informado'}</b><small>#{order.id.slice(0,8)}</small></td><td>{new Date(order.createdAt).toLocaleDateString('pt-BR')}</td><td>{order.seller}</td><td>{quantity}</td><td>{money(item.unitPrice)}</td><td><b>{money(revenue)}</b></td><td>{order.paymentStatus}</td><td>{order.deliveryStatus}</td></tr>)}
                </tbody></table></div>:<Empty text="Nenhuma venda deste produto encontrada no período selecionado."/>}
              </>
            })()}
            {!productSalesFilter&&<Empty text="Escolha um produto para visualizar as vendas relacionadas."/>}
          </div>
          <details className="report-collapsible"><summary><span><b>Resumo por forma de pagamento e funcionário</b><small>Recebimentos e vendas agrupados</small></span><span className="collapse-action">Ver detalhes</span></summary>
          <div className="grid-two report-grids">
            <div className="panel"><div className="panel-title"><div><h2>Recebimentos por forma de pagamento</h2><p>Valores registrados no período</p></div></div>
              {Object.entries(methods).length?Object.entries(methods).sort((a,b)=>b[1]-a[1]).map(([method,value])=><div className="activity" key={method}><div><b>{method}</b></div><strong>{money(value)}</strong></div>):<Empty text="Nenhum recebimento neste período."/>}
            </div>
            <div className="panel"><div className="panel-title"><div><h2>Vendas por funcionário</h2><p>Pedidos, valor vendido e recebido</p></div></div>
              {Object.entries(sellers).length?Object.entries(sellers).map(([name,v])=><div className="activity" key={name}><div><b>{name}</b><small>{v.count} pedidos · Recebido {money(v.received)}</small></div><strong>{money(v.total)}</strong></div>):<Empty text="Nenhuma venda neste período."/>}
            </div>
          </div></details>
          <details className="report-collapsible"><summary><span><b>Detalhamento das vendas</b><small>Pedidos, valores, pagamentos e entrega</small></span><span className="collapse-action">Ver detalhes</span></summary>
          <div className="panel"><div className="panel-title"><div><h2>Detalhamento das vendas</h2><p>Pedidos, valores, pagamentos e entrega</p></div></div>
            <div className="table-wrap"><table><thead><tr><th>Pedido / Cliente</th><th>Data</th><th>Vendedor</th><th>Total</th><th>Recebido</th><th>Saldo</th><th>Pagamento</th><th>Entrega</th></tr></thead><tbody>
              {orders.map(o=><tr key={o.id}><td><b>{o.customer||'Cliente não informado'}</b><small>#{o.id.slice(0,8)}</small></td><td>{new Date(o.createdAt).toLocaleDateString('pt-BR')}</td><td>{o.seller}<small>{o.updatedByName?`Última alteração: ${o.updatedByName}`:'Cadastro original'}</small></td><td>{money(o.total)}</td><td>{money(sumOrderPayments(o))}</td><td>{money(Math.max(0,o.total-sumOrderPayments(o)))}</td><td>{o.paymentStatus}</td><td>{o.deliveryStatus}</td></tr>)}
            </tbody></table></div>
            {!orders.length&&<Empty text="Nenhum pedido encontrado neste período."/>}
          </div></details>
          <details className="report-collapsible"><summary><span><b>Estornos de vendas</b><small>Vendas canceladas, valores e produtos devolvidos</small></span><span className="collapse-action">Ver detalhes</span></summary>
          <div className="panel"><div className="panel-title"><div><h2>Estornos de vendas</h2><p>Estornos registrados no período, com valor negativo para conferência.</p></div></div>
            {cancellations.length?<div className="table-wrap"><table><thead><tr><th>Pedido / Cliente</th><th>Data do estorno</th><th>Responsável</th><th>Valor estornado</th><th>Motivo</th><th>Produtos devolvidos</th></tr></thead><tbody>
              {cancellations.map(o=><tr key={`cancel-${o.id}`}><td><b>{o.customer||'Cliente não informado'}</b><small>#{o.id.slice(0,8)}</small></td><td>{new Date(o.canceledAt||o.createdAt).toLocaleString('pt-BR')}</td><td>{o.canceledByName||o.updatedByName||'—'}</td><td><b style={{color:"#b4534b"}}>− {money(o.total)}</b></td><td>{o.cancelReason||'—'}</td><td>{o.items.map(i=>`${i.name} × ${i.quantity}`).join(', ')}</td></tr>)}
            </tbody></table></div>:<Empty text="Nenhum estorno registrado neste período."/>}
          </div></details>
          <details className="report-collapsible"><summary><span><b>Recebimentos preservados em vendas estornadas</b><small>Histórico dos pagamentos de vendas canceladas</small></span><span className="collapse-action">Ver detalhes</span></summary>
          <div className="panel"><div className="panel-title"><div><h2>Recebimentos preservados em vendas estornadas</h2><p>Histórico original dos pagamentos; não são somados ao total recebido das vendas válidas.</p></div></div>
            {cancellations.some(o=>(o.payments||[]).length>0)?cancellations.flatMap(o=>(o.payments||[]).map(p=>({...p,order:o}))).sort((a,b)=>b.date.localeCompare(a.date)).map(p=><div className="activity" key={`canceled-payment-${p.order.id}-${p.id}`}><div><b>{money(p.amount)} · {p.order.customer||'Cliente não informado'}</b><small>Pedido #{p.order.id.slice(0,8)} · {p.method} · {p.user} · Venda estornada</small></div><strong>{p.order.canceledByName||p.order.updatedByName||'—'}</strong></div>):<Empty text="Não há pagamentos preservados em vendas estornadas neste período."/>}
          </div></details>
          <details className="report-collapsible"><summary><span><b>Histórico de recebimentos</b><small>Baixas registradas, forma de pagamento e responsável</small></span><span className="collapse-action">Ver detalhes</span></summary>
          <div className="panel"><div className="panel-title"><div><h2>Histórico de recebimentos</h2><p>Cada baixa registrada, com forma de pagamento e responsável</p></div></div>
            {receipts.length?receipts.map(p=><div className="activity" key={p.id}><div><b>{money(p.amount)} · {p.order.customer||'Cliente não informado'}</b><small>Pedido #{p.order.id.slice(0,8)} · {p.method} · {p.user} · {new Date(p.date).toLocaleString('pt-BR')}</small></div></div>):<Empty text="Nenhum recebimento registrado neste período."/>}
          </div></details>
          </>}
        </div>
      })()}
      {page==='catalogo'&&<>
        <PageHeading title="Catálogo" desc="Escolha como deseja apresentar os produtos da Doce Cacau."/>
        <div className="catalog-options-grid">
          <div className="panel catalog-option-card">
            <span className="catalog-option-icon"><FileText size={23}/></span>
            <h2>Catálogo em PDF</h2>
            <p>Gere e baixe um arquivo PDF com fotos, nomes, categorias e preços dos produtos que possuem estoque disponível. Ideal para enviar pelo WhatsApp ou compartilhar com clientes.</p>
            <button className="primary" onClick={()=>void exportProductCatalogPdf()} disabled={!!catalogProgress}><FileText size={17}/> {catalogProgress?`Gerando catálogo ${catalogProgress.current}/${catalogProgress.total}`:'Baixar catálogo PDF'}</button>{catalogProgress&&<p role="status" aria-live="polite">Preparando PDF: {catalogProgress.current} de {catalogProgress.total} produtos. Mantenha o aplicativo aberto até concluir.</p>}
          </div>
          <div className="panel catalog-option-card">
            <span className="catalog-option-icon"><Store size={23}/></span>
            <h2>Loja virtual</h2>
            <p>Configure o catálogo online para seus clientes consultarem os produtos e enviarem pedidos diretamente pela internet.</p>
            <button className="secondary" onClick={()=>setPage('loja')}><Store size={17}/> Configurar loja virtual</button>
          </div>
        </div>
        <DriveConnectionPanel notify={notify}/>
      </>}
      {page==='loja'&&<LojaVirtual initialSettings={lojaSettings} onSave={saveLojaSettings}/> }
      {page==='pedidos-loja'&&<PedidosLojaAdmin getToken={getAdminToken} onPendingCountChange={setNewPublicOrders}/>}
      {page==='users'&&<><PageHeading title="Equipe" desc="Todos os integrantes têm perfil de administrador e acesso aos mesmos dados."/>
        <div className="panel" id="team-profile">
          <div className="panel-title"><div><h2>{selectedTeamUser?.uid===auth?.currentUser?.uid?'Meu perfil':selectedTeamUser?'Editar administrador':'Editar perfil'}</h2><p>{selectedTeamUser?'Altere o nome que aparece nos registros e na equipe.':'Selecione um usuário na lista abaixo para editar seu nome.'}</p></div></div>
          <form className="team-create-form team-profile-form" onSubmit={saveOwnProfile}>
            <label>Nome<input value={profileName} onChange={e=>setProfileName(e.target.value)} placeholder="Selecione um usuário" required disabled={!selectedTeamUser}/></label>
            <label>E-mail<input value={selectedTeamUser?.email||''} readOnly disabled/></label>
            <button className="primary" type="submit" disabled={!selectedTeamUser||savingProfile||profileName.trim()===selectedTeamUser?.name}>{savingProfile?'Salvando...':'Salvar nome'}</button>
          </form>
        </div>
        <div className="panel">
          <div className="panel-title"><div><h2>Cadastrar administrador</h2><p>Crie um acesso individual sem sair da sua conta atual.</p></div></div>
          <form className="team-create-form" onSubmit={addTeamUser}>
            <label>Nome<input value={newTeamName} onChange={e=>setNewTeamName(e.target.value)} placeholder="Nome do usuário" required/></label>
            <label>E-mail<input type="email" value={newTeamEmail} onChange={e=>setNewTeamEmail(e.target.value)} placeholder="email@exemplo.com" required/></label>
            <label>Senha inicial<input type="password" minLength={6} value={newTeamPassword} onChange={e=>setNewTeamPassword(e.target.value)} placeholder="Mínimo de 6 caracteres" required/></label>
            <button className="primary" type="submit" disabled={creatingTeamUser}>{creatingTeamUser?'Cadastrando...':'Adicionar administrador'}</button>
          </form>
          <div className="notice team-notice"><Users/><div><b>Permissões iguais para todos</b><p>Todos os administradores visualizam e gerenciam os mesmos produtos, estoque, vendas, reservas e financeiro. Cada operação fica registrada com o usuário responsável.</p></div></div>
        </div>
        <div className="panel table-panel">
          <div className="panel-title"><div><h2>Usuários cadastrados</h2><p>{teamUsers.length} administrador(es) com acesso à loja.</p></div></div>
          <div className="table-wrap"><table><thead><tr><th>Nome</th><th>E-mail</th><th>Perfil</th><th>Último acesso</th><th>Situação</th></tr></thead><tbody>
            {teamUsers.map(member=><tr key={member.uid} className={`team-user-row ${selectedTeamUser?.uid===member.uid?'selected':''}`} onClick={()=>{setSelectedTeamUser(member);setProfileName(member.name||'');document.getElementById('team-profile')?.scrollIntoView({behavior:'smooth',block:'center'})}} title="Clique para editar este usuário"><td><b>{member.name||'Usuário'}</b>{member.uid===auth?.currentUser?.uid&&<small>Você</small>}</td><td>{member.email}</td><td><span className="badge success">Administrador</span></td><td>{member.lastLoginAt?.toDate?member.lastLoginAt.toDate().toLocaleString('pt-BR'):'Ainda não acessou'}</td><td><span className="badge success">{member.active===false?'Inativo':'Ativo'}</span></td></tr>)}
          </tbody></table>{!teamUsers.length&&<Empty text="Nenhum usuário encontrado."/>}</div>
          <p className="muted">Conectado como: {user.name} · {user.email}</p>
        </div>
      </>}
    </section></main>
    {purchaseModal&&<PurchaseForm products={activeProducts} onClose={()=>setPurchaseModal(false)} onSave={saveStockPurchase} onCreateProduct={createProductForPurchase} onScanBarcode={()=>{setScannedBarcode('');setScanTarget('product');setScannerOpen(true)}} scannedBarcode={scannedBarcode}/>}
    {selectedPurchase&&<PurchaseDetails purchase={selectedPurchase} batches={stockBatches} onClose={()=>setSelectedPurchase(null)} onDeleteTest={()=>void deleteTestPurchase(selectedPurchase)}/>}
    {modal==='product'&&<ProductForm product={editing} onClose={()=>setModal(null)} onSave={saveProduct} onDelete={deleteProduct} onScan={()=>{setScanTarget('product');setScannerOpen(true)}} scannedBarcode={scannedBarcode} onLookup={lookupBarcode} notify={notify}/>}
    {scannerOpen&&<Scanner onClose={()=>setScannerOpen(false)} onScan={findBarcode}/>}
    {modal==='stock'&&editing&&<StockForm product={editing} onClose={()=>setModal(null)} onSave={adjustStock}/>}
    {modal==='order'&&<OrderForm total={total} pixSettings={lojaSettings} onClose={()=>setModal(null)} onSave={finishOrder}/>}
    {paymentOrder&&<PaymentForm order={paymentOrder} onClose={()=>setPaymentOrder(null)} onSave={registerPayment}/>}
    {orderEditor&&<OrderEditForm order={orderEditor} products={activeProducts} onClose={()=>setOrderEditor(null)} onSave={patch=>saveOrderEdit(orderEditor,patch)}/>}
    {orderDetails&&<OrderDetails order={orderDetails} onClose={()=>setOrderDetails(null)}/>}
    {cancelTarget&&<CancelOrderDialog order={cancelTarget} onClose={()=>setCancelTarget(null)} onConfirm={reason=>cancelOrder(cancelTarget,reason)}/> } 
    {toast&&<div className="toast">{toast}</div>}
  </div>
}

function Stat({icon,label,value,hint}:{icon:React.ReactNode;label:string;value:string;hint:string}){return <div className="stat-card"><span className="stat-icon">{icon}</span><span className="stat-label">{label}</span><strong>{value}</strong><small>{hint}</small></div>}
function PageHeading({title,desc,action}:{title:string;desc:string;action?:React.ReactNode}){return <div className="page-heading"><div><h1>{title}</h1><p>{desc}</p></div>{action}</div>}
function DriveConnectionPanel({notify}:{notify:(message:string)=>void}){
 const [connected,setConnected]=useState<boolean|null>(null)
 const [checking,setChecking]=useState(false)
 async function refresh(){setChecking(true);try{const token=await auth.currentUser?.getIdToken();if(!token)throw new Error('Sessão não encontrada.');const response=await fetch('/api/drive/status',{headers:{Authorization:`Bearer ${token}`},cache:'no-store'});const value=await response.json().catch(()=>null);setConnected(Boolean(response.ok&&value?.connected))}catch{setConnected(false)}finally{setChecking(false)}}
 useEffect(()=>{void refresh();const onFocus=()=>void refresh();const onMessage=(event:MessageEvent)=>{if(event.origin===window.location.origin&&event.data?.type==='DOCE_CACAU_DRIVE_CONNECTED')void refresh()};window.addEventListener('focus',onFocus);window.addEventListener('message',onMessage);return()=>{window.removeEventListener('focus',onFocus);window.removeEventListener('message',onMessage)}},[])
 async function connect(){const popup=window.open('about:blank','_blank');try{if(!popup)throw new Error('Permita janelas pop-up para conectar o Google Drive.');popup.document.title='Conectando Google Drive...';popup.document.body.innerHTML='<p style="font-family:Arial;padding:24px">Preparando conexão segura com o Google Drive...</p>';const token=await auth.currentUser?.getIdToken();if(!token)throw new Error('Entre novamente no sistema.');const response=await fetch('/api/drive/connect',{headers:{Authorization:`Bearer ${token}`},cache:'no-store'});const value=await response.json();if(!response.ok)throw new Error(value.error||'Não foi possível iniciar a conexão.');popup.location.href=value.url}catch(error){popup?.close();notify((error as Error).message)}}
 return <div className="panel drive-integration-panel"><div><h2>Integração com Google Drive</h2><p>As fotos dos produtos são armazenadas no Google Drive. Se a autorização expirar, você pode reconectar por aqui sem cadastrar as imagens novamente.</p><span className={`badge ${connected===true?'success':connected===false?'warning':'info'}`}>{checking?'Verificando conexão...':connected===true?'Conectado e autorizado':connected===false?'Desconectado ou precisa de nova autorização':'Aguardando verificação'}</span></div><div className="drive-integration-actions"><button className="secondary" onClick={()=>void refresh()} disabled={checking}><RefreshCw size={15}/> Verificar</button><button className="primary" onClick={()=>void connect()}><RefreshCw size={15}/>{connected===true?'Reconectar Google Drive':'Conectar Google Drive'}</button></div></div>
}
function Empty({text}:{text:string}){return <div className="empty"><span>🍫</span><p>{text}</p></div>}
function OrderTable({orders,onChange,onPay,onEdit,onCancel,onDetails}:{orders:Order[];onChange:(o:Order,p:Partial<Order>)=>void;onPay:(o:Order)=>void;onEdit:(o:Order)=>void;onCancel:(o:Order)=>void;onDetails:(o:Order)=>void}){
 return <div className="table-wrap"><table><thead><tr><th>Pedido / Cliente</th><th>Data</th><th>Vendedor</th><th>Total</th><th>Pagamento</th><th>Entrega</th><th>Ações</th></tr></thead><tbody>{orders.map(o=><tr key={o.id} className={o.isCanceled?'order-canceled':''}><td><b>{o.customer||'Cliente não informado'}</b><small>#{o.id.slice(0,7)} · {o.items.length} item(ns)</small></td><td>{new Date(o.createdAt).toLocaleDateString('pt-BR')}</td><td>{o.seller}<small>{o.updatedByName?`Última alteração: ${o.updatedByName}`:'Cadastro original'}</small></td><td><b>{money(o.total)}</b><small>Recebido: {money(sumOrderPayments(o))}</small></td><td>{o.isCanceled?<span className="badge danger">Estornada</span>:<span className={`badge ${getOrderPaymentStatus(o)==='Pago'?'success':'warning'}`}>{getOrderPaymentStatus(o)}</span>}</td><td><span className={`badge ${o.deliveryStatus==='Entregue'?'success':'info'}`}>{o.deliveryStatus}</span></td><td><div className="actions"><button title="Ver detalhes" className="icon-btn" onClick={()=>onDetails(o)}><Eye size={16}/></button>{!o.isCanceled&&<><button title="Editar venda" className="icon-btn" onClick={()=>onEdit(o)}><Pencil size={16}/></button>{getOrderPaymentStatus(o)!=='Pago'&&<button title="Registrar pagamento" className="secondary small" onClick={()=>onPay(o)}>Receber</button>}{o.deliveryStatus==='Reservado'&&<button title="Marcar como entregue" className="icon-btn" onClick={()=>onChange(o,{deliveryStatus:'Entregue'})}><Package size={16}/></button>}<button title="Estornar venda" className="icon-btn danger-action" onClick={()=>onCancel(o)}><Undo2 size={16}/></button></>}</div></td></tr>)}</tbody></table>{!orders.length&&<Empty text="Nenhum pedido encontrado."/>}</div>
}
function OrderEditForm({order,products,onClose,onSave}:{order:Order;products:Product[];onClose:()=>void;onSave:(p:Pick<Order,'customer'|'phone'|'items'|'discount'|'notes'|'pickupDate'>)=>void}){
 const [customer,setCustomer]=useState(order.customer||''),[phone,setPhone]=useState(order.phone||''),[notes,setNotes]=useState(order.notes||''),[pickupDate,setPickupDate]=useState(order.pickupDate||''),[discount,setDiscount]=useState(Number(order.discount)||0),[items,setItems]=useState<OrderItem[]>(order.items.map(i=>({...i})))
 const subtotal=items.reduce((s,i)=>s+i.quantity*i.unitPrice,0),total=Math.max(0,subtotal-Math.min(subtotal,Math.max(0,discount)))
 function updateItem(id:string,patch:Partial<OrderItem>){setItems(old=>old.map(i=>i.productId===id?{...i,...patch}:i))}
 return <Modal title="Editar venda" onClose={onClose} wide><div className="form-grid"><label className="span-2">Cliente<input value={customer} onChange={e=>setCustomer(e.target.value)}/></label><label className="span-2">Telefone<input value={phone} onChange={e=>setPhone(e.target.value)}/></label><label className="span-2">Observações<input value={notes} onChange={e=>setNotes(e.target.value)}/></label><label>Retirada prevista<input type="date" value={pickupDate} onChange={e=>setPickupDate(e.target.value)}/></label><label>Desconto (R$)<CurrencyInput value={discount} onChange={setDiscount}/></label></div><h3>Produtos da venda</h3><div className="order-edit-items">{items.map(item=><div className="order-edit-item" key={item.productId}><div><b>{item.name}</b><small>{money(item.unitPrice)} cada · estoque atual: {products.find(p=>p.id===item.productId)?.stock??'produto indisponível'}</small></div><label>Qtd.<input type="number" min="0" step="1" value={item.quantity} onChange={e=>updateItem(item.productId,{quantity:Math.max(0,Math.floor(Number(e.target.value)||0))})}/></label><strong>{money(item.quantity*item.unitPrice)}</strong></div>)}</div><p className="muted">Quantidade zero remove o produto da venda. Para adicionar outro produto, use o botão abaixo.</p><select className="order-add-product" defaultValue="" onChange={e=>{const p=products.find(x=>x.id===e.target.value);if(p){const found=items.find(i=>i.productId===p.id);setItems(found?items.map(i=>i.productId===p.id?{...i,quantity:i.quantity+1}:i):[...items,{productId:p.id,name:p.name,barcode:p.barcode,quantity:1,unitPrice:p.price}])}e.currentTarget.value=''}}><option value="" disabled>Adicionar produto...</option>{products.filter(p=>p.stock>0).map(p=><option key={p.id} value={p.id}>{p.name} — {money(p.price)} ({p.stock} disponíveis)</option>)}</select><div className="order-total"><span>Subtotal</span><strong>{money(subtotal)}</strong></div><div className="order-total"><span>Desconto</span><strong>− {money(Math.min(subtotal,discount))}</strong></div><div className="order-total"><span>Total atualizado</span><strong>{money(total)}</strong></div><div className="modal-actions"><button className="secondary" onClick={onClose}>Cancelar</button><button className="primary" disabled={!items.some(i=>i.quantity>0)} onClick={()=>onSave({customer,phone,notes,pickupDate,discount,items:items.filter(i=>i.quantity>0)})}>Salvar alterações</button></div></Modal>
}
function OrderDetails({order,onClose}:{order:Order;onClose:()=>void}){return <Modal title="Detalhes do pedido" onClose={onClose} wide><div className="order-detail-grid"><div><small>Cliente</small><b>{order.customer||'Não informado'}</b></div><div><small>Vendedor</small><b>{order.seller}</b></div><div><small>Data</small><b>{new Date(order.createdAt).toLocaleString('pt-BR')}</b></div><div><small>Telefone</small><b>{order.phone||'—'}</b></div></div><h3>Itens</h3>{order.items.map((i,n)=><div className="order-edit-item" key={`${i.productId}-${n}`}><span>{i.name} × {i.quantity}</span><strong>{money(i.quantity*i.unitPrice)}</strong></div>)}<div className="order-total"><span>Subtotal</span><strong>{money(order.subtotal??order.items.reduce((s,i)=>s+i.quantity*i.unitPrice,0))}</strong></div><div className="order-total"><span>Desconto</span><strong>− {money(order.discount||0)}</strong></div><div className="order-total"><span>Total</span><strong>{money(order.total)}</strong></div><h3>Pagamentos</h3>{(order.payments||[]).length?(order.payments||[]).map(p=><div className="order-edit-item" key={p.id}><span>{p.method} · {p.user} · {new Date(p.date).toLocaleString('pt-BR')}{p.cashTendered!==undefined&&p.cashTendered>p.amount&&<small>Recebido em dinheiro: {money(p.cashTendered)} · Troco: {money(p.changeAmount||0)}{p.changeAmount?` devolvido em ${p.changeMethod||'Dinheiro'}`:''}</small>}</span><strong>{money(p.amount)}</strong></div>):<p className="muted">Nenhum pagamento registrado.</p>}{order.isCanceled&&<div className="notice"><div><b>Venda estornada</b><p>{order.cancelReason} · {order.canceledByName} · {order.canceledAt?new Date(order.canceledAt).toLocaleString('pt-BR'):''}</p></div></div>}</Modal>}
function CancelOrderDialog({order,onClose,onConfirm}:{order:Order;onClose:()=>void;onConfirm:(reason:string)=>void}){const [reason,setReason]=useState('');return <Modal title="Confirmar estorno da venda" onClose={onClose}><div className="notice"><div><b>Atenção: esta operação não pode ser desfeita automaticamente.</b><p>Os {order.items.reduce((s,i)=>s+i.quantity,0)} itens serão devolvidos ao estoque. Os pagamentos existentes serão preservados para conferência financeira.</p></div></div><label className="confirm-reason">Motivo do estorno<textarea value={reason} onChange={e=>setReason(e.target.value)} placeholder="Informe o motivo..."/></label><div className="modal-actions"><button className="secondary" onClick={onClose}>Voltar</button><button className="primary" disabled={!reason.trim()} onClick={()=>onConfirm(reason)}>Confirmar estorno</button></div></Modal>}

function PaymentForm({order,onClose,onSave}:{order:Order;onClose:()=>void;onSave:(o:Order,payments:{amount:number;method:PaymentRecord['method']}[],changeInfo?:{cashTendered:number;changeAmount:number;changeMethod:'Dinheiro'|'Pix'})=>void}){
 const remaining=Math.max(0,order.total-sumOrderPayments(order))
 const [split,setSplit]=useState(false)
 const [amount1,setAmount1]=useState(remaining)
 const [method1,setMethod1]=useState<PaymentRecord['method']>('Pix')
 const [method2,setMethod2]=useState<PaymentRecord['method']>('Dinheiro')
 const [amount2,setAmount2]=useState(0)
 const [cashTendered,setCashTendered]=useState(0)
 const [changeMethod,setChangeMethod]=useState<'Dinheiro'|'Pix'>('Dinheiro')
 const cashAmount=(method1==='Dinheiro'?amount1:0)+(split&&method2==='Dinheiro'?amount2:0)
 const totalEntered=amount1+(split?amount2:0)
 const changeAmount=Math.max(0,cashTendered-cashAmount)
 const valid=amount1>0&&(!split||amount2>0)&&totalEntered<=remaining+0.001&&
   (cashAmount===0||(cashTendered>=cashAmount-0.001))&&
   (cashTendered===0||cashAmount>0)
 const submit=()=>{
   const payments=[{amount:amount1,method:method1},...(split?[{amount:amount2,method:method2}]:[])]
   onSave(order,payments,cashTendered>0?{cashTendered,changeAmount,changeMethod}:undefined)
 }
 return <Modal title={`Registrar pagamento · ${order.customer||'Cliente'}`} onClose={onClose}>
  <div className="payment-summary">
   <div><span>Total do pedido</span><b>{money(order.total)}</b></div>
   <div><span>Já recebido</span><b>{money(sumOrderPayments(order))}</b></div>
   <div className="payment-balance"><span>Saldo pendente</span><strong>{money(remaining)}</strong></div>
  </div>
  {(order.payments||[]).length>0&&<div className="payment-history"><b>Recebimentos anteriores</b>{(order.payments||[]).map(p=><div key={p.id}><span>{p.method} · {p.user}<small>{new Date(p.date).toLocaleString('pt-BR')}</small></span><strong>{money(p.amount)}</strong></div>)}</div>}
  <div className="form-grid">
   <label className="span-2">Primeira forma<select value={method1} onChange={e=>setMethod1(e.target.value as PaymentRecord['method'])}><option>Pix</option><option>Dinheiro</option><option>Cartão de crédito</option><option>Cartão de débito</option><option>Transferência</option><option>Outro</option></select></label>
   <label className="span-2">Valor nesta forma<CurrencyInput value={amount1} max={remaining} onChange={v=>{setAmount1(v);if(split)setAmount2(Math.max(0,remaining-v))}}/></label>
   <label className="span-2" style={{display:'flex',alignItems:'center',gap:10}}><input type="checkbox" checked={split} onChange={e=>{setSplit(e.target.checked);setAmount2(e.target.checked?Math.max(0,remaining-amount1):0)}}/> Dividir em duas formas de pagamento</label>
   {split&&<><label className="span-2">Segunda forma<select value={method2} onChange={e=>setMethod2(e.target.value as PaymentRecord['method'])}><option>Pix</option><option>Dinheiro</option><option>Cartão de crédito</option><option>Cartão de débito</option><option>Transferência</option><option>Outro</option></select></label><label className="span-2">Valor na segunda forma<CurrencyInput value={amount2} max={remaining} onChange={setAmount2}/></label></>}
   {cashAmount>0&&<><label className="span-2">Valor recebido em dinheiro<CurrencyInput value={cashTendered} onChange={setCashTendered}/></label><div className="span-2 payment-balance"><span>Troco</span><strong>{money(changeAmount)}</strong></div>{changeAmount>0&&<label className="span-2">Devolver troco em<select value={changeMethod} onChange={e=>setChangeMethod(e.target.value as 'Dinheiro'|'Pix')}><option value="Dinheiro">Dinheiro</option><option value="Pix">PIX</option></select></label>}</>}
  </div>
  <div className="modal-actions"><button className="secondary" onClick={onClose}>Cancelar</button><button className="primary" disabled={!valid} onClick={submit}>Confirmar recebimento</button></div>
 </Modal>
}
function PurchaseForm({products,onClose,onSave,onCreateProduct,onScanBarcode,scannedBarcode}:{products:Product[];onClose:()=>void;onSave:(p:{date:string;supplier:string;invoice:string;notes:string;items:{productId:string;quantity:number;unitCost:number;salePrice:number}[]})=>void;onCreateProduct:(p:{name:string;category:string;brand:string;barcode:string;price:number;unitCost:number;cacauShowCode?:string})=>Promise<Product>;onScanBarcode:()=>void;scannedBarcode:string}){
 const [date,setDate]=useState(new Date().toLocaleDateString('en-CA'))
 const [supplier,setSupplier]=useState(''),[invoice,setInvoice]=useState(''),[notes,setNotes]=useState('')
 const [productId,setProductId]=useState(''),[quantity,setQuantity]=useState(1),[unitCost,setUnitCost]=useState(0),[salePrice,setSalePrice]=useState(0)
 const [items,setItems]=useState<{productId:string;quantity:number;unitCost:number;salePrice:number}[]>([])
 const [editingIndex,setEditingIndex]=useState<number|null>(null)
 const [showNewProduct,setShowNewProduct]=useState(false)
 const [newName,setNewName]=useState(''),[newCategory,setNewCategory]=useState('Bombons'),[newBrand,setNewBrand]=useState(''),[newBarcode,setNewBarcode]=useState(''),[newPrice,setNewPrice]=useState(0)
 const [creating,setCreating]=useState(false)
 const [duplicateNotice,setDuplicateNotice]=useState('')
 const [showCacauImport,setShowCacauImport]=useState(false)
 useEffect(()=>{if(scannedBarcode)setNewBarcode(scannedBarcode)},[scannedBarcode])
 const selected=products.find(p=>p.id===productId)
 const total=items.reduce((sum,item)=>sum+item.quantity*item.unitCost,0)
 function add(){
   if(!selected||!Number.isInteger(quantity)||quantity<1)return
   const duplicateIndex=items.findIndex((item,index)=>item.productId===productId&&index!==editingIndex)
   if(duplicateIndex>=0){setDuplicateNotice(`${selected.name} já foi adicionado a esta compra. Edite a linha existente.`);return}
   setItems(old=>editingIndex===null?[...old,{productId,quantity,unitCost,salePrice}]:old.map((item,index)=>index===editingIndex?{productId,quantity,unitCost,salePrice}:item))
   setEditingIndex(null);setProductId('');setQuantity(1);setUnitCost(0)
 }
 function editItem(index:number){const item=items[index];setEditingIndex(index);setProductId(item.productId);setQuantity(item.quantity);setUnitCost(item.unitCost);setSalePrice(item.salePrice??0);setShowNewProduct(false)}
 function removeItem(index:number){setItems(old=>old.filter((_,i)=>i!==index));if(editingIndex===index){setEditingIndex(null);setProductId('');setQuantity(1);setUnitCost(0);setSalePrice(0)}else if(editingIndex!==null&&editingIndex>index)setEditingIndex(editingIndex-1)}
 async function createAndAdd(){if(!newName.trim()){return}if(!Number.isInteger(quantity)||quantity<1)return;setCreating(true);try{const product=await onCreateProduct({name:newName,category:newCategory,brand:newBrand,barcode:newBarcode,price:newPrice,unitCost});setItems(old=>[...old,{productId:product.id,quantity,unitCost,salePrice:newPrice}]);setProductId(product.id);setNewName('');setNewBrand('');setNewBarcode('');setNewPrice(0);setShowNewProduct(false);setQuantity(1)}catch(error){window.alert(error instanceof Error?error.message:'Não foi possível cadastrar o produto.')}finally{setCreating(false)}}
 return <><Modal title="Registrar compra de produtos" onClose={onClose} wide><div className="form-grid"><label>Data da compra<input type="date" value={date} onChange={e=>setDate(e.target.value)} required/></label><label>Fornecedor (opcional)<input value={supplier} onChange={e=>setSupplier(e.target.value)} placeholder="Nome do fornecedor"/></label><label>Número da nota (opcional)<input value={invoice} onChange={e=>setInvoice(e.target.value)} placeholder="NF / referência"/></label><label className="span-2">Observações<input value={notes} onChange={e=>setNotes(e.target.value)} placeholder="Frete, condições ou detalhes da compra"/></label></div>
 <div className="purchase-new-product-toggle"><button type="button" className="secondary" onClick={()=>setShowCacauImport(true)}><FileText size={16}/> Importar compra pelo Extrato Cacau Show</button></div>
 <div className="purchase-add-row"><label>Produto<select value={productId} onChange={e=>{setProductId(e.target.value);const p=products.find(x=>x.id===e.target.value);setUnitCost(Number(p?.cost)||0);setSalePrice(Number(p?.price)||0)}}><option value="">Selecione um produto</option>{products.map(p=><option key={p.id} value={p.id}>{p.name} · estoque {p.stock}</option>)}</select></label><label>Quantidade<input type="number" min="1" step="1" value={quantity} onChange={e=>setQuantity(Math.max(1,Math.floor(Number(e.target.value)||1)))}/></label><label>Custo unitário<CurrencyInput value={unitCost} onChange={setUnitCost}/></label><label>Preço de venda<CurrencyInput value={salePrice} onChange={setSalePrice}/></label><button type="button" className="secondary" onClick={add} disabled={!selected}>{editingIndex===null?<><Plus size={16}/> Adicionar</>:<><Pencil size={16}/> Salvar edição</>}</button>{editingIndex!==null&&<button type="button" className="text-btn" onClick={()=>{setEditingIndex(null);setProductId('');setQuantity(1);setUnitCost(0);setSalePrice(0)}}>Cancelar edição</button>}</div>
 <div className="purchase-new-product-toggle"><button type="button" className="text-btn" onClick={()=>setShowNewProduct(v=>!v)}><Plus size={15}/>{showNewProduct?'Fechar cadastro':'Produto ainda não cadastrado? Cadastrar agora'}</button></div>
 {showNewProduct&&<div className="purchase-new-product"><div className="purchase-new-product-heading"><b>Novo produto</b><small>Será criado sem estoque. A quantidade só entra quando a compra for confirmada.</small></div><div className="form-grid"><label className="span-2">Nome do produto<input value={newName} onChange={e=>setNewName(e.target.value)} placeholder="Nome do chocolate ou produto"/></label><label>Categoria<input value={newCategory} onChange={e=>setNewCategory(e.target.value)}/></label><label>Marca<input value={newBrand} onChange={e=>setNewBrand(e.target.value)} placeholder="Marca (opcional)"/></label><div className="barcode-field purchase-new-barcode-field"><label>Código de barras (opcional)<input value={newBarcode} onChange={e=>setNewBarcode(e.target.value)} placeholder="EAN / GTIN"/></label><button type="button" className="secondary" onClick={onScanBarcode} title="Ler código com a câmera"><ScanBarcode size={17}/> Câmera</button></div><label>Preço de venda<CurrencyInput value={newPrice} onChange={setNewPrice}/></label><label>Custo unitário da compra<CurrencyInput value={unitCost} onChange={setUnitCost}/></label></div><div className="purchase-new-product-actions"><button type="button" className="secondary" onClick={()=>setShowNewProduct(false)}>Cancelar</button><button type="button" className="primary" disabled={!newName.trim()||creating} onClick={()=>void createAndAdd()}>{creating?'Cadastrando...':'Cadastrar e adicionar à compra'}</button></div></div>}
 <div className="table-wrap purchase-items-table"><table><thead><tr><th>Produto</th><th>Quantidade</th><th>Custo unitário</th><th>Preço de venda</th><th>Total</th><th></th></tr></thead><tbody>{items.map((item,index)=>{const p=products.find(x=>x.id===item.productId);return <tr key={`${item.productId}-${index}`}><td><b>{p?.name||'Produto'}</b></td><td>{item.quantity}</td><td>{money(item.unitCost)}</td><td>{money(item.salePrice)}</td><td>{money(item.quantity*item.unitCost)}</td><td><div className="actions"><button type="button" className="icon-btn" title="Editar item" onClick={()=>editItem(index)}><Pencil size={15}/></button><button type="button" className="icon-btn danger-action" title="Remover item" onClick={()=>removeItem(index)}><Trash2 size={15}/></button></div></td></tr>})}</tbody></table>{!items.length&&<Empty text="Adicione os produtos que chegaram nesta compra."/>}</div><div className="purchase-total"><span>Valor total da compra</span><strong>{money(total)}</strong></div><div className="modal-actions"><button className="secondary" onClick={onClose}>Cancelar</button><button className="primary" disabled={!items.length||!date} onClick={()=>onSave({date,supplier,invoice,notes,items})}>Registrar compra e atualizar estoque</button></div></Modal>{showCacauImport&&<CacauShowImport products={products} onCreateProduct={onCreateProduct} onClose={()=>setShowCacauImport(false)} onApply={async(imported,mappings)=>{const repeated=imported.find(item=>items.some(existing=>existing.productId===item.productId));if(repeated){setDuplicateNotice("Este produto já está na compra manual. Remova a linha existente antes de importar para evitar duplicidade.");return}try{for(const mapping of mappings){const product=products.find(p=>p.id===mapping.productId);if(!product)continue;const codes=[...new Set([...(Array.isArray((product as any).cacauShowCodes)?(product as any).cacauShowCodes:[]),...(product.cacauShowCode?[product.cacauShowCode]:[]),...mapping.codes])];if(db&&auth?.currentUser){await setDoc(doc(db,'stores','doce-cacau','products',product.id),{cacauShowCodes:codes,updatedAt:serverTimestamp(),updatedBy:auth.currentUser.uid,updatedByName:auth.currentUser.displayName||auth.currentUser.email||'Usuário'},{merge:true})}}setItems(old=>[...old,...imported]);setSupplier("Cacau Show");setInvoice("Pedido Cacau Show");setNotes("Importado do Extrato do Pedido Cacau Show.");setShowCacauImport(false)}catch(error){setDuplicateNotice('Não foi possível salvar os códigos Cacau Show: '+(error as Error).message)}}}/>
}{duplicateNotice&&<Modal title="Produto já adicionado" onClose={()=>setDuplicateNotice('')}><div className="notice"><div><b>Atenção</b><p>{duplicateNotice}</p></div></div><div className="modal-actions"><button type="button" className="primary" onClick={()=>setDuplicateNotice('')}>Entendi</button></div></Modal>}</>
}

function PurchaseDetails({purchase,batches,onClose,onDeleteTest}:{purchase:StockPurchase;batches:StockBatch[];onClose:()=>void;onDeleteTest:()=>void}){
 const quantity=purchase.items.reduce((sum,item)=>sum+item.quantity,0)
 return <Modal title="Detalhes da compra" onClose={onClose} wide><div className="purchase-detail-summary"><div><small>Data da compra</small><b>{new Date(`${purchase.date}T12:00:00`).toLocaleDateString('pt-BR')}</b></div><div><small>Fornecedor</small><b>{purchase.supplier||'Não informado'}</b></div><div><small>Nota / referência</small><b>{purchase.invoice||'—'}</b></div><div><small>Quantidade de itens</small><b>{quantity}</b></div></div>{purchase.notes&&<div className="notice purchase-detail-notes"><div><b>Observações</b><p>{purchase.notes}</p></div></div>}<div className="table-wrap purchase-detail-table"><table><thead><tr><th>Produto</th><th>Quantidade</th><th>Custo unitário</th><th>Saldo do lote</th><th>Subtotal</th></tr></thead><tbody>{purchase.items.map((item,index)=><tr key={`${item.batchId}-${index}`}><td><b>{item.productName}</b></td><td>{item.quantity}</td><td>{money(item.unitCost)}</td><td>{(()=>{const batch=batches.find(entry=>entry.id===item.batchId);return batch?`${batch.remainingQuantity} de ${batch.initialQuantity} un.`:'Lote não localizado'})()}</td><td>{money(item.totalCost)}</td></tr>)}</tbody></table></div><div className="purchase-total"><span>Valor total da compra</span><strong>{money(purchase.total)}</strong></div><div className="modal-actions">{/^teste\b/i.test(String(purchase.supplier||'').trim())&&<button type="button" className="secondary danger-action" onClick={onDeleteTest}><Trash2 size={16}/> Excluir compra de teste</button>}<button className="primary" onClick={onClose}>Fechar</button></div></Modal>
}

function ProductForm({product,onClose,onSave,onDelete,onScan,scannedBarcode,onLookup,notify}:{product:Product|null;onClose:()=>void;onSave:(p:Product)=>void;onDelete:(p:Product)=>void;onScan:()=>void;scannedBarcode:string;onLookup:(c:string)=>Promise<{name:string;brand:string;image:string}|null>;notify:(s:string)=>void}){
 const [p,setP]=useState<Product>(product||{id:uid(),name:'',barcode:'',category:'Bombons',brand:'Cacau Show',cost:0,price:0,stock:0,minStock:2,expiry:'',image:''})
 const [loading,setLoading]=useState(false)
 const [uploadingImage,setUploadingImage]=useState(false)
 const [driveConnected,setDriveConnected]=useState<boolean|null>(null)
 const [drivePreview,setDrivePreview]=useState('')
 const [drivePreview2,setDrivePreview2]=useState('')
 const [confirmDelete,setConfirmDelete]=useState(false)
 useEffect(()=>{
   let active=true;const objectUrls:string[]=[]
   const loadPreview=async(fileId:string|undefined,setPreview:(value:string)=>void)=>{
     if(!fileId){setPreview('');return}
     try{
       const token=await auth.currentUser?.getIdToken()
       if(!token)throw new Error('Sessão não encontrada.')
       const response=await fetch(`/api/drive/image/${encodeURIComponent(fileId)}`,{headers:{Authorization:`Bearer ${token}`}})
       if(!response.ok)throw new Error('Não foi possível carregar a foto.')
       const blob=await response.blob()
       if(!active)return
       const url=URL.createObjectURL(blob);objectUrls.push(url);setPreview(url)
     }catch{if(active)setPreview('')}
   }
   void loadPreview(p.driveFileId,setDrivePreview)
   void loadPreview(p.driveFileId2,setDrivePreview2)
   return ()=>{active=false;objectUrls.forEach(url=>URL.revokeObjectURL(url))}
 },[p.driveFileId,p.driveFileId2,driveConnected])
 useEffect(()=>{if(scannedBarcode)setP(x=>({...x,barcode:scannedBarcode}))},[scannedBarcode])
 async function refreshDriveStatus(){try{const token=await auth.currentUser?.getIdToken();if(!token){setDriveConnected(false);return}const r=await fetch('/api/drive/status',{headers:{Authorization:`Bearer ${token}`},cache:'no-store'});const v=await r.json().catch(()=>null);setDriveConnected(Boolean(r.ok&&v?.connected))}catch{setDriveConnected(false)}}
 useEffect(()=>{void refreshDriveStatus();const onFocus=()=>void refreshDriveStatus();const onMessage=(event:MessageEvent)=>{if(event.origin===window.location.origin&&event.data?.type==='DOCE_CACAU_DRIVE_CONNECTED')void refreshDriveStatus()};window.addEventListener('focus',onFocus);window.addEventListener('message',onMessage);return()=>{window.removeEventListener('focus',onFocus);window.removeEventListener('message',onMessage)}},[])
 async function connectDrive(){const popup=window.open('about:blank','_blank');try{if(!popup)throw new Error('Permita janelas pop-up para conectar o Google Drive.');popup.document.title='Conectando Google Drive...';popup.document.body.innerHTML='<p style="font-family:Arial;padding:24px">Preparando conexão segura com o Google Drive...</p>';const token=await auth.currentUser?.getIdToken();if(!token)throw new Error('Entre novamente no sistema.');const r=await fetch('/api/drive/connect',{headers:{Authorization:`Bearer ${token}`},cache:'no-store'});const v=await r.json();if(!r.ok)throw new Error(v.error||'Falha ao iniciar conexão.');popup.location.href=v.url}catch(e){popup?.close();notify((e as Error).message)}}
 async function uploadProductImage(file?:File,slot:'principal'|'adicional'='principal'){if(!file)return;try{setUploadingImage(true);const token=await auth.currentUser?.getIdToken();if(!token)throw new Error('Entre novamente no sistema.');const body=new FormData();body.append('image',file);body.append('productId',p.id);body.append('slot',slot);const r=await fetch('/api/drive/upload',{method:'POST',headers:{Authorization:`Bearer ${token}`},body});const v=await r.json();if(!r.ok)throw new Error(v.error||'Falha ao enviar foto.');setP(x=>slot==='principal'?({...x,image:'',driveFileId:v.fileId}):({...x,driveFileId2:v.fileId}));setDriveConnected(true);notify(slot==='principal'?'Foto principal enviada ao Google Drive.':'Foto adicional enviada ao Google Drive.')}catch(e){notify((e as Error).message)}finally{setUploadingImage(false)}}
 async function lookup(){if(!p.barcode){notify('Informe ou leia o código primeiro.');return}setLoading(true);const found=await onLookup(p.barcode);if(found){setP(x=>({...x,name:x.name||found.name,brand:x.brand||found.brand,image:x.image||found.image}));notify('Dados encontrados. Confira antes de salvar.')}else notify('Não encontramos esse código. Preencha manualmente.');setLoading(false)}
 function field(k:keyof Product,label:string,type='text'){return <label>{label}{(k==='cost'||k==='price')?<CurrencyInput value={Number(p[k])||0} onChange={v=>setP(x=>({...x,[k]:v}))}/>:<input type={type} value={String(p[k]??'')} onChange={e=>setP(x=>({...x,[k]:type==='number'?Number(e.target.value):e.target.value}))}/>}</label>}
 return <><Modal title={product?'Editar produto':'Cadastrar produto'} onClose={onClose} wide><div className="product-image-gallery-form"><div className="product-image-upload"><div className="product-image-preview">{(drivePreview||p.image)?<img src={drivePreview||p.image} alt={p.name||'Foto principal do produto'}/>:<Package size={28}/>}</div><div className="product-image-actions"><b>Foto 1 — Produto fechado</b><small>{driveConnected===false?'Conecte o Google Drive para compartilhar as fotos entre os administradores.':'Imagem principal exibida no catálogo.'}</small><label className="secondary upload-image-button">{uploadingImage?'Enviando foto...':'Escolher foto principal'}<input type="file" accept="image/*" disabled={uploadingImage} onChange={e=>uploadProductImage(e.target.files?.[0],'principal')}/></label></div></div><div className="product-image-upload"><div className="product-image-preview">{drivePreview2?<img src={drivePreview2} alt={p.name||'Foto adicional do produto'}/>:<Package size={28}/>}</div><div className="product-image-actions"><b>Foto 2 — Produto aberto</b><small>Imagem adicional para mostrar o interior ou detalhes do produto.</small><label className="secondary upload-image-button">{uploadingImage?'Enviando foto...':p.driveFileId2?'Substituir foto adicional':'Adicionar segunda foto'}<input type="file" accept="image/*" disabled={uploadingImage} onChange={e=>uploadProductImage(e.target.files?.[0],'adicional')}/></label></div></div><div className="drive-reconnect-row"><span className={`badge ${driveConnected===true?'success':driveConnected===false?'warning':'info'}`}>{driveConnected===true?'Google Drive conectado':driveConnected===false?'Google Drive desconectado ou autorização expirada':'Verificando Google Drive...'}</span><button type="button" className="secondary" onClick={connectDrive}><RefreshCw size={15}/>{driveConnected===true?'Reconectar Google Drive':'Conectar Google Drive'}</button></div></div><div className="form-grid">{field('name','Nome do produto')}{field('category','Categoria')}{field('brand','Marca') }<div className="barcode-field"><label>Código de barras<input value={p.barcode} onChange={e=>setP(x=>({...x,barcode:e.target.value}))} placeholder="EAN / GTIN"/></label><button className="secondary" onClick={onScan}><ScanBarcode size={17}/></button><button className="secondary" onClick={lookup} disabled={loading}><Search size={17}/>{loading?'Buscando':'Buscar'}</button></div>{field('cost','Preço de custo','number')}{field('price','Preço de venda','number')}{field('stock','Estoque inicial','number')}{field('minStock','Estoque mínimo','number')}{field('expiry','Validade','date')}</div><div className="modal-actions">{product&&<button type="button" className="secondary danger-action" onClick={()=>setConfirmDelete(true)}><Trash2 size={16}/> Excluir produto</button>}<button className="secondary" onClick={onClose}>Cancelar</button><button className="primary" onClick={()=>{if(!p.name.trim()){notify('Informe o nome do produto.');return}onSave(p)}}>Salvar produto</button></div></Modal>{confirmDelete&&<Modal title="Confirmar exclusão" onClose={()=>setConfirmDelete(false)}>
   <div style={{padding:'4px 2px'}}>
    <div style={{width:48,height:48,borderRadius:15,display:'grid',placeItems:'center',background:'rgba(220,38,38,.10)',color:'#dc2626',marginBottom:16}}><AlertTriangle size={25}/></div>
    <h3 style={{fontSize:20,fontWeight:800,margin:'0 0 10px'}}>Excluir produto?</h3>
    <p style={{fontSize:14,lineHeight:1.55,margin:'0 0 8px',color:'var(--muted, #716779)'}}>Você está prestes a excluir definitivamente:</p>
    <div style={{fontWeight:800,fontSize:16,padding:'12px 14px',borderRadius:12,background:'rgba(126,58,150,.08)',marginBottom:14}}>{p.name}</div>
    <p style={{fontSize:13,lineHeight:1.55,margin:'0 0 22px',color:'var(--muted, #716779)'}}>A exclusão só será permitida se o produto não tiver estoque, compras, vendas, lotes ou movimentações vinculadas. Esta ação não poderá ser desfeita.</p>
    <div style={{display:'flex',justifyContent:'flex-end',gap:10,flexWrap:'wrap'}}>
     <button type="button" className="secondary" onClick={()=>setConfirmDelete(false)}>Cancelar</button>
     <button type="button" className="danger-action" style={{background:'#dc2626',color:'#fff',border:'1px solid #dc2626',borderRadius:10,padding:'10px 16px',fontWeight:700,display:'inline-flex',alignItems:'center',gap:8}} onClick={()=>{setConfirmDelete(false);onDelete(product!)}}><Trash2 size={16}/> Excluir produto</button>
    </div>
   </div>
  </Modal>}</>
}
function StockForm({product,onClose,onSave}:{product:Product;onClose:()=>void;onSave:(p:Product,q:number,d:string)=>void}){
 const [qty,setQty]=useState(1);const [detail,setDetail]=useState('Reposição de mercadoria')
 return <Modal title={`Movimentar estoque · ${product.name}`} onClose={onClose}><div className="form-grid"><label>Tipo<select id="stock-type"><option value="in">Entrada</option><option value="out">Saída / perda</option></select></label><label>Quantidade<input type="number" min="1" value={qty} onChange={e=>setQty(Math.max(1,Number(e.target.value)))}/></label><label className="span-2">Observação<input value={detail} onChange={e=>setDetail(e.target.value)}/></label></div><div className="modal-actions"><button className="secondary" onClick={onClose}>Cancelar</button><button className="primary" onClick={()=>{const type=(document.getElementById('stock-type') as HTMLSelectElement).value;onSave(product,type==='in'?qty:-qty,detail)}}>Confirmar</button></div></Modal>
}
function pixCrc16(payload:string){let crc=0xffff;for(let i=0;i<payload.length;i++){crc^=payload.charCodeAt(i)<<8;for(let j=0;j<8;j++)crc=(crc&0x8000)?((crc<<1)^0x1021):(crc<<1);crc&=0xffff}return crc.toString(16).toUpperCase().padStart(4,'0')}
function pixTlv(id:string,value:string){return id+String(value.length).padStart(2,'0')+value}
function cleanPixText(value:string,max:number){return value.normalize('NFD').replace(/[\u0300-\u036f]/g,'').replace(/[^a-zA-Z0-9 .,-]/g,'').trim().slice(0,max)}
function buildPosPixPayload(key:string,holder:string,city:string,amount:number,txid:string){
 const merchant=pixTlv('00','br.gov.bcb.pix')+pixTlv('01',key.trim())
 const additional=pixTlv('05',txid.slice(0,25)||'***')
 const body=pixTlv('00','01')+pixTlv('01','12')+pixTlv('26',merchant)+pixTlv('52','0000')+pixTlv('53','986')+pixTlv('54',amount.toFixed(2))+pixTlv('58','BR')+pixTlv('59',cleanPixText(holder,25)||'DOCE CACAU')+pixTlv('60',cleanPixText(city,15)||'SAO LUIS')+pixTlv('62',additional)+'6304'
 return body+pixCrc16(body)
}
function OrderForm({total,pixSettings,onClose,onSave}:{total:number;pixSettings:LojaVirtualSettings;onClose:()=>void;onSave:(s:'Reservado'|'Entregue',p:'Pago'|'A pagar'|'Parcial',c:string,ph:string,payments:PaymentRecord[],pick:string,n:string,discount:number)=>void}){
 const [customer,setCustomer]=useState(''),[phone,setPhone]=useState(''),[status,setStatus]=useState<'Reservado'|'Entregue'>('Entregue'),[payment,setPayment]=useState<'Pago'|'A pagar'|'Parcial'>('Pago'),[discount,setDiscount]=useState(0)
 const finalTotal=Math.max(0,total-Math.min(total,Math.max(0,discount)))
 const [method,setMethod]=useState<PaymentRecord['method']>('Pix'),[amount1,setAmount1]=useState(total),[split,setSplit]=useState(false),[method2,setMethod2]=useState<PaymentRecord['method']>('Dinheiro'),[amount2,setAmount2]=useState(0)
 const [cashTendered,setCashTendered]=useState(0),[changeMethod,setChangeMethod]=useState<'Dinheiro'|'Pix'>('Dinheiro'),[pickup,setPickup]=useState(''),[notes,setNotes]=useState('')
 const [pixQr,setPixQr]=useState(''),[pixPayloadValue,setPixPayloadValue]=useState(''),[pixError,setPixError]=useState(''),[copied,setCopied]=useState(false)
 const effective2=payment==='A pagar'?0:split?Math.max(0,Math.min(finalTotal,amount2)):0
 const effective1=payment==='A pagar'?0:payment==='Pago'?Math.max(0,finalTotal-effective2):Math.max(0,Math.min(finalTotal-effective2,amount1))
 const paidTotal=effective1+effective2
 const cashApplied=(method==='Dinheiro'?effective1:0)+(split&&method2==='Dinheiro'?effective2:0)
 const changeAmount=Math.max(0,cashTendered-cashApplied)
 const pixAmount=(method==='Pix'?effective1:0)+(split&&method2==='Pix'?effective2:0)
 const pixEnabled=pixAmount>0
 useEffect(()=>{if(payment==='Pago'){setAmount1(finalTotal);setAmount2(0)}else if(payment==='A pagar'){setAmount1(0);setAmount2(0)}else{setAmount1(Math.min(amount1,finalTotal));setAmount2(0)}},[finalTotal,payment])
 useEffect(()=>{setCashTendered(cashApplied)},[cashApplied])
 useEffect(()=>{let active=true;setPixQr('');setPixPayloadValue('');setPixError('');setCopied(false);if(!pixEnabled)return
 if(!pixSettings.pixKey?.trim()||!pixSettings.pixHolder?.trim()||!pixSettings.pixCity?.trim()){setPixError('Configure a chave Pix, o titular e a cidade em Loja virtual > Dados para recebimento via Pix.');return}
 const payload=buildPosPixPayload(pixSettings.pixKey,pixSettings.pixHolder,pixSettings.pixCity,pixAmount,`DC${Date.now().toString(36).toUpperCase()}`);setPixPayloadValue(payload)
 QRCode.toDataURL(payload,{width:260,margin:2,errorCorrectionLevel:'M',color:{dark:'#43291f',light:'#FFFFFF'}}).then(url=>{if(active)setPixQr(url)}).catch(error=>{if(active)setPixError(error instanceof Error?error.message:'Não foi possível gerar o QR Code Pix.')});return()=>{active=false}},[pixEnabled,pixAmount,pixSettings.pixKey,pixSettings.pixHolder,pixSettings.pixCity])
 const payments:PaymentRecord[]=[]
 if(effective1>0)payments.push({id:'',amount:effective1,method,date:'',user:'',...(method==='Dinheiro'?{cashTendered,changeAmount,changeMethod}:{})})
 if(effective2>0)payments.push({id:'',amount:effective2,method:method2,date:'',user:'',...(method2==='Dinheiro'?{cashTendered,changeAmount,changeMethod}:{})})
 const valid=payment==='A pagar'||(paidTotal>0&&paidTotal<=finalTotal+0.001&&(payment!=='Pago'||paidTotal>=finalTotal-0.001))
 return <Modal title="Finalizar pedido" onClose={onClose}><div className="form-grid">
 <label className="span-2">Nome do cliente<input value={customer} onChange={e=>setCustomer(e.target.value)} placeholder="Opcional"/></label><label className="span-2">Telefone<input value={phone} onChange={e=>setPhone(e.target.value)} placeholder="(00) 00000-0000"/></label><label className="span-2">Desconto (R$)<CurrencyInput value={discount} max={total} onChange={setDiscount}/></label>
 <label>Status da entrega<select value={status} onChange={e=>setStatus(e.target.value as 'Reservado'|'Entregue')}><option>Entregue</option><option>Reservado</option></select></label><label>Pagamento<select value={payment} onChange={e=>setPayment(e.target.value as typeof payment)}><option>Pago</option><option>A pagar</option><option>Parcial</option></select></label>
 {payment!=='A pagar'&&<><label>Primeira forma<select value={method} onChange={e=>setMethod(e.target.value as PaymentRecord['method'])}><option>Pix</option><option>Dinheiro</option><option>Cartão de crédito</option><option>Cartão de débito</option><option>Transferência</option><option>Outro</option></select></label>{payment==='Parcial'&&<label>Valor na primeira forma<CurrencyInput value={amount1} max={finalTotal} onChange={setAmount1}/></label>}
 <label className="span-2"><span style={{display:'flex',alignItems:'center',gap:8}}><input type="checkbox" checked={split} onChange={e=>setSplit(e.target.checked)}/> Dividir em duas formas de pagamento</span></label>
 {split&&<><label>Segunda forma<select value={method2} onChange={e=>setMethod2(e.target.value as PaymentRecord['method'])}><option>Dinheiro</option><option>Pix</option><option>Cartão de crédito</option><option>Cartão de débito</option><option>Transferência</option><option>Outro</option></select></label><label>Valor na segunda forma<CurrencyInput value={amount2} max={finalTotal} onChange={setAmount2}/></label>{payment==='Pago'&&<small className="span-2">A primeira forma completa automaticamente o total.</small>}</>}
 {cashApplied>0&&<><label className="span-2">Valor recebido em dinheiro<CurrencyInput value={cashTendered} onChange={setCashTendered}/></label><div className="span-2 order-total"><span>Troco</span><strong>{money(changeAmount)}</strong></div>{changeAmount>0&&<label className="span-2">Devolver troco em<select value={changeMethod} onChange={e=>setChangeMethod(e.target.value as 'Dinheiro'|'Pix')}><option>Dinheiro</option><option>Pix</option></select></label>}</>}
 </>}
 <label>Retirada prevista<input type="date" value={pickup} onChange={e=>setPickup(e.target.value)}/></label><label className="span-2">Observações<input value={notes} onChange={e=>setNotes(e.target.value)}/></label></div>
 <div className="order-total"><span>Subtotal</span><strong>{money(total)}</strong></div>{discount>0&&<div className="order-total"><span>Desconto</span><strong>− {money(Math.min(total,discount))}</strong></div>}<div className="order-total"><span>Total com desconto</span><strong>{money(finalTotal)}</strong></div>{payment!=='A pagar'&&<><div className="order-total"><span>Total recebido</span><strong>{money(paidTotal)}</strong></div>{paidTotal<finalTotal-0.001&&<div className="order-total"><span>Saldo pendente</span><strong>{money(finalTotal-paidTotal)}</strong></div>}</>}
 {pixEnabled&&<section style={{marginTop:18,padding:16,border:'1px solid #e8d9cb',borderRadius:14,background:'#fffaf5',textAlign:'center'}}><h3 style={{margin:'0 0 6px',color:'#43291f'}}>Pagamento via Pix</h3><p style={{margin:'0 0 12px',fontSize:13,color:'#806f62'}}>QR Code para {money(pixAmount)}.</p>{pixQr?<img src={pixQr} alt="QR Code Pix da venda" style={{display:'block',width:220,height:220,objectFit:'contain',margin:'0 auto 10px',background:'#fff',padding:8,borderRadius:8}}/>:pixError?<p role="alert" style={{color:'#a33',fontSize:12}}>{pixError}</p>:<p style={{fontSize:12,color:'#806f62'}}>Gerando QR Code...</p>}<strong style={{display:'block',fontSize:22,color:'#43291f',marginBottom:10}}>{money(pixAmount)}</strong><button type="button" className="secondary" disabled={!pixPayloadValue} onClick={()=>{void navigator.clipboard.writeText(pixPayloadValue).then(()=>setCopied(true)).catch(()=>setPixError('Não foi possível copiar o Pix neste dispositivo.'))}}>{copied?'Pix Copia e Cola copiado':'Copiar Pix Copia e Cola'}</button><p style={{margin:'10px 0 0',fontSize:11,color:'#806f62'}}>Confira o recebimento no aplicativo do banco antes de confirmar.</p></section>}
 <div className="modal-actions"><button className="secondary" onClick={onClose}>Voltar</button><button className="primary" disabled={!valid||(cashApplied>0&&cashTendered<cashApplied-0.001)||(pixEnabled&&(!pixQr||!!pixError))} onClick={()=>onSave(status,payment,customer,phone,payments,pickup,notes,Math.min(total,Math.max(0,discount)))}>{pixEnabled?'Confirmar recebimento e venda':'Confirmar pedido'}</button></div></Modal>
}
