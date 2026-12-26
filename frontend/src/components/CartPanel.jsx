import { useCallback, useEffect, useRef, useState } from 'react'
import {
  AlertTriangle,
  Check,
  Clock3,
  Copy,
  ExternalLink,
  Link2,
  Plus,
  ShoppingBag,
  ShieldCheck,
  Square,
  Trash2,
  Users,
  Volume2,
  X,
} from 'lucide-react'
import { api } from '../api'
import { speakText } from '../speech'
import './CartPanel.css'

// format rupee amounts for display
function money(value) {
  return `₹${Number(value || 0).toLocaleString('en-IN')}`
}

// format an order timestamp
function timestamp(value) {
  if (!value) return ''
  const date = new Date(value)
  return Number.isNaN(date.getTime()) ? '' : date.toLocaleString('en-IN')
}

// manage cart, previews, live status, and history
function CartPanel({ cart, dishTypes, orders, groupOrderHistory = [], restaurantNames, activeChatLang, orderLangContext, recentUserMessages, onCartChange, onOrdersRefresh, onOrderPlaced, onGroupOrderFinished, groupLifecycleNotice, onDismissGroupLifecycleNotice, ordersTabRequest, onError, drawerOpen, onDrawerOpenChange, profile, initialTab = 'cart' }) {
  const [activeTab, setActiveTab] = useState(initialTab)
  const [loadingAction, setLoadingAction] = useState('')
  const [preview, setPreview] = useState(null)
  const [highValueConfirmed, setHighValueConfirmed] = useState(false)
  const [placedOrder, setPlacedOrder] = useState(null)
  const [speakingOrderId, setSpeakingOrderId] = useState(null)
  const [loadingSpeechOrderId, setLoadingSpeechOrderId] = useState(null)
  const [groupOrder, setGroupOrder] = useState(null)
  const [groupRestoreLoading, setGroupRestoreLoading] = useState(true)
  const [showGroupSetup, setShowGroupSetup] = useState(false)
  const [groupRestaurants, setGroupRestaurants] = useState([])
  const [selectedGroupRestaurant, setSelectedGroupRestaurant] = useState('')
  const [carryOverCart, setCarryOverCart] = useState(false)
  const [groupPreview, setGroupPreview] = useState(null)
  const [groupHighValueConfirmed, setGroupHighValueConfirmed] = useState(false)
  const [copiedInvite, setCopiedInvite] = useState(false)
  const [groupPollRevision, setGroupPollRevision] = useState(0)
  const speakingOrderIdRef = useRef(null)
  const loadingSpeechOrderIdRef = useRef(null)
  const groupPollTimerRef = useRef(null)
  const speechSessionRef = useRef(0)
  const orderSpeechCacheRef = useRef(new Map())
  const hostToken = window.localStorage.getItem('twiggy_token')

  const isHighValue = Boolean(
    cart.requires_extra_confirm
    || cart.subtotal > 2000
    || preview?.requires_extra_confirm
    || preview?.total_amount > 2000,
  )
  const itemCount = cart.items.reduce((total, item) => total + item.quantity, 0)

  const stopGroupOrderPolling = useCallback(() => {
    if (groupPollTimerRef.current !== null) {
      window.clearInterval(groupPollTimerRef.current)
      groupPollTimerRef.current = null
    }
  }, [])
  const groupOrdersByOrderId = new Map(
    groupOrderHistory
      .filter((group) => group.status === 'PLACED' && group.final_order_id)
      .map((group) => [group.final_order_id, group]),
  )
  const mergedOrders = [
    ...orders.map((order) => ({
      kind: 'order',
      order,
      group: groupOrdersByOrderId.get(order.id) || null,
      createdAt: order.created_at,
    })),
    ...groupOrderHistory
      .filter((group) => group.status === 'CANCELLED')
      .map((group) => ({ kind: 'cancelled-group', group, createdAt: group.created_at })),
  ].sort((first, second) => (
    new Date(second.createdAt || 0).getTime() - new Date(first.createdAt || 0).getTime()
  ))

  // reset preview whenever the cart changes
  useEffect(() => {
    setPreview(null)
    setHighValueConfirmed(false)
  }, [cart])

  // open the orders tab on request
  useEffect(() => {
    if (ordersTabRequest > 0) setActiveTab('orders')
  }, [ordersTabRequest])

  // restore the host's active group order
  useEffect(() => {
    let active = true
    api.getActiveGroupOrder(hostToken).then((result) => {
      if (active) {
        setGroupOrder(
          result.session && ['OPEN', 'LOCKED'].includes(result.session.status)
            ? result.session
            : null,
        )
        setGroupRestoreLoading(false)
      }
    }).catch((error) => {
      if (active) {
        setGroupRestoreLoading(false)
        onError(`Could not restore your group order: ${error.message}`)
      }
    })
    return () => { active = false }
  }, [hostToken, onError])

  // poll the active group cart every four seconds
  useEffect(() => {
    if (!groupOrder || !['OPEN', 'LOCKED'].includes(groupOrder.status)) return undefined
    let active = true
    const timer = window.setInterval(() => {
      api.getGroupOrder(groupOrder.share_code, { token: hostToken }).then((result) => {
        if (!active) return
        if (['OPEN', 'LOCKED'].includes(result.status)) {
          setGroupOrder(result)
        } else if (['CANCELLED', 'PLACED'].includes(result.status)) {
          stopGroupOrderPolling()
          setGroupOrder(null)
          setGroupPreview(null)
          onGroupOrderFinished?.(result.status, result.order || null)
        }
      }).catch((error) => {
        if (active) onError(`Could not refresh the group order: ${error.message}`)
      })
    }, 4000)
    groupPollTimerRef.current = timer
    return () => {
      active = false
      stopGroupOrderPolling()
    }
  }, [groupOrder?.share_code, groupOrder?.status, groupPollRevision, hostToken, onError, onGroupOrderFinished, stopGroupOrderPolling])

  const cancelOrderSpeech = useCallback(() => {
    speechSessionRef.current += 1
    if (typeof window !== 'undefined') window.speechSynthesis?.cancel()
    speakingOrderIdRef.current = null
    loadingSpeechOrderIdRef.current = null
    setSpeakingOrderId(null)
    setLoadingSpeechOrderId(null)
  }, [])

  // stop order speech outside the orders tab
  useEffect(() => {
    if (activeTab !== 'orders' && speakingOrderIdRef.current !== null) {
      cancelOrderSpeech()
    }
  }, [activeTab, cancelOrderSpeech])

  // cancel order speech on cart panel cleanup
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

  async function openGroupSetup() {
    setShowGroupSetup(true)
    const hasCartItems = Boolean(cart.restaurant && cart.items.length)
    setCarryOverCart(hasCartItems)
    setSelectedGroupRestaurant(hasCartItems ? String(cart.restaurant.id) : '')
    if (!hasCartItems) {
      try {
        const restaurants = await api.getRestaurants(profile?.city)
        setGroupRestaurants(restaurants)
        if (restaurants.length) setSelectedGroupRestaurant(String(restaurants[0].id))
      } catch (error) {
        onError(`Could not load open restaurants: ${error.message}`)
      }
    }
  }

  async function createGroupOrder() {
    if (!selectedGroupRestaurant || loadingAction) return
    setLoadingAction('group-create')
    try {
      const result = await api.createGroupOrder(hostToken, {
        restaurant_id: selectedGroupRestaurant,
        carry_over_cart: carryOverCart,
      })
      setGroupOrder(result.session)
      setShowGroupSetup(false)
      setGroupPreview(null)
    } catch (error) {
      onError(error.message)
    } finally {
      setLoadingAction('')
    }
  }

  async function copyGroupInvite() {
    try {
      await navigator.clipboard.writeText(`${window.location.origin}/group/${groupOrder.share_code}`)
      setCopiedInvite(true)
      window.setTimeout(() => setCopiedInvite(false), 1800)
    } catch (error) {
      onError(`Could not copy the invite link: ${error.message}`)
    }
  }

  async function mutateGroupItem(item, quantity) {
    setLoadingAction(`group-item-${item.id}`)
    setGroupPreview(null)
    setGroupHighValueConfirmed(false)
    try {
      const result = quantity <= 0
        ? await api.deleteGroupItem(groupOrder.share_code, item.id, { token: hostToken })
        : await api.updateGroupItem(groupOrder.share_code, item.id, quantity, { token: hostToken })
      setGroupOrder(result)
    } catch (error) {
      onError(error.message)
    } finally {
      setLoadingAction('')
    }
  }

  async function changeGroupLock() {
    setLoadingAction('group-lock')
    try {
      setGroupOrder(await api.setGroupOrderLock(
        groupOrder.share_code,
        groupOrder.status !== 'LOCKED',
        hostToken,
      ))
      setGroupPreview(null)
      setGroupHighValueConfirmed(false)
    } catch (error) {
      onError(error.message)
    } finally {
      setLoadingAction('')
    }
  }

  async function cancelGroupOrder() {
    if (!window.confirm('Cancel this group order?')) return
    setLoadingAction('group-cancel')
    stopGroupOrderPolling()
    try {
      await api.cancelGroupOrder(groupOrder.share_code, hostToken)
      setGroupOrder(null)
      setGroupPreview(null)
      await onGroupOrderFinished?.('CANCELLED')
    } catch (error) {
      setGroupPollRevision((current) => current + 1)
      onError(error.message)
    } finally {
      setLoadingAction('')
    }
  }

  async function previewGroupCheckout() {
    setLoadingAction('group-preview')
    try {
      setGroupPreview(await api.previewGroupOrder(groupOrder.share_code, hostToken))
      setGroupHighValueConfirmed(false)
    } catch (error) {
      onError(error.message)
    } finally {
      setLoadingAction('')
    }
  }

  async function confirmGroupCheckout() {
    if (!groupPreview || (groupPreview.requires_high_value_confirmation && !groupHighValueConfirmed)) return
    setLoadingAction('group-confirm')
    stopGroupOrderPolling()
    try {
      const result = await api.confirmGroupOrder(groupOrder.share_code, {
        confirmation_id: groupPreview.confirmation_id,
        confirm_high_value: groupHighValueConfirmed,
      }, hostToken)
      setGroupOrder(null)
      setGroupPreview(null)
      setActiveTab('orders')
      await onGroupOrderFinished?.('PLACED', result.order)
    } catch (error) {
      setGroupPollRevision((current) => current + 1)
      setGroupPreview(null)
      setGroupHighValueConfirmed(false)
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

  async function cancelSoloOrder(order) {
    setLoadingAction(`cancel-order-${order.id}`)
    try {
      await api.cancelOrder(order.id)
      const results = await Promise.allSettled([api.getCart(), onOrdersRefresh()])
      if (results[0].status === 'fulfilled') {
        onCartChange(results[0].value)
      } else {
        onError(`Order cancelled, but the cart could not refresh: ${results[0].reason.message}`)
      }
      if (results[1].status === 'rejected') {
        onError(`Order cancelled, but order history could not refresh: ${results[1].reason.message}`)
      }
    } catch (error) {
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
            Orders{mergedOrders.length > 0 && <span>{mergedOrders.length}</span>}
          </button>
        </div>

        {groupLifecycleNotice && (
          <div className="group-lifecycle-notice" role="status">
            <button type="button" onClick={() => selectTab('orders')}>
              {groupLifecycleNotice}
            </button>
            <button
              type="button"
              className="group-notice-dismiss"
              aria-label="Dismiss group order notice"
              onClick={onDismissGroupLifecycleNotice}
            >
              <X size={13} />
            </button>
          </div>
        )}

        {activeTab === 'cart' ? (
          <div className="cart-content">
            {groupOrder && ['OPEN', 'LOCKED'].includes(groupOrder.status) ? (
              <section className="host-group-card">
                <div className="host-group-heading">
                  <div>
                    <span className="host-group-eyebrow"><Link2 size={12} /> GROUP ORDER</span>
                    <h3>{groupOrder.restaurant.name}</h3>
                  </div>
                  <span className={`group-status-pill ${groupOrder.status.toLowerCase()}`}>{groupOrder.status}</span>
                </div>
                <div className="host-group-meta">
                  <span>{groupOrder.restaurant.city} · {groupOrder.restaurant.eta_mins} min</span>
                </div>
                <div className="host-invite-row">
                  <span>{window.location.origin}/group/{groupOrder.share_code}</span>
                  <button type="button" onClick={copyGroupInvite} aria-label="Copy invite link">
                    <Copy size={13} />{copiedInvite ? 'Copied!' : 'Copy invite link'}
                  </button>
                </div>
                <a className="host-open-room" href={`/group/${groupOrder.share_code}`}>
                  Open room <ExternalLink size={13} />
                </a>

                {groupOrder.status === 'CANCELLED' ? (
                  <div className="group-inline-note">This group order was cancelled.</div>
                ) : (
                  <>
                    <div className="host-group-participants">
                      <div className="host-group-subheading"><Users size={14} /> Participants &amp; bill split</div>
                      {groupOrder.participants.map((participant) => (
                        <article className="host-group-person" key={participant.id}>
                          <div className="host-person-heading">
                            <strong>{participant.display_name}</strong>
                            {participant.is_host && <span>Host</span>}
                            <b>{money(participant.subtotal)}</b>
                          </div>
                          <div className="group-tags">
                            <span>{participant.diet}</span>
                            {participant.allergens.map((allergen) => (
                              <span key={allergen}>{allergen}</span>
                            ))}
                          </div>
                          {participant.items.length ? participant.items.map((item) => (
                            <div className="host-group-item" key={item.id}>
                              <div><span>{item.quantity} × {item.name}</span><b>{money(item.line_total)}</b></div>
                              {groupOrder.status === 'OPEN' && (
                                <div className="host-group-quantity">
                                  <button type="button" aria-label={`Remove one ${item.name}`} disabled={loadingAction !== ''} onClick={() => mutateGroupItem(item, item.quantity - 1)}>−</button>
                                  <button type="button" aria-label={`Add one ${item.name}`} disabled={loadingAction !== ''} onClick={() => mutateGroupItem(item, item.quantity + 1)}>+</button>
                                  <button type="button" aria-label={`Remove ${item.name}`} disabled={loadingAction !== ''} onClick={() => mutateGroupItem(item, 0)}>remove</button>
                                </div>
                              )}
                            </div>
                          )) : <span className="host-group-empty">No dishes yet</span>}
                        </article>
                      ))}
                    </div>
                    <div className="host-group-total"><span>Grand Total</span><strong>{money(groupOrder.grand_total)}</strong></div>

                    {groupPreview && (
                      <div className="host-group-preview">
                        <strong>Verified bill split</strong>
                        {(groupPreview.per_person_bill_splits || groupPreview.splits || []).map((split) => (
                          <div key={split.participant_id}>
                            <span>{split.display_name}</span><b>{money(split.subtotal)}</b>
                          </div>
                        ))}
                        <div className="host-preview-total"><span>Grand Total</span><b>{money(groupPreview.grand_total)}</b></div>
                        {groupPreview.requires_high_value_confirmation && (
                          <label className="group-confirm-check">
                            <input
                              type="checkbox"
                              checked={groupHighValueConfirmed}
                              onChange={(event) => setGroupHighValueConfirmed(event.target.checked)}
                            />
                            I confirm this order over ₹2,000
                          </label>
                        )}
                        <button
                          type="button"
                          className="group-primary-button"
                          disabled={loadingAction !== '' || (groupPreview.requires_high_value_confirmation && !groupHighValueConfirmed)}
                          onClick={confirmGroupCheckout}
                        >
                          {loadingAction === 'group-confirm' ? 'Placing group order…' : 'Confirm & Place Group Order'}
                        </button>
                      </div>
                    )}
                    {groupOrder.status === 'PLACED' ? (
                      <div className="group-inline-note">Order placed · {groupOrder.order?.status || 'PLACED'}</div>
                    ) : (
                      <div className="host-group-actions">
                        <button type="button" disabled={loadingAction !== ''} onClick={changeGroupLock}>
                          {groupOrder.status === 'LOCKED' ? 'Unlock Cart' : 'Lock Cart'}
                        </button>
                        <button type="button" className="host-cancel-group" disabled={loadingAction !== ''} onClick={cancelGroupOrder}>Cancel Group</button>
                        <button type="button" className="group-primary-button" disabled={loadingAction !== ''} onClick={previewGroupCheckout}>
                          {loadingAction === 'group-preview' ? 'Checking split…' : 'Preview & Place Order'}
                        </button>
                      </div>
                    )}
                  </>
                )}
              </section>
            ) : (
              <section className="host-group-start">
                {groupRestoreLoading ? (
                  <div className="group-inline-note">Checking for your active group order…</div>
                ) : !showGroupSetup ? (
                  <button type="button" className="host-start-group-button" onClick={openGroupSetup}>
                    <Users size={15} /> Start Group Order
                  </button>
                ) : (
                  <div className="host-group-setup">
                    <div className="host-group-heading">
                      <div><span className="host-group-eyebrow"><Users size={12} /> SHARE A MEAL</span><h3>Start a group order</h3></div>
                      <button type="button" className="host-setup-close" aria-label="Close setup" onClick={() => setShowGroupSetup(false)}>×</button>
                    </div>
                    {cart.restaurant && cart.items.length > 0 ? (
                      <>
                        <p className="host-setup-restaurant">Ordering from <strong>{cart.restaurant.name}</strong></p>
                        <label className="host-carry-toggle">
                          <input type="checkbox" checked={carryOverCart} onChange={(event) => setCarryOverCart(event.target.checked)} />
                          Carry over my current cart items
                        </label>
                      </>
                    ) : (
                      <label className="host-setup-field">
                        <span>Open restaurants in {profile?.city || 'your city'}</span>
                        <select value={selectedGroupRestaurant} onChange={(event) => setSelectedGroupRestaurant(event.target.value)}>
                          {!groupRestaurants.length && <option value="">No open restaurants found</option>}
                          {groupRestaurants.map((restaurant) => (
                            <option key={restaurant.id} value={restaurant.id}>{restaurant.name} · {restaurant.cuisine}</option>
                          ))}
                        </select>
                      </label>
                    )}
                    <button type="button" className="group-primary-button" disabled={!selectedGroupRestaurant || loadingAction !== ''} onClick={createGroupOrder}>
                      {loadingAction === 'group-create' ? 'Creating invite…' : 'Create & Get Invite Link'}
                    </button>
                  </div>
                )}
              </section>
            )}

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
            {mergedOrders.length ? mergedOrders.map((entry) => {
              if (entry.kind === 'cancelled-group') {
                const group = entry.group
                const items = group.splits.flatMap((split) => (
                  split.items.map((item) => ({
                    key: `${split.display_name}-${item.dish_id}`,
                    summary: `${split.display_name}: ${item.quantity} × ${item.name}`,
                  }))
                ))
                return (
                  <article className="past-order-card cancelled-group-card" key={`group-${group.share_code}`}>
                    <div className="past-order-heading">
                      <div>
                        <span className="group-order-badge"><Users size={11} /> Group Order</span>
                        <strong>{group.participant_count} participants</strong>
                      </div>
                      <span className="order-status status-cancelled">CANCELLED</span>
                    </div>
                    <p className="past-restaurant-name">{group.restaurant_name}</p>
                    <div className="past-order-items">
                      {items.length
                        ? items.map((item) => <span key={item.key}>{item.summary}</span>)
                        : <span>No dishes were added</span>}
                    </div>
                    <div className="past-order-bottom">
                      <span>{money(group.grand_total)}</span>
                      <span><Clock3 size={12} />{timestamp(group.created_at)}</span>
                    </div>
                    <p className="group-cancel-note">{group.cancel_reason || 'Cancelled by host'}</p>
                  </article>
                )
              }

              const { order, group } = entry
              return (
                <article className="past-order-card" key={order.id}>
                  <div className="past-order-heading">
                    <div>
                      {group && (
                        <span className="group-order-badge"><Users size={11} /> Group Order</span>
                      )}
                      <span className="past-order-label">ORDER</span>
                      <strong>#{order.id.slice(0, 8)}</strong>
                    </div>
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
                  {group && (
                    <div className="group-order-participant-count">
                      {group.participant_count} {group.participant_count === 1 ? 'participant' : 'participants'}
                    </div>
                  )}
                  <p className="past-restaurant-name">
                    {group?.restaurant_name || restaurantNames[order.restaurant_id] || `Restaurant ${order.restaurant_id}`}
                  </p>
                  <div className="past-order-items">
                    {order.items.map((item) => <span key={item.dish_id}>{item.quantity} × {item.name}</span>)}
                  </div>
                  {group && (
                    <div className="group-order-splits">
                      {group.splits.map((split) => (
                        <div key={split.display_name}>
                          <span>{split.display_name}{split.is_host ? ' · Host' : ''}</span>
                          <strong>{money(split.subtotal)}</strong>
                        </div>
                      ))}
                    </div>
                  )}
                  <div className="past-order-bottom">
                    <span>{money(order.total_amount)}</span>
                    <span><Clock3 size={12} />{timestamp(order.created_at) || `${order.eta_minutes} min`}</span>
                  </div>
                  {order.status === 'PLACED' && (
                    <button
                      type="button"
                      className="cancel-order-button"
                      disabled={loadingAction !== ''}
                      onClick={() => cancelSoloOrder(order)}
                    >
                      {loadingAction === `cancel-order-${order.id}` ? 'Cancelling…' : 'Cancel order'}
                    </button>
                  )}
                </article>
              )
            }) : (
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
