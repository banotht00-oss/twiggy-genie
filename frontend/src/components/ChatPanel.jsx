import { useCallback, useEffect, useRef, useState } from 'react'
import {
  ArrowUp,
  CheckCircle2,
  ChevronDown,
  ChevronUp,
  CircleHelp,
  Clock3,
  Mic,
  Plus,
  Sparkles,
  Square,
  Utensils,
  Volume2,
  VolumeX,
  X,
  XCircle,
} from 'lucide-react'
import { scriptLanguage, speakText } from '../speech'
import './ChatPanel.css'

// convert a voice recording to base64
function blobToBase64(blob) {
  return new Promise((resolve, reject) => {
    const reader = new FileReader()
    reader.onload = () => {
      const dataUrl = typeof reader.result === 'string' ? reader.result : ''
      resolve(dataUrl.slice(dataUrl.indexOf(',') + 1))
    }
    reader.onerror = () => reject(new Error('Could not read the recording. Please try again.'))
    reader.readAsDataURL(blob)
  })
}

// clean and play an assistant message
function speakMessage(message, onStart, onEnd) {
  const spokenText = message.content
    .replace(/[*#`]/g, '')
    .replace(/₹/g, ' rupees ')
    .replace(/\s+/g, ' ')
    .trim()
  return speakText(
    spokenText,
    message.speech_lang || scriptLanguage(message.content) || 'en-IN',
    { onStart, onEnd },
  )
}

// format bold text fragments in chat
function formattedText(text) {
  return text.split(/(\*\*[^*]+\*\*)/g).map((part, index) => {
    if (part.startsWith('**') && part.endsWith('**')) {
      return <strong key={index}>{part.slice(2, -2)}</strong>
    }
    return part
  })
}

// render chat paragraphs and list items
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

// format chat timestamps
function timeLabel(value) {
  if (!value) return 'Just now'
  const date = new Date(value)
  return Number.isNaN(date.getTime())
    ? 'Just now'
    : date.toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' })
}

// manage text, voice chat, and speech playback
function ChatPanel({
  profile,
  messages,
  onSend,
  onSendVoice,
  isTyping,
  onOpenCart,
  cartCount,
}) {
  const [draft, setDraft] = useState('')
  const [expandedActivity, setExpandedActivity] = useState({})
  const [recording, setRecording] = useState(false)
  const [elapsedSeconds, setElapsedSeconds] = useState(0)
  const [voiceError, setVoiceError] = useState('')
  const [autoSpeak, setAutoSpeak] = useState(false)
  const [speakingMessageId, setSpeakingMessageId] = useState(null)
  const listRef = useRef(null)
  const recorderRef = useRef(null)
  const streamRef = useRef(null)
  const recordingSessionRef = useRef(0)
  const recordingStartRef = useRef(0)
  const timerRef = useRef(null)
  const previousMessageCountRef = useRef(messages.length)
  const dietLabel = profile.diet === 'nonveg' ? 'non-veg' : profile.diet

  const clearRecordingTimer = useCallback(() => {
    const timer = timerRef.current
    if (timer !== null) {
      window.clearInterval(timer)
      timerRef.current = null
    }
  }, [])

  // keep the latest chat message visible
  useEffect(() => {
    if (listRef.current) {
      listRef.current.scrollTop = listRef.current.scrollHeight
    }
  }, [messages, isTyping])

  // auto-speak new assistant messages
  useEffect(() => {
    const newMessagesArrived = messages.length > previousMessageCountRef.current
    previousMessageCountRef.current = messages.length
    const latestMessage = messages[messages.length - 1]
    if (newMessagesArrived && autoSpeak && latestMessage?.role === 'assistant') {
      const messageId = latestMessage.id || messages.length - 1
      window.speechSynthesis?.cancel()
      speakMessage(
        latestMessage,
        () => setSpeakingMessageId(messageId),
        () => setSpeakingMessageId(null),
      )
    }
  }, [autoSpeak, messages])

  // stop recording and clear timers on cleanup
  useEffect(() => () => {
    recordingSessionRef.current += 1
    clearRecordingTimer()
    const recorder = recorderRef.current
    if (recorder) {
      recorder.onstop = null
      recorder.onerror = null
      if (recorder.state !== 'inactive') recorder.stop()
    }
    const stream = streamRef.current
    if (stream) stream.getTracks().forEach((track) => track.stop())
    streamRef.current = null
    recorderRef.current = null
    window.speechSynthesis?.cancel()
  }, [clearRecordingTimer])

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

  function stopRecording() {
    const recorder = recorderRef.current
    if (recorder && recorder.state !== 'inactive') {
      recorder.stop()
      return
    }
    clearRecordingTimer()
    streamRef.current?.getTracks().forEach((track) => track.stop())
    streamRef.current = null
    recorderRef.current = null
    setRecording(false)
  }

  async function startRecording() {
    setVoiceError('')
    if (!navigator.mediaDevices?.getUserMedia || typeof MediaRecorder === 'undefined') {
      setVoiceError('Voice recording is not supported in this browser.')
      return
    }

    window.speechSynthesis?.cancel()
    setSpeakingMessageId(null)
    const session = ++recordingSessionRef.current
    try {
      const stream = await navigator.mediaDevices.getUserMedia({ audio: true })
      if (session !== recordingSessionRef.current) {
        stream.getTracks().forEach((track) => track.stop())
        return
      }
      streamRef.current = stream
      const preferredTypes = [
        'audio/webm;codecs=opus',
        'audio/webm',
        'audio/ogg',
        'audio/mp4',
      ]
      const mimeType = preferredTypes.find((type) => MediaRecorder.isTypeSupported(type))
      const recorder = mimeType
        ? new MediaRecorder(stream, { mimeType })
        : new MediaRecorder(stream)
      const chunks = []
      recorderRef.current = recorder
      recorder.ondataavailable = (event) => {
        if (event.data.size > 0) chunks.push(event.data)
      }
      recorder.onerror = () => {
        if (session === recordingSessionRef.current) clearRecordingTimer()
        recorder.onstop = null
        stream.getTracks().forEach((track) => track.stop())
        if (streamRef.current === stream) streamRef.current = null
        if (recorderRef.current === recorder) recorderRef.current = null
        if (session !== recordingSessionRef.current) return
        setRecording(false)
        setVoiceError('Recording stopped unexpectedly. Please try again.')
      }
      recorder.onstop = async () => {
        if (session === recordingSessionRef.current) clearRecordingTimer()
        stream.getTracks().forEach((track) => track.stop())
        const isCurrentRecorder = recorderRef.current === recorder
        if (streamRef.current === stream) streamRef.current = null
        if (isCurrentRecorder) recorderRef.current = null
        if (isCurrentRecorder && session === recordingSessionRef.current) {
          setRecording(false)
        }
        const blob = new Blob(chunks, { type: recorder.mimeType || mimeType })
        if (!blob.size) {
          if (session === recordingSessionRef.current) {
            setVoiceError('No audio was recorded. Please try again.')
          }
          return
        }
        try {
          const audioBase64 = await blobToBase64(blob)
          if (session !== recordingSessionRef.current) return
          setAutoSpeak(true)
          await onSendVoice(audioBase64, blob.type || recorder.mimeType || 'audio/webm')
        } catch (error) {
          if (session === recordingSessionRef.current) {
            setVoiceError(error.message || 'Could not send the recording. Please try again.')
          }
        }
      }
      recorder.start()
      recordingStartRef.current = Date.now()
      setElapsedSeconds(0)
      setRecording(true)
      timerRef.current = window.setInterval(() => {
        setElapsedSeconds(Math.floor((Date.now() - recordingStartRef.current) / 1000))
      }, 250)
    } catch (error) {
      if (session !== recordingSessionRef.current) return
      streamRef.current?.getTracks().forEach((track) => track.stop())
      streamRef.current = null
      const message = error.name === 'NotAllowedError' || error.name === 'SecurityError'
        ? 'Microphone access was denied. Allow microphone access and try again.'
        : 'Could not start the microphone. Please try again.'
      setVoiceError(message)
    }
  }

  function toggleRecording() {
    if (recording) {
      stopRecording()
    } else {
      startRecording()
    }
  }

  function toggleSpeech(message, messageId) {
    if (!('speechSynthesis' in window)) {
      setVoiceError('Spoken replies are not supported in this browser.')
      return
    }
    if (speakingMessageId === messageId) {
      window.speechSynthesis.cancel()
      setSpeakingMessageId(null)
      return
    }
    window.speechSynthesis.cancel()
    setSpeakingMessageId(null)
    speakMessage(
      message,
      () => setSpeakingMessageId(messageId),
      () => setSpeakingMessageId(null),
    )
  }

  function toggleAutoSpeak() {
    setAutoSpeak((current) => {
      if (current) {
        window.speechSynthesis?.cancel()
        setSpeakingMessageId(null)
      }
      return !current
    })
  }

  const elapsedLabel = `${Math.floor(elapsedSeconds / 60)}:${String(elapsedSeconds % 60).padStart(2, '0')}`

  const prompts = [
    { icon: '🍽️', text: `Find me a great ${dietLabel} meal` },
    {
      icon: '🍰',
      text: profile.budget == null
        ? 'Suggest a dessert'
        : `Suggest a dessert under ₹${profile.budget}`,
    },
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
          <button
            type="button"
            className={`auto-speak-toggle ${autoSpeak ? 'is-enabled' : ''}`}
            aria-pressed={autoSpeak}
            onClick={toggleAutoSpeak}
          >
            {autoSpeak ? <Volume2 size={14} /> : <VolumeX size={14} />}
            <span>Auto-speak replies</span>
          </button>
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
                {message.is_voice && <span className="voice-message-badge"><Mic size={11} /> Voice</span>}
                {message.role !== 'user' && (
                  <button
                    type="button"
                    className="message-speak-button"
                    aria-label={speakingMessageId === (message.id || index) ? 'Stop speaking' : 'Speak reply'}
                    title={speakingMessageId === (message.id || index) ? 'Stop speaking' : 'Speak reply'}
                    onClick={() => toggleSpeech(message, message.id || index)}
                  >
                    {speakingMessageId === (message.id || index)
                      ? <VolumeX size={14} />
                      : <Volume2 size={14} />}
                  </button>
                )}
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
        {recording && (
          <div className="recording-status" role="status">
            <span className="recording-indicator"><Mic size={14} /></span>
            <span>Recording</span>
            <time>{elapsedLabel}</time>
            <button type="button" onClick={stopRecording}><Square size={12} /> Stop</button>
          </div>
        )}
        <form className="chat-compose" onSubmit={submit}>
          <button type="button" className="compose-add-button" aria-label="Start a fresh thought" onClick={() => setDraft('')}>
            {draft ? <X size={16} /> : <Plus size={17} />}
          </button>
          <input
            value={draft}
            onChange={(event) => setDraft(event.target.value)}
            placeholder="Ask Genie for a meal, a craving, anything…"
            aria-label="Message Genie"
            disabled={isTyping || recording}
          />
          <button
            type="button"
            className={`compose-mic-button ${recording ? 'is-recording' : ''}`}
            aria-label={recording ? 'Stop recording' : 'Start voice message'}
            title={recording ? 'Stop recording' : 'Start voice message'}
            onClick={toggleRecording}
            disabled={isTyping}
          >
            {recording ? <Square size={15} /> : <Mic size={17} />}
          </button>
          <button type="submit" className="compose-send-button" aria-label="Send message" disabled={!draft.trim() || isTyping}>
            <ArrowUp size={18} />
          </button>
        </form>
        {voiceError && <p className="voice-error" role="status">{voiceError}</p>}
        <div className="compose-footer"><span><Sparkles size={12} /> Genie may occasionally get things wrong. Always check your order.</span><span><CircleHelp size={12} /> Your choices are yours</span></div>
      </div>
    </section>
  )
}

function ShieldHint() {
  return <span className="shield-hint-icon"><span /> SAFE BY DESIGN</span>
}

export default ChatPanel
