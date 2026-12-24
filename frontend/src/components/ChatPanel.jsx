import { useEffect, useRef, useState } from 'react'
import {
  ArrowUp,
  CheckCircle2,
  ChevronDown,
  ChevronUp,
  CircleHelp,
  Clock3,
  Plus,
  Sparkles,
  Utensils,
  X,
  XCircle,
} from 'lucide-react'
import './ChatPanel.css'

function formattedText(text) {
  return text.split(/(\*\*[^*]+\*\*)/g).map((part, index) => {
    if (part.startsWith('**') && part.endsWith('**')) {
      return <strong key={index}>{part.slice(2, -2)}</strong>
    }
    return part
  })
}

function MessageContent({ content }) {
  const lines = content.split('\n')
  return (
    <div className="message-content">
      {lines.map((line, index) => {
        const isListItem = /^\s*([-*•]|\d+[.)])\s+/.test(line)
        const cleanLine = isListItem ? line.replace(/^\s*([-*•]|\d+[.)])\s+/, '') : line
        if (!cleanLine.trim()) return <div className="message-line-gap" key={index} />
        return isListItem
          ? <div className="message-list-line" key={index}><span className="message-list-dot" />{formattedText(cleanLine)}</div>
          : <p key={index}>{formattedText(cleanLine)}</p>
      })}
    </div>
  )
}

function timeLabel(value) {
  if (!value) return 'Just now'
  const date = new Date(value)
  return Number.isNaN(date.getTime())
    ? 'Just now'
    : date.toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' })
}

function ChatPanel({ profile, messages, onSend, isTyping, onOpenCart, cartCount }) {
  const [draft, setDraft] = useState('')
  const [expandedActivity, setExpandedActivity] = useState({})
  const listRef = useRef(null)
  const dietLabel = profile.diet === 'nonveg' ? 'non-veg' : profile.diet

  useEffect(() => {
    if (listRef.current) {
      listRef.current.scrollTop = listRef.current.scrollHeight
    }
  }, [messages, isTyping])

  function submit(event) {
    event.preventDefault()
    const message = draft.trim()
    if (!message || isTyping) return
    setDraft('')
    onSend(message)
  }

  function promptForUser(prompt) {
    setDraft('')
    onSend(prompt)
  }

  const prompts = [
    { icon: '🍽️', text: `Find me a great ${dietLabel} meal` },
    { icon: '🍰', text: `Suggest a dessert under ₹${profile.budget || 500}` },
    { icon: '🛡️', text: 'Find something safe for my allergens' },
    { icon: '📍', text: `What restaurants are open in ${profile.city}?` },
  ]

  return (
    <section className="chat-panel">
      <div className="chat-panel-heading">
        <div className="chat-heading-copy">
          <div className="chat-heading-icon"><Sparkles size={18} /></div>
          <div>
            <div className="chat-title-line"><h1>Chat with Genie</h1><span className="online-indicator"><i /> Here to help</span></div>
            <p>Your personal guide to a really good meal.</p>
          </div>
        </div>
        <div className="chat-heading-actions">
          <span className="chat-encryption"><span />Diet & allergen aware</span>
          <button type="button" className="mobile-cart-button" onClick={onOpenCart}>
            Cart <span>{cartCount}</span>
          </button>
        </div>
      </div>

      <div className={`conversation ${messages.length ? 'has-messages' : ''}`} ref={listRef}>
        {messages.length === 0 && (
          <div className="welcome-state">
            <div className="welcome-illustration">
              <span className="welcome-sparkle sparkle-top"><Sparkles size={18} /></span>
              <span className="welcome-bowl">🍲</span>
              <span className="welcome-sparkle sparkle-side"><Sparkles size={13} /></span>
            </div>
            <div className="welcome-eyebrow"><span /> YOUR TABLE IS READY</div>
            <h2>Hey {profile.name?.split(' ')[0] || 'there'},<br />what sounds <span>delicious?</span></h2>
            <p>Tell me what you’re craving. I’ll find a great match in {profile.city} that respects your {dietLabel} preferences.</p>
            <div className="starter-prompts">
              {prompts.map((prompt) => (
                <button key={prompt.text} type="button" onClick={() => promptForUser(prompt.text)}>
                  <span>{prompt.icon}</span>{prompt.text}<ArrowUp size={13} />
                </button>
              ))}
            </div>
            <div className="welcome-trust"><ShieldHint /> Your diet and allergen preferences are always checked.</div>
          </div>
        )}

        {messages.map((message, index) => (
          <article className={`chat-message ${message.role === 'user' ? 'user-message' : 'genie-message'}`} key={message.id || `${message.role}-${index}`}>
            {message.role !== 'user' && <div className="genie-avatar"><Sparkles size={14} /></div>}
            <div className="chat-message-body">
              <div className="chat-bubble">
                <MessageContent content={message.content} />
              </div>
              {message.role !== 'user' && message.tool_calls?.length > 0 && (
                <div className="activity-wrap">
                  <button
                    type="button"
                    className="activity-toggle"
                    aria-expanded={Boolean(expandedActivity[message.id || index])}
                    onClick={() => setExpandedActivity((current) => ({ ...current, [message.id || index]: !current[message.id || index] }))}
                  >
                    <span className="activity-pulse" /><span>Genie activity</span><span className="activity-count">{message.tool_calls.length}</span>
                    {expandedActivity[message.id || index] ? <ChevronUp size={13} /> : <ChevronDown size={13} />}
                  </button>
                  {expandedActivity[message.id || index] && (
                    <div className="activity-list">
                      {message.tool_calls.map((call, callIndex) => (
                        <div className="activity-tool" key={`${call.name}-${callIndex}`}>
                          <span className="activity-tool-icon"><Utensils size={12} /></span>
                          <code>{call.name}</code>
                          <span className={`activity-result ${call.ok ? 'success' : 'failed'}`}>
                            {call.ok ? <CheckCircle2 size={12} /> : <XCircle size={12} />}
                            {call.ok ? 'Done' : 'Issue'}
                          </span>
                        </div>
                      ))}
                    </div>
                  )}
                </div>
              )}
              <div className="message-timestamp"><Clock3 size={11} />{timeLabel(message.created_at)}</div>
            </div>
          </article>
        ))}

        {isTyping && (
          <div className="chat-message genie-message typing-message">
            <div className="genie-avatar"><Sparkles size={14} /></div>
            <div className="typing-bubble"><span className="typing-dots"><i /><i /><i /></span><span>Genie is checking menus…</span></div>
          </div>
        )}
      </div>

      <div className="chat-compose-area">
        <form className="chat-compose" onSubmit={submit}>
          <button type="button" className="compose-add-button" aria-label="Start a fresh thought" onClick={() => setDraft('')}>
            {draft ? <X size={16} /> : <Plus size={17} />}
          </button>
          <input
            value={draft}
            onChange={(event) => setDraft(event.target.value)}
            placeholder="Ask Genie for a meal, a craving, anything…"
            aria-label="Message Genie"
            disabled={isTyping}
          />
          <button type="submit" className="compose-send-button" aria-label="Send message" disabled={!draft.trim() || isTyping}>
            <ArrowUp size={18} />
          </button>
        </form>
        <div className="compose-footer"><span><Sparkles size={12} /> Genie may occasionally get things wrong. Always check your order.</span><span><CircleHelp size={12} /> Your choices are yours</span></div>
      </div>
    </section>
  )
}

function ShieldHint() {
  return <span className="shield-hint-icon"><span /> SAFE BY DESIGN</span>
}

export default ChatPanel
