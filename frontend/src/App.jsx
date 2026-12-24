import { useCallback, useEffect, useState } from 'react'
import { AlertCircle, CheckCircle2, Sparkles } from 'lucide-react'
import { api } from './api'
import AuthView from './components/AuthView'
import Navbar from './components/Navbar'
import ChatPanel from './components/ChatPanel'
import CartPanel from './components/CartPanel'
import './App.css'

const emptyCart = {
  restaurant: null,
  items: [],
  subtotal: 0,
  eta_minutes: 0,
  requires_extra_confirm: false,
}

function App() {
  const [profile, setProfile] = useState(null)
  const [messages, setMessages] = useState([])
  const [cart, setCart] = useState(emptyCart)
  const [dishTypes, setDishTypes] = useState({})
  const [orders, setOrders] = useState([])
  const [restaurantNames, setRestaurantNames] = useState({})
  const [authBusy, setAuthBusy] = useState(false)
  const [savingProfile, setSavingProfile] = useState(false)
  const [typing, setTyping] = useState(false)
  const [loading, setLoading] = useState(true)
  const [authError, setAuthError] = useState('')
  const [toast, setToast] = useState(null)
  const [toastId, setToastId] = useState(0)
  const [cartDrawerOpen, setCartDrawerOpen] = useState(false)

  const notify = useCallback((message, type = 'success') => {
    setToast({ message, type })
    setToastId((current) => current + 1)
  }, [])

  const refreshOrders = useCallback(async () => {
    const orderList = await api.getOrders()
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
  }, [notify])

  useEffect(() => {
    if (!toast) return undefined
    const timer = window.setTimeout(() => setToast(null), 4200)
    return () => window.clearTimeout(timer)
  }, [toast, toastId])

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
      setMessages(results[2].value)
    } else {
      notify(`Could not load chat history: ${results[2].reason.message}`, 'error')
    }
  }, [notify, refreshOrders])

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

  async function authenticate(mode, payload) {
    setAuthBusy(true)
    setAuthError('')
    try {
      const result = mode === 'signup'
        ? await api.signup(payload)
        : await api.login(payload)
      window.localStorage.setItem('twiggy_token', result.token)
      setProfile(result.user)
      setMessages([])
      setCart(emptyCart)
      setOrders([])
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
    setProfile(null)
    setMessages([])
    setCart(emptyCart)
    setOrders([])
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
          created_at: new Date().toISOString(),
        },
      ])
      setCart(result.cart)
      try {
        await refreshOrders()
      } catch (error) {
        notify(`Chat worked, but order history could not refresh: ${error.message}`, 'error')
      }
    } catch (error) {
      notify(error.message, 'error')
    } finally {
      setTyping(false)
    }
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
            isTyping={typing}
            onOpenCart={() => setCartDrawerOpen(true)}
            cartCount={cart.items.reduce((total, item) => total + item.quantity, 0)}
          />
        </div>
        <CartPanel
          cart={cart}
          dishTypes={dishTypes}
          orders={orders}
          onCartChange={setCart}
          restaurantNames={restaurantNames}
          onOrdersRefresh={refreshOrders}
          onError={(message) => notify(message, 'error')}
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
