const API_ROOT = `${(import.meta.env.VITE_API_URL || 'http://localhost:8000').replace(/\/+$/, '')}/api`

// Send an API request with stored bearer auth and JSON handling
async function request(path, options = {}) {
  const { skipStoredToken = false, ...fetchOptions } = options
  const token = window.localStorage.getItem('twiggy_token')
  const headers = new Headers(fetchOptions.headers || {})

  if (token && !skipStoredToken && !headers.has('Authorization')) {
    headers.set('Authorization', `Bearer ${token}`)
  }
  if (fetchOptions.body !== undefined) {
    headers.set('Content-Type', 'application/json')
  }

  const response = await fetch(`${API_ROOT}${path}`, {
    ...fetchOptions,
    headers,
  })
  const contentType = response.headers.get('content-type') || ''
  const body = contentType.includes('application/json')
    ? await response.json()
    : await response.text()

  if (!response.ok) {
    const detail = typeof body === 'object' && body !== null ? body.detail : body
    const message = Array.isArray(detail)
      ? detail.map((item) => item.msg || String(item)).join(', ')
      : detail
    const error = new Error(message || `Request failed (${response.status})`)
    error.status = response.status
    throw error
  }
  return body
}

// build a JSON fetch request
function jsonRequest(method, body) {
  return {
    method,
    body: JSON.stringify(body),
  }
}

// build host or guest group auth headers
function groupAuthHeaders(auth = {}) {
  const headers = new Headers()
  if (auth.token) headers.set('Authorization', `Bearer ${auth.token}`)
  if (auth.guestToken) headers.set('X-Group-Token', auth.guestToken)
  return headers
}

// build a group API request
function groupRequest(method, payload, auth) {
  return {
    ...jsonRequest(method, payload),
    headers: groupAuthHeaders(auth),
    skipStoredToken: true,
  }
}

export const api = {
  signup: (payload) => request('/auth/signup', jsonRequest('POST', payload)),
  login: (payload) => request('/auth/login', jsonRequest('POST', payload)),
  voiceFillAuthField: (audioBase64, mimeType, fieldName, allowedOptions) =>
    request('/auth/voice-fill', jsonRequest('POST', {
      audio_base64: audioBase64,
      mime_type: mimeType,
      field_name: fieldName,
      allowed_options: allowedOptions,
    })),
  requestPasswordReset: (identifier, channel) =>
    request('/auth/forgot-password', jsonRequest('POST', { identifier, channel })),
  confirmPasswordReset: (identifier, code, newPassword) =>
    request('/auth/reset-password', jsonRequest('POST', {
      identifier,
      code,
      new_password: newPassword,
    })),
  getCurrentUser: () => request('/auth/me'),
  updateProfile: (payload) => request('/auth/profile', jsonRequest('PUT', payload)),
  chat: (message) => request('/chat', jsonRequest('POST', { message })),
  sendVoiceMessage: (audioBase64, mimeType) =>
    request('/chat/voice', jsonRequest('POST', {
      audio_base64: audioBase64,
      mime_type: mimeType,
    })),
  getChatHistory: () => request('/chat/history'),
  getCart: () => request('/cart'),
  getRestaurantMenu: (restaurantId) =>
    request(`/restaurants/${encodeURIComponent(restaurantId)}/menu`),
  getRestaurants: (city) =>
    request(`/restaurants${city ? `?city=${encodeURIComponent(city)}` : ''}`),
  addCartItem: (dish_id, quantity = 1, clear_existing = false) =>
    request('/cart/items', jsonRequest('POST', { dish_id, quantity, clear_existing })),
  clearCart: () => request('/cart', { method: 'DELETE' }),
  previewOrder: () => request('/orders/preview', { method: 'POST' }),
  placeOrder: (confirmation_id, confirm_high_value = false) =>
    request('/orders', jsonRequest('POST', { confirmation_id, confirm_high_value })),
  cancelOrder: (orderId) =>
    request(`/orders/${encodeURIComponent(orderId)}/cancel`, { method: 'POST' }),
  getOrders: () => request('/orders'),
  fetchOrderStatusSpeech: (orderId, chatSample, preferredLang) =>
    request(`/orders/${encodeURIComponent(orderId)}/status-speech`, jsonRequest('POST', {
      chat_sample: chatSample,
      preferred_lang: preferredLang,
    })),
  createGroupOrder: (token, payload) =>
    request('/group-orders', groupRequest('POST', {
      restaurant_id: payload.restaurant_id,
      carry_over_cart: payload.carry_over_cart,
    }, { token })),
  getActiveGroupOrder: (token) =>
    request('/group-orders/active', { headers: groupAuthHeaders({ token }), skipStoredToken: true }),
  getGroupOrderHistory: (token) =>
    request('/group-orders/history', {
      headers: groupAuthHeaders({ token }),
      skipStoredToken: true,
    }),
  getGroupOrder: (shareCode, { token, guestToken } = {}) =>
    request(`/group-orders/${encodeURIComponent(shareCode)}`, {
      headers: groupAuthHeaders({ token, guestToken }),
      skipStoredToken: true,
    }),
  voiceSearchGroupMenu: (shareCode, audioBase64, mimeType, auth = {}) =>
    request(`/group-orders/${encodeURIComponent(shareCode)}/voice-search`, groupRequest('POST', {
      audio_base64: audioBase64,
      mime_type: mimeType,
    }, auth)),
  joinGroupOrder: (shareCode, payload) =>
    request(`/group-orders/${encodeURIComponent(shareCode)}/join`, {
      ...jsonRequest('POST', payload),
      skipStoredToken: true,
    }),
  updateGroupPreferences: (shareCode, payload, auth = {}) =>
    request(`/group-orders/${encodeURIComponent(shareCode)}/preferences`, groupRequest('PATCH', payload, auth)),
  addGroupItem: (shareCode, dishId, quantity, auth = {}) =>
    request(`/group-orders/${encodeURIComponent(shareCode)}/items`, groupRequest('POST', {
      dish_id: dishId,
      quantity,
    }, auth)),
  updateGroupItem: (shareCode, itemId, quantity, auth = {}) =>
    request(`/group-orders/${encodeURIComponent(shareCode)}/items/${encodeURIComponent(itemId)}`, groupRequest('PATCH', {
      quantity,
    }, auth)),
  deleteGroupItem: (shareCode, itemId, auth = {}) =>
    request(`/group-orders/${encodeURIComponent(shareCode)}/items/${encodeURIComponent(itemId)}`, {
      method: 'DELETE',
      headers: groupAuthHeaders(auth),
      skipStoredToken: true,
    }),
  setGroupOrderLock: (shareCode, locked, token) =>
    request(`/group-orders/${encodeURIComponent(shareCode)}/lock`, groupRequest('POST', { locked }, { token })),
  cancelGroupOrder: (shareCode, token, reason = null) =>
    reason === null
      ? request(`/group-orders/${encodeURIComponent(shareCode)}/cancel`, {
        method: 'POST',
        headers: groupAuthHeaders({ token }),
        skipStoredToken: true,
      })
      : request(
        `/group-orders/${encodeURIComponent(shareCode)}/cancel`,
        groupRequest('POST', { reason }, { token }),
      ),
  previewGroupOrder: (shareCode, token) =>
    request(`/group-orders/${encodeURIComponent(shareCode)}/preview`, {
      method: 'POST',
      headers: groupAuthHeaders({ token }),
      skipStoredToken: true,
    }),
  confirmGroupOrder: (shareCode, payload, token) =>
    request(`/group-orders/${encodeURIComponent(shareCode)}/confirm`, groupRequest('POST', payload, { token })),
}
// Shared REST and group-order API helpers for the React frontend
