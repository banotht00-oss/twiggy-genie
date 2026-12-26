import { Component } from 'react'

class ErrorBoundary extends Component {
  // catch rendering failures and present a reload fallback
  state = { hasError: false }

  // mark the boundary as failed when a child throws
  static getDerivedStateFromError() {
    return { hasError: true }
  }

  // report unexpected rendering failures to the console
  componentDidCatch(error, info) {
    console.error('Twiggy Genie encountered a rendering error:', error, info)
  }

  render() {
    if (this.state.hasError) {
      return (
        <main
          role="alert"
          style={{
            minHeight: '100vh',
            display: 'grid',
            placeItems: 'center',
            padding: '24px',
            color: '#1c1917',
            background: '#faf8f5',
            textAlign: 'center',
          }}
        >
          <div>
            <h1>Something went wrong</h1>
            <p>Genie hit an unexpected error. Reload the page to try again.</p>
            <button type="button" onClick={() => window.location.reload()}>
              Reload
            </button>
          </div>
        </main>
      )
    }

    return this.props.children
  }
}

export default ErrorBoundary
// Render fallback UI when a React component throws unexpectedly
