const API_ROOT = '/api'

async function request(path, options = {}) {
  const token = window.localStorage.getItem('twiggy_token')
  const headers = new Headers(options.headers || {})

  if (token) {
    headers.set('Authorization', `Bearer ${token}`)
  }
  if (options.body !== undefined) {
    headers.set('Content-Type', 'application/json')
  }

  const response = await fetch(`${API_ROOT}${path}`, {
    ...options,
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

function jsonRequest(method, body) {
  return {
    method,
    body: JSON.stringify(body),
  }
}

export const api = {
  signup: (payload) => request('/auth/signup', jsonRequest('POST', payload)),
  login: (payload) => request('/auth/login', jsonRequest('POST', payload)),
  getCurrentUser: () => request('/auth/me'),
  updateProfile: (payload) => request('/auth/profile', jsonRequest('PUT', payload)),
  chat: (message) => request('/chat', jsonRequest('POST', { message })),
  getChatHistory: () => request('/chat/history'),
  getCart: () => request('/cart'),
  getRestaurantMenu: (restaurantId) =>
    request(`/restaurants/${encodeURIComponent(restaurantId)}/menu`),
  addCartItem: (dish_id, quantity = 1, clear_existing = false) =>
    request('/cart/items', jsonRequest('POST', { dish_id, quantity, clear_existing })),
  clearCart: () => request('/cart', { method: 'DELETE' }),
  previewOrder: () => request('/orders/preview', { method: 'POST' }),
  placeOrder: (confirmation_id, confirm_high_value = false) =>
    request('/orders', jsonRequest('POST', { confirmation_id, confirm_high_value })),
  getOrders: () => request('/orders'),
}
