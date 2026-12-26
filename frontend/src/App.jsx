import { useCallback, useEffect, useRef, useState } from 'react'
import { AlertCircle, CheckCircle2, Sparkles } from 'lucide-react'
import { api } from './api'
import AuthView from './components/AuthView'
import Navbar from './components/Navbar'
import ChatPanel from './components/ChatPanel'
import CartPanel from './components/CartPanel'
import GroupOrderView from './components/GroupOrderView'
import { normalizeSpeechLanguage, scriptLanguage } from './speech'
import './App.css'

const ORDER_LANG_CONTEXT_KEY = 'twiggy_order_lang_context'
const LATEST_VOICE_LANGUAGE_KEY = 'twiggy_latest_voice_language'

// Restore persisted language context for order status speech
function readOrderLangContext() {
  if (typeof window === 'undefined') return {}
  try {
    const stored = window.localStorage.getItem(ORDER_LANG_CONTEXT_KEY)
    const parsed = stored ? JSON.parse(stored) : {}
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : {}
  } catch {
    return {}
  }
}

// collect recent user turns for order speech
function recentUserMessages(messages) {
  return messages
    .filter((message) => message.role === 'user' && typeof message.content === 'string')
    .slice(-3)
    .map((message) => message.content)
}

// restore voice language hints onto chat turns
function restoreLatestVoiceLanguage(messages) {
  if (typeof window === 'undefined') return messages
  try {
    const stored = window.localStorage.getItem(LATEST_VOICE_LANGUAGE_KEY)
    if (!stored) return messages
    const hint = JSON.parse(stored)
    const speechLang = normalizeSpeechLanguage(hint?.speech_lang)
    if (typeof hint?.transcript !== 'string' || !speechLang) return messages
    let matchingIndex = -1
    for (let index = messages.length - 1; index >= 0; index -= 1) {
      if (messages[index].role === 'user' && messages[index].content === hint.transcript) {
        matchingIndex = index
        break
      }
    }
    if (matchingIndex < 0) return messages
    return messages.map((message, index) => (
      index === matchingIndex ? { ...message, speech_lang: speechLang } : message
    ))
  } catch {
    return messages
  }
}

// resolve the language used in the latest turn
function activeLanguageFromMessages(messages) {
  let latestUserMessage = null
  let latestUserIndex = -1
  let latestGenieMessage = null
  let latestGenieIndex = -1
  for (let index = messages.length - 1; index >= 0; index -= 1) {
    const message = messages[index]
    if (!latestUserMessage && message.role === 'user') {
      latestUserMessage = message
      latestUserIndex = index
    }
    if (!latestGenieMessage && message.role === 'assistant') {
      latestGenieMessage = message
      latestGenieIndex = index
    }
    if (latestUserMessage && latestGenieMessage) break
  }

  const userScript = typeof latestUserMessage?.content === 'string'
    ? scriptLanguage(latestUserMessage.content)
    : null
  const genieReplyMatchesLatestTurn = latestUserIndex < 0 || latestGenieIndex > latestUserIndex
  const genieScript = genieReplyMatchesLatestTurn && typeof latestGenieMessage?.content === 'string'
    ? scriptLanguage(latestGenieMessage.content)
    : null

  const reportedMessage = latestUserMessage
    || (genieReplyMatchesLatestTurn ? latestGenieMessage : null)
  const normalizedReportedLanguage = normalizeSpeechLanguage(
    reportedMessage?.speech_lang || reportedMessage?.speechLang,
  )
  const detectedScriptLanguage = userScript || genieScript
  if (detectedScriptLanguage) {
    if (detectedScriptLanguage === 'hi-IN' && normalizedReportedLanguage === 'mr-IN') {
      return 'mr-IN'
    }
    return detectedScriptLanguage
  }

  return normalizedReportedLanguage || 'en-IN'
}

const emptyCart = {
  restaurant: null,
  items: [],
  subtotal: 0,
  eta_minutes: 0,
  requires_extra_confirm: false,
}

// coordinate chat, auth, cart, and order views
function App() {
  const [pathname, setPathname] = useState(
    typeof window === 'undefined' ? '/' : window.location.pathname,
  )
  const [profile, setProfile] = useState(null)
  const [messages, setMessages] = useState([])
  const [cart, setCart] = useState(emptyCart)
  const [dishTypes, setDishTypes] = useState({})
  const [orders, setOrders] = useState([])
  const [groupOrderHistory, setGroupOrderHistory] = useState([])
  const [restaurantNames, setRestaurantNames] = useState({})
  const [authBusy, setAuthBusy] = useState(false)
  const [savingProfile, setSavingProfile] = useState(false)
  const [typing, setTyping] = useState(false)
  const [loading, setLoading] = useState(true)
  const [authError, setAuthError] = useState('')
  const [toast, setToast] = useState(null)
  const [toastId, setToastId] = useState(0)
  const [cartDrawerOpen, setCartDrawerOpen] = useState(false)
  const [groupLifecycleNotice, setGroupLifecycleNotice] = useState('')
  const [ordersTabRequest, setOrdersTabRequest] = useState(0)
  const [orderLangContext, setOrderLangContext] = useState(readOrderLangContext)
  const orderLangContextRef = useRef(orderLangContext)
  const ordersRef = useRef([])
  const ordersLoadedRef = useRef(false)
  const activeChatLang = activeLanguageFromMessages(messages)

  // show a success or error toast
  const notify = useCallback((message, type = 'success') => {
    setToast({ message, type })
    setToastId((current) => current + 1)
  }, [])

  // route errors through the toast notifier
  const reportError = useCallback((message) => {
    notify(message, 'error')
  }, [notify])

  // remember language context for order speech
  const rememberOrderContext = useCallback((orderId, context) => {
    if (!orderId || !context) return
    const savedContext = {
      chat_sample: Array.isArray(context.chat_sample) ? context.chat_sample.slice(-3) : [],
      preferred_lang: normalizeSpeechLanguage(context.preferred_lang),
    }
    const nextContexts = {
      ...orderLangContextRef.current,
      [orderId]: savedContext,
    }
    orderLangContextRef.current = nextContexts
    setOrderLangContext(nextContexts)
    try {
      window.localStorage.setItem(ORDER_LANG_CONTEXT_KEY, JSON.stringify(nextContexts))
    } catch (error) {
      notify(`Could not save order language context: ${error.message}`, 'error')
    }
  }, [notify])

  // refresh individual and group order histories
  const refreshOrders = useCallback(async (context = null) => {
    const token = window.localStorage.getItem('twiggy_token')
    const [orderList, groupHistory] = await Promise.all([
      api.getOrders(),
      api.getGroupOrderHistory(token),
    ])
    setGroupOrderHistory(groupHistory)
    if (context && ordersLoadedRef.current) {
      const knownOrderIds = new Set(ordersRef.current.map((order) => order.id))
      orderList.forEach((order) => {
        if (!knownOrderIds.has(order.id)) rememberOrderContext(order.id, context)
      })
    }
    ordersRef.current = orderList
    ordersLoadedRef.current = true
    const restaurantIds = [...new Set(orderList.map((order) => order.restaurant_id))]
    const lookups = await Promise.allSettled(
      restaurantIds.map((restaurantId) => api.getRestaurantMenu(restaurantId)),
    )
    const names = {}
    let failedLookups = 0
    lookups.forEach((result, index) => {
      if (result.status === 'fulfilled') {
        names[restaurantIds[index]] = result.value.name
      } else {
        failedLookups += 1
      }
    })
    setRestaurantNames(names)
    setOrders(orderList)
    if (failedLookups > 0) {
      notify('Some restaurant names could not be loaded. Their IDs are shown instead.', 'error')
    }
    return orderList
  }, [notify, rememberOrderContext])

  // remember chat language when an order is placed
  const rememberOrdersFromChat = useCallback((toolCalls, context) => {
    toolCalls?.forEach((call) => {
      if (call.name === 'place_order' && call.ok && call.result?.id) {
        rememberOrderContext(call.result.id, context)
      }
    })
  }, [rememberOrderContext])

  // save language context after placing an order
  const handleOrderPlaced = useCallback((order) => {
    rememberOrderContext(order.id, {
      chat_sample: recentUserMessages(messages),
      preferred_lang: activeChatLang,
    })
  }, [activeChatLang, messages, rememberOrderContext])

  // return to the main application route
  const navigateHome = useCallback(() => {
    window.history.pushState({}, '', '/')
    setPathname('/')
  }, [])

  // refresh cart and order views
  const refreshCartAndOrders = useCallback(async () => {
    const results = await Promise.allSettled([api.getCart(), refreshOrders()])
    if (results[0].status === 'fulfilled') {
      setCart(results[0].value)
    } else {
      notify(`Could not refresh cart: ${results[0].reason.message}`, 'error')
    }
    if (results[1].status === 'rejected') {
      notify(`Could not refresh orders: ${results[1].reason.message}`, 'error')
    }
  }, [notify, refreshOrders])

  const handleGroupOrderFinished = useCallback(async (status, order = null) => {
    if (order) handleOrderPlaced(order)
    setGroupLifecycleNotice(
      status === 'CANCELLED'
        ? 'Group order cancelled and moved to Orders'
        : 'Group order placed!',
    )
    if (status === 'PLACED') setOrdersTabRequest((current) => current + 1)
    await refreshCartAndOrders()
  }, [handleOrderPlaced, refreshCartAndOrders])

  const handleGroupOrderPlaced = useCallback(async (order) => {
    await handleGroupOrderFinished('PLACED', order)
    navigateHome()
  }, [handleGroupOrderFinished, navigateHome])

  const recentMessages = recentUserMessages(messages)
  const groupRouteMatch = pathname.match(/^\/group\/([^/]+)$/)

  // sync the route when browser navigation changes
  useEffect(() => {
    const handlePopState = () => setPathname(window.location.pathname)
    window.addEventListener('popstate', handlePopState)
    return () => window.removeEventListener('popstate', handlePopState)
  }, [])

  // hide toast messages after a delay
  useEffect(() => {
    if (!toast) return undefined
    const timer = window.setTimeout(() => setToast(null), 4200)
    return () => window.clearTimeout(timer)
  }, [toast, toastId])

  // hide group lifecycle notices after a delay
  useEffect(() => {
    if (!groupLifecycleNotice) return undefined
    const timer = window.setTimeout(() => setGroupLifecycleNotice(''), 6500)
    return () => window.clearTimeout(timer)
  }, [groupLifecycleNotice])

  // load diet labels for the cart restaurant
  useEffect(() => {
    let active = true
    const restaurantId = cart.restaurant?.id
    if (!restaurantId) {
      setDishTypes({})
      return () => { active = false }
    }

    api.getRestaurantMenu(restaurantId).then((menu) => {
      if (active) {
        setDishTypes(Object.fromEntries(menu.dishes.map((dish) => [dish.id, dish.veg_type])))
      }
    }).catch((error) => {
      if (active) notify(`Could not load dietary labels: ${error.message}`, 'error')
    })

    return () => { active = false }
  }, [cart.restaurant?.id, notify])

  // load cart, orders, and chat after authentication
  const loadWorkspace = useCallback(async () => {
    const results = await Promise.allSettled([
      api.getCart(),
      refreshOrders(),
      api.getChatHistory(),
    ])
    if (results[0].status === 'fulfilled') {
      setCart(results[0].value)
    } else {
      notify(`Could not load cart: ${results[0].reason.message}`, 'error')
    }
    if (results[1].status === 'rejected') {
      notify(`Could not load orders: ${results[1].reason.message}`, 'error')
    }
    if (results[2].status === 'fulfilled') {
      setMessages(restoreLatestVoiceLanguage(results[2].value))
    } else {
      notify(`Could not load chat history: ${results[2].reason.message}`, 'error')
    }
  }, [notify, refreshOrders])

  // restore the saved workspace on startup
  useEffect(() => {
    let active = true
    async function restoreSession() {
      const token = window.localStorage.getItem('twiggy_token')
      if (!token) {
        setLoading(false)
        return
      }
      try {
        const user = await api.getCurrentUser()
        if (!active) return
        setProfile(user)
        await loadWorkspace()
      } catch (error) {
        if (!active) return
        if (error.status === 401) {
          window.localStorage.removeItem('twiggy_token')
        }
        setProfile(null)
        setAuthError(error.message)
      } finally {
        if (active) setLoading(false)
      }
    }
    restoreSession()
    return () => { active = false }
  }, [loadWorkspace])

  const hasActiveOrders = orders.some(
    (order) => !['DELIVERED', 'CANCELLED'].includes(order.status),
  )

  // poll open orders every five seconds
  useEffect(() => {
    if (!profile || !hasActiveOrders) return undefined
    let active = true
    const timer = window.setInterval(() => {
      api.getOrders().then((orderList) => {
        if (!active) return
        ordersRef.current = orderList
        setOrders(orderList)
      }).catch((error) => {
        if (active) notify(`Could not refresh order status: ${error.message}`, 'error')
      })
    }, 5000)
    return () => {
      active = false
      if (timer !== null) window.clearInterval(timer)
    }
  }, [hasActiveOrders, notify, profile])

  async function authenticate(mode, payload) {
    setAuthBusy(true)
    setAuthError('')
    try {
      const result = mode === 'signup'
        ? await api.signup(payload)
        : await api.login(payload)
      window.localStorage.setItem('twiggy_token', result.token)
      window.localStorage.removeItem(LATEST_VOICE_LANGUAGE_KEY)
      setProfile(result.user)
      setMessages([])
      setCart(emptyCart)
      setOrders([])
      setGroupOrderHistory([])
      setGroupLifecycleNotice('')
      setOrdersTabRequest(0)
      ordersRef.current = []
      ordersLoadedRef.current = false
      setRestaurantNames({})
      await loadWorkspace()
      notify(`Welcome ${result.user.name}! Genie is ready when you are.`)
    } catch (error) {
      setAuthError(error.message)
    } finally {
      setAuthBusy(false)
    }
  }

  function signOut() {
    window.localStorage.removeItem('twiggy_token')
    window.localStorage.removeItem(LATEST_VOICE_LANGUAGE_KEY)
    setProfile(null)
    setMessages([])
    setCart(emptyCart)
    setOrders([])
    setGroupOrderHistory([])
    setGroupLifecycleNotice('')
    setOrdersTabRequest(0)
    ordersRef.current = []
    ordersLoadedRef.current = false
    setRestaurantNames({})
    setCartDrawerOpen(false)
    setToast(null)
  }

  async function saveProfile(payload) {
    setSavingProfile(true)
    try {
      const updatedProfile = await api.updateProfile(payload)
      setProfile(updatedProfile)
      notify('Your food preferences have been updated.')
      return true
    } catch (error) {
      notify(error.message, 'error')
      return false
    } finally {
      setSavingProfile(false)
    }
  }

  async function sendMessage(message) {
    const localMessage = {
      id: `local-user-${Date.now()}`,
      role: 'user',
      content: message,
      created_at: new Date().toISOString(),
    }
    setMessages((current) => [...current, localMessage])
    const orderContext = {
      chat_sample: recentUserMessages([...messages, localMessage]),
      preferred_lang: activeChatLang,
    }
    setTyping(true)
    try {
      const result = await api.chat(message)
      setMessages((current) => [
        ...current,
        {
          id: `local-genie-${Date.now()}`,
          role: 'assistant',
          content: result.reply,
          tool_calls: result.tool_calls || [],
          speech_lang: result.speech_lang,
          created_at: new Date().toISOString(),
        },
      ])
      setCart(result.cart)
      rememberOrdersFromChat(result.tool_calls, orderContext)
      if (result.tool_calls?.some((call) => (
        call.ok && ['place_order', 'cancel_order'].includes(call.name)
      ))) {
        try {
          setCart(await api.getCart())
        } catch (error) {
          notify(`Chat worked, but the cart could not refresh: ${error.message}`, 'error')
        }
      }
      try {
        await refreshOrders(orderContext)
      } catch (error) {
        notify(`Chat worked, but order history could not refresh: ${error.message}`, 'error')
      }
    } catch (error) {
      notify(error.message, 'error')
    } finally {
      setTyping(false)
    }
  }

  async function sendVoiceMessage(audioBase64, mimeType) {
    setTyping(true)
    try {
      const result = await api.sendVoiceMessage(audioBase64, mimeType)
      const createdAt = new Date().toISOString()
      const userMessage = {
        id: `local-user-${Date.now()}`,
        role: 'user',
        content: result.transcript,
        is_voice: true,
        speech_lang: result.speech_lang,
        created_at: createdAt,
      }
      const orderContext = {
        chat_sample: recentUserMessages([...messages, userMessage]),
        preferred_lang: result.speech_lang,
      }
      try {
        window.localStorage.setItem(
          LATEST_VOICE_LANGUAGE_KEY,
          JSON.stringify({
            transcript: result.transcript,
            speech_lang: result.speech_lang,
          }),
        )
      } catch (error) {
        notify(`Could not save your recent voice language: ${error.message}`, 'error')
      }
      setMessages((current) => [
        ...current,
        userMessage,
        {
          id: `local-genie-${Date.now()}`,
          role: 'assistant',
          content: result.reply,
          tool_calls: result.tool_calls || [],
          speech_lang: result.speech_lang,
          created_at: new Date().toISOString(),
        },
      ])
      setCart(result.cart)
      rememberOrdersFromChat(result.tool_calls, orderContext)
      if (result.tool_calls?.some((call) => (
        call.ok && ['place_order', 'cancel_order'].includes(call.name)
      ))) {
        try {
          setCart(await api.getCart())
        } catch (error) {
          notify(`Voice request worked, but the cart could not refresh: ${error.message}`, 'error')
        }
      }
      try {
        await refreshOrders(orderContext)
      } catch (error) {
        notify(`Chat worked, but order history could not refresh: ${error.message}`, 'error')
      }
    } catch (error) {
      notify(error.message, 'error')
    } finally {
      setTyping(false)
    }
  }

  if (groupRouteMatch) {
    return (
      <GroupOrderView
        shareCode={decodeURIComponent(groupRouteMatch[1])}
        authToken={window.localStorage.getItem('twiggy_token')}
        user={profile}
        onBackHome={navigateHome}
        onGroupOrderPlaced={handleGroupOrderPlaced}
      />
    )
  }

  if (loading) {
    return (
      <main className="workspace-loading">
        <span><Sparkles className="loading-sparkle" size={20} /> Getting your table ready…</span>
      </main>
    )
  }

  if (!profile) {
    return <AuthView onAuthenticate={authenticate} busy={authBusy} error={authError} />
  }

  return (
    <div className="app-shell">
      <Navbar profile={profile} onSignOut={signOut} onProfileSave={saveProfile} savingProfile={savingProfile} />
      <main className="workspace">
        <div className="workspace-main">
          <ChatPanel
            profile={profile}
            messages={messages}
            onSend={sendMessage}
            onSendVoice={sendVoiceMessage}
            isTyping={typing}
            onOpenCart={() => setCartDrawerOpen(true)}
            cartCount={cart.items.reduce((total, item) => total + item.quantity, 0)}
          />
        </div>
        <CartPanel
          cart={cart}
          dishTypes={dishTypes}
          orders={orders}
          groupOrderHistory={groupOrderHistory}
          activeChatLang={activeChatLang}
          orderLangContext={orderLangContext}
          recentUserMessages={recentMessages}
          onCartChange={setCart}
          restaurantNames={restaurantNames}
          onOrdersRefresh={refreshOrders}
          onOrderPlaced={handleOrderPlaced}
          onGroupOrderFinished={handleGroupOrderFinished}
          groupLifecycleNotice={groupLifecycleNotice}
          onDismissGroupLifecycleNotice={() => setGroupLifecycleNotice('')}
          ordersTabRequest={ordersTabRequest}
          profile={profile}
          initialTab={ordersTabRequest > 0 ? 'orders' : 'cart'}
          onError={reportError}
          drawerOpen={cartDrawerOpen}
          onDrawerOpenChange={setCartDrawerOpen}
        />
      </main>
      {toast && (
        <div className={`toast-message ${toast.type === 'error' ? 'toast-error' : ''}`} role="status">
          {toast.type === 'error' ? <AlertCircle size={17} /> : <CheckCircle2 size={17} />}
          <span>{toast.message}</span>
        </div>
      )}
    </div>
  )
}

export default App
