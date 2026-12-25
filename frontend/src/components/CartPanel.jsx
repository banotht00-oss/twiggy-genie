import { useCallback, useEffect, useRef, useState } from 'react'
import {
  AlertTriangle,
  Check,
  Clock3,
  Plus,
  ShoppingBag,
  ShieldCheck,
  Square,
  Trash2,
  Volume2,
  X,
} from 'lucide-react'
import { api } from '../api'
import { speakText } from '../speech'
import './CartPanel.css'

function money(value) {
  return `₹${Number(value || 0).toLocaleString('en-IN')}`
}

function CartPanel({ cart, dishTypes, orders, restaurantNames, activeChatLang, orderLangContext, recentUserMessages, onCartChange, onOrdersRefresh, onOrderPlaced, onError, drawerOpen, onDrawerOpenChange }) {
  const [activeTab, setActiveTab] = useState('cart')
  const [loadingAction, setLoadingAction] = useState('')
  const [preview, setPreview] = useState(null)
  const [highValueConfirmed, setHighValueConfirmed] = useState(false)
  const [placedOrder, setPlacedOrder] = useState(null)
  const [speakingOrderId, setSpeakingOrderId] = useState(null)
  const [loadingSpeechOrderId, setLoadingSpeechOrderId] = useState(null)
  const speakingOrderIdRef = useRef(null)
  const loadingSpeechOrderIdRef = useRef(null)
  const speechSessionRef = useRef(0)
  const orderSpeechCacheRef = useRef(new Map())

  const isHighValue = Boolean(
    cart.requires_extra_confirm
    || cart.subtotal > 2000
    || preview?.requires_extra_confirm
    || preview?.total_amount > 2000,
  )
  const itemCount = cart.items.reduce((total, item) => total + item.quantity, 0)

  useEffect(() => {
    setPreview(null)
    setHighValueConfirmed(false)
  }, [cart])

  const cancelOrderSpeech = useCallback(() => {
    speechSessionRef.current += 1
    if (typeof window !== 'undefined') window.speechSynthesis?.cancel()
    speakingOrderIdRef.current = null
    loadingSpeechOrderIdRef.current = null
    setSpeakingOrderId(null)
    setLoadingSpeechOrderId(null)
  }, [])

  useEffect(() => {
    if (activeTab !== 'orders' && speakingOrderIdRef.current !== null) {
      cancelOrderSpeech()
    }
  }, [activeTab, cancelOrderSpeech])

  useEffect(() => () => {
    speechSessionRef.current += 1
    speakingOrderIdRef.current = null
    loadingSpeechOrderIdRef.current = null
    if (typeof window !== 'undefined') window.speechSynthesis?.cancel()
  }, [])

  function selectTab(tab) {
    if (tab !== 'orders') cancelOrderSpeech()
    setActiveTab(tab)
  }

  async function speakOrderStatus(order) {
    if (
      speakingOrderIdRef.current === order.id
      || loadingSpeechOrderIdRef.current === order.id
    ) {
      cancelOrderSpeech()
      return
    }
    if (
      typeof window === 'undefined'
      || !('speechSynthesis' in window)
      || !window.speechSynthesis
      || typeof SpeechSynthesisUtterance === 'undefined'
    ) {
      onError('Spoken order status is not supported in this browser.')
      return
    }

    cancelOrderSpeech()
    const session = speechSessionRef.current + 1
    speechSessionRef.current = session
    const cacheKey = `${order.id}:${order.status}`
    let statusSpeech = orderSpeechCacheRef.current.get(cacheKey)
    if (!statusSpeech) {
      const savedContext = orderLangContext?.[order.id] || {}
      loadingSpeechOrderIdRef.current = order.id
      setLoadingSpeechOrderId(order.id)
      try {
        statusSpeech = await api.fetchOrderStatusSpeech(
          order.id,
          savedContext.chat_sample?.length ? savedContext.chat_sample : recentUserMessages,
          savedContext.preferred_lang || activeChatLang,
        )
        orderSpeechCacheRef.current.set(
          `${order.id}:${statusSpeech.status}`,
          statusSpeech,
        )
      } catch (error) {
        if (speechSessionRef.current === session) onError(error.message)
      } finally {
        if (speechSessionRef.current === session) {
          loadingSpeechOrderIdRef.current = null
          setLoadingSpeechOrderId(null)
        }
      }
      if (!statusSpeech || speechSessionRef.current !== session) return
    }

    speakingOrderIdRef.current = order.id
    setSpeakingOrderId(order.id)
    const spoken = speakText(statusSpeech.status_text, statusSpeech.speech_lang, {
      onEnd: () => {
        if (speechSessionRef.current !== session) return
        speakingOrderIdRef.current = null
        setSpeakingOrderId(null)
      },
    })
    if (!spoken && speechSessionRef.current === session) {
      speakingOrderIdRef.current = null
      setSpeakingOrderId(null)
    }
  }

  async function mutateItem(item, quantity) {
    setLoadingAction(item.dish_id)
    setPreview(null)
    setHighValueConfirmed(false)
    try {
      const updatedCart = await api.addCartItem(item.dish_id, quantity)
      onCartChange(updatedCart)
    } catch (error) {
      onError(error.message)
    } finally {
      setLoadingAction('')
    }
  }

  async function clearCart() {
    setLoadingAction('clear')
    setPreview(null)
    setHighValueConfirmed(false)
    try {
      onCartChange(await api.clearCart())
    } catch (error) {
      onError(error.message)
    } finally {
      setLoadingAction('')
    }
  }

  async function placeOrder() {
    if (!cart.items.length || loadingAction) return
    setLoadingAction('order')
    try {
      let orderPreview = preview
      if (!orderPreview) {
        orderPreview = await api.previewOrder()
        if (
          orderPreview.requires_extra_confirm
          || orderPreview.total_amount > 2000
          || cart.subtotal > 2000
          || cart.requires_extra_confirm
        ) {
          setPreview(orderPreview)
          setHighValueConfirmed(false)
          return
        }
      }

      if (
        (
          orderPreview.requires_extra_confirm
          || orderPreview.total_amount > 2000
          || cart.subtotal > 2000
          || cart.requires_extra_confirm
        )
        && !highValueConfirmed
      ) {
        return
      }

      const order = await api.placeOrder(orderPreview.confirmation_id, highValueConfirmed)
      setPlacedOrder(order)
      onOrderPlaced?.(order)
      setPreview(null)
      setHighValueConfirmed(false)
      try {
        onCartChange(await api.getCart())
      } catch (error) {
        onError(`Order placed, but the cart could not refresh: ${error.message}`)
      }
      try {
        await onOrdersRefresh()
      } catch (error) {
        onError(`Order placed, but order history could not refresh: ${error.message}`)
      }
    } catch (error) {
      setPreview(null)
      setHighValueConfirmed(false)
      onError(error.message)
    } finally {
      setLoadingAction('')
    }
  }

  return (
    <>
      <button type="button" className="mobile-cart-fab" onClick={() => onDrawerOpenChange(true)}>
        <ShoppingBag size={17} /><span>Cart</span><b>{itemCount}</b>
      </button>
      {drawerOpen && <button className="cart-drawer-backdrop" type="button" aria-label="Close cart" onClick={() => onDrawerOpenChange(false)} />}
      <aside className={`cart-panel ${drawerOpen ? 'cart-panel-open' : ''}`}>
        <div className="cart-panel-top">
          <div className="cart-panel-title">
            <div className="cart-bag-icon"><ShoppingBag size={17} /></div>
            <div><h2>Your food corner</h2><p>One happy meal, coming up.</p></div>
          </div>
          <button type="button" className="cart-close-mobile" aria-label="Close cart" onClick={() => onDrawerOpenChange(false)}><X size={18} /></button>
        </div>

        <div className="cart-tabs" role="tablist" aria-label="Cart and order history">
          <button type="button" role="tab" aria-selected={activeTab === 'cart'} className={activeTab === 'cart' ? 'selected' : ''} onClick={() => selectTab('cart')}>
            Live cart <span>{itemCount}</span>
          </button>
          <button type="button" role="tab" aria-selected={activeTab === 'orders'} className={activeTab === 'orders' ? 'selected' : ''} onClick={() => selectTab('orders')}>
            Orders{orders.length > 0 && <span>{orders.length}</span>}
          </button>
        </div>

        {activeTab === 'cart' ? (
          <div className="cart-content">
            {placedOrder && (
              <div className="order-success-card">
                <div className="order-success-icon"><Check size={17} /></div>
                <div className="order-success-copy">
                  <strong>Order placed — let’s celebrate!</strong>
                  <span>Order {placedOrder.id.slice(0, 8)} · Arrives in about {placedOrder.eta_minutes} min</span>
                </div>
                <button type="button" className="success-dismiss" aria-label="Dismiss order confirmation" onClick={() => setPlacedOrder(null)}><X size={14} /></button>
              </div>
            )}

            {cart.restaurant ? (
              <>
                <article className="restaurant-card">
                  <div className="restaurant-monogram">{cart.restaurant.name?.charAt(0) || 'R'}</div>
                  <div className="restaurant-card-copy">
                    <span className="restaurant-cuisine">{cart.restaurant.cuisine || 'YOUR RESTAURANT'}</span>
                    <strong>{cart.restaurant.name}</strong>
                    <span className="restaurant-location">{cart.restaurant.city}</span>
                  </div>
                  <div className={`restaurant-open-pill ${cart.restaurant.is_open ? '' : 'closed'}`}>
                    <i />{cart.restaurant.is_open ? 'Open' : 'Closed'}
                  </div>
                  <div className="restaurant-eta"><Clock3 size={12} />{cart.eta_minutes} min</div>
                </article>

                <div className="cart-items-heading">
                  <span>Your picks <b>{itemCount} {itemCount === 1 ? 'item' : 'items'}</b></span>
                  <button type="button" onClick={clearCart} disabled={loadingAction !== ''}><Trash2 size={12} /> Clear</button>
                </div>
                <div className="cart-item-list">
                  {cart.items.map((item) => (
                    <article className="cart-item" key={item.dish_id}>
                      <span className={`food-type-dot ${dishTypes[item.dish_id] || 'unknown'}`} title={`${dishTypes[item.dish_id] || 'Dietary'} dish · checked for your preferences`} />
                      <div className="cart-item-copy">
                        <strong>{item.name}</strong>
                        <span>{money(item.price)} each</span>
                      </div>
                      <div className="quantity-control">
                        <button type="button" aria-label={`Remove ${item.name} from cart`} onClick={() => mutateItem(item, 0)} disabled={loadingAction !== ''}><Trash2 size={11} /></button>
                        <span>{item.quantity}</span>
                        <button type="button" aria-label={`Add one ${item.name}`} onClick={() => mutateItem(item, 1)} disabled={loadingAction !== ''}><Plus size={12} /></button>
                      </div>
                      <strong className="cart-line-total">{money(item.line_total)}</strong>
                    </article>
                  ))}
                </div>

                <div className="cart-summary">
                  <div><span>Item subtotal</span><strong>{money(cart.subtotal)}</strong></div>
                  <div><span>Delivery & handling</span><span className="included-label">Calculated at checkout</span></div>
                  <div className="cart-total-row"><span>Subtotal</span><strong>{money(cart.subtotal)}</strong></div>
                </div>

                {isHighValue && (
                  <div className={`high-value-warning ${highValueConfirmed ? 'confirmed' : ''}`}>
                    <div className="warning-icon"><AlertTriangle size={17} /></div>
                    <div className="warning-copy">
                      <strong>High-value order · over ₹2,000</strong>
                      <span>{preview ? 'Check your total before placing.' : 'Start checkout to review your order total.'}</span>
                      <button type="button" className="high-value-confirm" aria-pressed={highValueConfirmed} disabled={!preview} onClick={() => setHighValueConfirmed((current) => !current)}>
                        <span className="confirmation-check">{highValueConfirmed && <Check size={11} />}</span>
                        {highValueConfirmed ? 'Extra confirmation received' : 'I confirm this high-value order'}
                      </button>
                    </div>
                  </div>
                )}

                {preview && isHighValue && (
                  <div className="preview-expiry"><ShieldCheck size={13} /> Order checked · preview valid for 5 minutes</div>
                )}

                <button type="button" className="place-order-button" onClick={placeOrder} disabled={loadingAction !== '' || !cart.restaurant.is_open}>
                  {loadingAction === 'order' ? 'Checking your order…' : preview && highValueConfirmed ? 'Place high-value order' : 'Confirm & Place Order'}
                  {loadingAction !== 'order' && <span>→</span>}
                </button>
                <p className="checkout-assurance"><ShieldCheck size={12} /> Diet and allergen checks run again before checkout.</p>
              </>
            ) : (
              <div className="empty-cart">
                <div className="empty-cart-art"><span>🥡</span><i /><i /></div>
                <h3>Your cart is taking a breather</h3>
                <p>Ask Genie to find a tasty match and it’ll show up here.</p>
                <button type="button" onClick={() => onDrawerOpenChange(false)}>Explore with Genie <span>→</span></button>
                <div className="empty-cart-tip"><ShieldCheck size={13} /> Every pick is checked against your preferences.</div>
              </div>
            )}
          </div>
        ) : (
          <div className="orders-content">
            {orders.length ? orders.map((order) => (
              <article className="past-order-card" key={order.id}>
                <div className="past-order-heading">
                  <div><span className="past-order-label">ORDER</span><strong>#{order.id.slice(0, 8)}</strong></div>
                  <div className="past-order-heading-actions">
                    <span className={`order-status status-${order.status.toLowerCase()}`}>{order.status.replaceAll('_', ' ')}</span>
                    <button
                      type="button"
                      className={`order-speech-button ${speakingOrderId === order.id ? 'is-speaking' : ''} ${loadingSpeechOrderId === order.id ? 'is-loading' : ''}`}
                      aria-label="Listen to order status"
                      title={speakingOrderId === order.id ? 'Stop speaking' : 'Listen to order status'}
                      aria-busy={loadingSpeechOrderId === order.id}
                      onClick={() => speakOrderStatus(order)}
                    >
                      {speakingOrderId === order.id ? <Square size={15} /> : <Volume2 size={17} />}
                    </button>
                  </div>
                </div>
                <p className="past-restaurant-name">{restaurantNames[order.restaurant_id] || `Restaurant ${order.restaurant_id}`}</p>
                <div className="past-order-items">
                  {order.items.map((item) => <span key={item.dish_id}>{item.quantity} × {item.name}</span>)}
                </div>
                <div className="past-order-bottom"><span>{money(order.total_amount)}</span><span><Clock3 size={12} />{order.eta_minutes} min</span></div>
              </article>
            )) : (
              <div className="empty-orders">
                <div><Clock3 size={22} /></div>
                <strong>No past orders yet</strong>
                <span>Your delicious discoveries will show up here.</span>
              </div>
            )}
          </div>
        )}
        <div className="cart-panel-footer"><span>Made with care, served with a little magic</span><span>✦</span></div>
      </aside>
    </>
  )
}

export default CartPanel
