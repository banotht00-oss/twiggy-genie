import { useEffect, useMemo, useRef, useState } from 'react'
import {
  ArrowLeft,
  Check,
  Clock3,
  Mic,
  Minus,
  Plus,
  Search,
  ShieldAlert,
  ShieldCheck,
  ShoppingBag,
  Square,
  Utensils,
  Users,
  X,
} from 'lucide-react'
import { api } from '../api'
import { ALLERGEN_OPTIONS, DIET_OPTIONS } from '../constants'
import './GroupOrderView.css'

// format shared-cart rupee amounts
function money(value) {
  return `₹${Number(value || 0).toLocaleString('en-IN')}`
}

// convert group voice search audio to base64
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

// clean safety labels in menu reasons
function withoutBlockedPrefix(reason) {
  return typeof reason === 'string' ? reason.replace(/^(?:\s*blocked:\s*)+/i, '') : ''
}

// manage live group cart and checkout
function GroupOrderView({ shareCode, authToken, onBackHome, onGroupOrderPlaced }) {
  const storageKey = `twiggy_group_token_${shareCode}`
  const [guestToken, setGuestToken] = useState(() => {
    if (typeof window === 'undefined') return ''
    return window.localStorage.getItem(storageKey) || ''
  })
  const [group, setGroup] = useState(null)
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState('')
  const [joining, setJoining] = useState(false)
  const [joinForm, setJoinForm] = useState({
    display_name: '',
    diet: 'veg',
    allergens: [],
    personal_budget: '',
  })
  const [search, setSearch] = useState('')
  const [hideUnsafe, setHideUnsafe] = useState(false)
  const [voiceRecording, setVoiceRecording] = useState(false)
  const [voiceBusy, setVoiceBusy] = useState(false)
  const [voiceError, setVoiceError] = useState('')
  const [voiceTranscript, setVoiceTranscript] = useState('')
  const [editingPreferences, setEditingPreferences] = useState(false)
  const [preferences, setPreferences] = useState({ diet: 'veg', allergens: [], personal_budget: '' })
  const [preview, setPreview] = useState(null)
  const [highValueConfirmed, setHighValueConfirmed] = useState(false)
  const [busy, setBusy] = useState('')
  const recorderRef = useRef(null)
  const streamRef = useRef(null)
  const voiceSessionRef = useRef(0)

  const isHost = Boolean(group?.viewer?.is_host)
  const auth = isHost
    ? { token: authToken }
    : { guestToken }
  const viewerParticipant = group?.participants.find(
    (participant) => participant.id === group?.viewer?.participant_id,
  )

  // load the group snapshot and participant preferences
  useEffect(() => {
    let active = true
    setLoading(true)
    api.getGroupOrder(shareCode, { token: authToken, guestToken }).then((snapshot) => {
      if (!active) return
      setGroup(snapshot)
      setError('')
      const participant = snapshot.participants.find(
        (entry) => entry.id === snapshot.viewer.participant_id,
      )
      if (participant) {
        setPreferences({
          diet: participant.diet,
          allergens: participant.allergens || [],
          personal_budget: participant.personal_budget ?? '',
        })
      }
    }).catch((requestError) => {
      if (active) setError(requestError.message)
    }).finally(() => {
      if (active) setLoading(false)
    })
    return () => { active = false }
  }, [authToken, guestToken, shareCode])

  // poll the live group session every four seconds
  useEffect(() => {
    if (!group || group.status === 'CANCELLED') return undefined
    let active = true
    const timer = window.setInterval(() => {
      api.getGroupOrder(shareCode, { token: authToken, guestToken }).then((snapshot) => {
        if (!active) return
        setGroup(snapshot)
        setError('')
      }).catch((requestError) => {
        if (active) setError(`Live refresh failed: ${requestError.message}`)
      })
    }, 4000)
    return () => {
      active = false
      window.clearInterval(timer)
    }
  }, [authToken, guestToken, group?.status, shareCode])

  // stop voice recording on group view cleanup
  useEffect(() => () => {
    voiceSessionRef.current += 1
    const recorder = recorderRef.current
    if (recorder) {
      recorder.onstop = null
      recorder.onerror = null
      if (recorder.state !== 'inactive') recorder.stop()
    }
    recorderRef.current = null
    streamRef.current?.getTracks().forEach((track) => track.stop())
    streamRef.current = null
  }, [])

  const menu = useMemo(() => {
    if (!group) return []
    const terms = search.trim().toLowerCase().split(/\s+/).filter(Boolean)
    return group.menu.filter((dish) => {
      if (hideUnsafe && !dish.safe_for_viewer) return false
      const searchable = [
        dish.name,
        dish.veg_type,
        ...(dish.allergens || []),
      ].join(' ').toLowerCase()
      return terms.every((term) => searchable.includes(term))
    })
  }, [group, hideUnsafe, search])

  const ownShare = viewerParticipant?.subtotal || 0
  const closedForChanges = group && group.status !== 'OPEN'

  function setJoinField(field, value) {
    setJoinForm((current) => ({ ...current, [field]: value }))
  }

  function toggleJoinAllergen(allergen) {
    setJoinForm((current) => ({
      ...current,
      allergens: current.allergens.includes(allergen)
        ? current.allergens.filter((item) => item !== allergen)
        : [...current.allergens, allergen],
    }))
  }

  async function joinRoom(event) {
    event.preventDefault()
    if (joining || group?.status !== 'OPEN') return
    setJoining(true)
    setError('')
    try {
      const result = await api.joinGroupOrder(shareCode, {
        display_name: joinForm.display_name,
        diet: joinForm.diet,
        allergens: joinForm.allergens,
        personal_budget: joinForm.personal_budget === '' ? null : Number(joinForm.personal_budget),
      })
      setGuestToken(result.guest_token)
      try {
        window.localStorage.setItem(storageKey, result.guest_token)
      } catch (storageError) {
        setError(`Joined, but this browser could not save your room token: ${storageError.message}`)
      }
      setGroup(result.session)
      setPreferences({
        diet: result.participant.diet,
        allergens: result.participant.allergens || [],
        personal_budget: result.participant.personal_budget ?? '',
      })
    } catch (requestError) {
      setError(requestError.message)
    } finally {
      setJoining(false)
    }
  }

  async function mutateItem(item, quantity) {
    setBusy(`item-${item.id}`)
    setError('')
    setPreview(null)
    setHighValueConfirmed(false)
    try {
      const snapshot = quantity <= 0
        ? await api.deleteGroupItem(shareCode, item.id, auth)
        : await api.updateGroupItem(shareCode, item.id, quantity, auth)
      setGroup(snapshot)
    } catch (requestError) {
      setError(requestError.message)
    } finally {
      setBusy('')
    }
  }

  async function addDish(dish) {
    setBusy(`dish-${dish.id}`)
    setError('')
    setPreview(null)
    setHighValueConfirmed(false)
    try {
      setGroup(await api.addGroupItem(shareCode, dish.id, 1, auth))
    } catch (requestError) {
      setError(requestError.message)
    } finally {
      setBusy('')
    }
  }

  async function savePreferences(event) {
    event.preventDefault()
    setBusy('preferences')
    setError('')
    try {
      setGroup(await api.updateGroupPreferences(shareCode, {
        diet: preferences.diet,
        allergens: preferences.allergens,
        personal_budget: preferences.personal_budget === '' ? null : Number(preferences.personal_budget),
      }, auth))
      setEditingPreferences(false)
    } catch (requestError) {
      setError(requestError.message)
    } finally {
      setBusy('')
    }
  }

  async function toggleLock() {
    setBusy('lock')
    setError('')
    try {
      setGroup(await api.setGroupOrderLock(shareCode, group.status !== 'LOCKED', authToken))
      setPreview(null)
    } catch (requestError) {
      setError(requestError.message)
    } finally {
      setBusy('')
    }
  }

  async function previewOrder() {
    setBusy('preview')
    setError('')
    try {
      setPreview(await api.previewGroupOrder(shareCode, authToken))
      setHighValueConfirmed(false)
    } catch (requestError) {
      setError(requestError.message)
    } finally {
      setBusy('')
    }
  }

  async function confirmOrder() {
    if (!preview || (preview.requires_high_value_confirmation && !highValueConfirmed)) return
    setBusy('confirm')
    setError('')
    try {
      const result = await api.confirmGroupOrder(shareCode, {
        confirmation_id: preview.confirmation_id,
        confirm_high_value: highValueConfirmed,
      }, authToken)
      const snapshot = await api.getGroupOrder(shareCode, { token: authToken })
      setGroup(snapshot)
      setPreview(null)
      await onGroupOrderPlaced?.(result.order)
    } catch (requestError) {
      setError(requestError.message)
      setPreview(null)
    } finally {
      setBusy('')
    }
  }

  function togglePreferenceAllergen(allergen) {
    setPreferences((current) => ({
      ...current,
      allergens: current.allergens.includes(allergen)
        ? current.allergens.filter((item) => item !== allergen)
        : [...current.allergens, allergen],
    }))
  }

  function stopVoiceRecording() {
    const recorder = recorderRef.current
    if (recorder && recorder.state !== 'inactive') {
      recorder.stop()
      return
    }
    streamRef.current?.getTracks().forEach((track) => track.stop())
    streamRef.current = null
    recorderRef.current = null
    setVoiceRecording(false)
  }

  async function startVoiceRecording() {
    setVoiceError('')
    setVoiceTranscript('')
    if (!navigator.mediaDevices?.getUserMedia || typeof MediaRecorder === 'undefined') {
      setVoiceError('Voice search is not supported in this browser.')
      return
    }

    const session = ++voiceSessionRef.current
    try {
      const stream = await navigator.mediaDevices.getUserMedia({ audio: true })
      if (session !== voiceSessionRef.current) {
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
        recorder.onstop = null
        stream.getTracks().forEach((track) => track.stop())
        if (streamRef.current === stream) streamRef.current = null
        if (recorderRef.current === recorder) recorderRef.current = null
        if (session === voiceSessionRef.current) {
          setVoiceRecording(false)
          setVoiceBusy(false)
          setVoiceError('Recording stopped unexpectedly. Please try again.')
        }
      }
      recorder.onstop = async () => {
        stream.getTracks().forEach((track) => track.stop())
        if (streamRef.current === stream) streamRef.current = null
        if (recorderRef.current === recorder) recorderRef.current = null
        if (session !== voiceSessionRef.current) return
        setVoiceRecording(false)
        const blob = new Blob(chunks, { type: recorder.mimeType || mimeType })
        if (!blob.size) {
          setVoiceError('No audio was recorded. Please try again.')
          return
        }

        setVoiceBusy(true)
        try {
          const audioBase64 = await blobToBase64(blob)
          if (session !== voiceSessionRef.current) return
          const result = await api.voiceSearchGroupMenu(
            shareCode,
            audioBase64,
            blob.type || recorder.mimeType || 'audio/webm',
            auth,
          )
          if (session !== voiceSessionRef.current) return
          setSearch(result.search_query || '')
          setVoiceTranscript(result.transcript)
        } catch (requestError) {
          if (session === voiceSessionRef.current) {
            setVoiceError(requestError.message || 'Voice search failed. Please try again.')
          }
        } finally {
          if (session === voiceSessionRef.current) setVoiceBusy(false)
        }
      }
      recorder.start()
      setVoiceRecording(true)
    } catch (requestError) {
      if (session !== voiceSessionRef.current) return
      streamRef.current?.getTracks().forEach((track) => track.stop())
      streamRef.current = null
      recorderRef.current = null
      setVoiceRecording(false)
      setVoiceBusy(false)
      const denied = requestError.name === 'NotAllowedError' || requestError.name === 'SecurityError'
      setVoiceError(denied
        ? 'Microphone access was denied. Allow microphone access and try again.'
        : 'Could not start the microphone. Please try again.')
    }
  }

  function toggleVoiceRecording() {
    if (voiceRecording) {
      stopVoiceRecording()
    } else if (!voiceBusy) {
      startVoiceRecording()
    }
  }

  function clearVoiceSearch() {
    setSearch('')
    setVoiceTranscript('')
    setVoiceError('')
  }

  if (loading) {
    return <main className="group-page-loading"><span>Opening your shared table…</span></main>
  }

  if (!group) {
    return (
      <main className="group-page">
        <div className="group-page-error">
          <ShieldAlert size={25} />
          <h1>This invite link is unavailable</h1>
          <p>{error || 'The group order could not be loaded.'}</p>
          <button type="button" onClick={onBackHome}><ArrowLeft size={15} /> Back to Genie</button>
        </div>
      </main>
    )
  }

  if (!isHost && !guestToken) {
    return (
      <main className="group-page">
        <header className="group-join-header">
          <a className="group-brand" href="/">Twiggy Genie<span>✦</span></a>
          <span className={`room-status status-${group.status.toLowerCase()}`}>{group.status}</span>
        </header>
        <section className="group-join-card">
          <div className="group-join-icon"><Users size={22} /></div>
          <span className="group-kicker">YOU’RE INVITED TO ORDER TOGETHER</span>
          <h1>{group.restaurant.name}</h1>
          <p className="group-restaurant-meta">{group.restaurant.city} · {group.restaurant.eta_mins} min ETA</p>
          {error && <div className="group-alert" role="alert">{error}</div>}
          {group.status !== 'OPEN' ? (
            <div className="group-closed-message">
              <strong>This group is {group.status.toLowerCase().replaceAll('_', ' ')}.</strong>
              <span>{group.status === 'LOCKED' ? 'The host has locked the cart, so new participants cannot join.' : 'This room is no longer accepting participants.'}</span>
            </div>
          ) : (
            <form className="group-join-form" onSubmit={joinRoom}>
              <label>
                <span>Your Name</span>
                <input
                  required
                  maxLength="80"
                  value={joinForm.display_name}
                  onChange={(event) => setJoinField('display_name', event.target.value)}
                  placeholder="What should we call you?"
                />
              </label>
              <label>
                <span>Diet</span>
                <select value={joinForm.diet} onChange={(event) => setJoinField('diet', event.target.value)}>
                  {DIET_OPTIONS.map((diet) => <option key={diet.value} value={diet.value}>{diet.label}</option>)}
                </select>
              </label>
              <fieldset className="group-allergen-field">
                <legend>Allergens to avoid</legend>
                <div className="group-allergen-chips">
                  {ALLERGEN_OPTIONS.map((allergen) => (
                    <button
                      key={allergen}
                      type="button"
                      aria-pressed={joinForm.allergens.includes(allergen)}
                      className={joinForm.allergens.includes(allergen) ? 'selected' : ''}
                      onClick={() => toggleJoinAllergen(allergen)}
                    >
                      {joinForm.allergens.includes(allergen) && <Check size={11} />}{allergen}
                    </button>
                  ))}
                </div>
              </fieldset>
              <label>
                <span>Personal Budget <small>₹ · optional</small></span>
                <input
                  type="number"
                  min="0"
                  value={joinForm.personal_budget}
                  onChange={(event) => setJoinField('personal_budget', event.target.value)}
                  placeholder="No personal cap"
                />
              </label>
              <button className="group-join-submit" type="submit" disabled={joining}>
                {joining ? 'Joining the table…' : 'Join Group Order'} <span>→</span>
              </button>
            </form>
          )}
          <div className="group-safety-foot"><ShieldCheck size={14} /> Your food guardrails stay active throughout this order.</div>
        </section>
      </main>
    )
  }

  if (group.status === 'PLACED') {
    return (
      <main className="group-page">
        <header className="group-room-header">
          <a className="group-brand" href="/">Twiggy Genie<span>✦</span></a>
          <span className="room-status status-placed">ORDER PLACED</span>
        </header>
        <section className="group-tracker-card">
          <div className="group-tracker-confetti">✦</div>
          <div className="group-join-icon success"><Check size={24} /></div>
          <span className="group-kicker">THE TABLE IS SET</span>
          <h1>Your group order is on its way!</h1>
          <div className="tracker-order-info">
            <span>Order <strong>#{group.order?.id?.slice(0, 8) || '—'}</strong></span>
            <span className={`room-status status-${(group.order?.status || 'PLACED').toLowerCase()}`}>{(group.order?.status || 'PLACED').replaceAll('_', ' ')}</span>
            <span><Clock3 size={14} /> About {group.order?.eta_mins || group.restaurant.eta_mins} min</span>
          </div>
          <div className="tracker-splits">
            <h2>Everyone’s share</h2>
            {group.participants.map((participant) => (
              <div key={participant.id} className={participant.id === group.viewer.participant_id ? 'your-split' : ''}>
                <span>{participant.display_name}{participant.is_host ? ' · Host' : ''}</span>
                <strong>{money(participant.subtotal)}</strong>
              </div>
            ))}
            <div className="tracker-grand-total"><span>Group total</span><strong>{money(group.grand_total)}</strong></div>
          </div>
          <div className="your-share-callout">Your share to pay host: <strong>{money(ownShare)}</strong></div>
          {error && <div className="group-alert" role="alert">{error}</div>}
        </section>
      </main>
    )
  }

  return (
    <main className="group-page group-room-page">
      <header className="group-room-header">
        <a className="group-brand" href="/">Twiggy Genie<span>✦</span></a>
        <div className="group-header-restaurant">
          <strong>{group.restaurant.name}</strong>
          <span>{group.restaurant.city} · {group.restaurant.eta_mins} min</span>
        </div>
        <span className={`room-status status-${group.status.toLowerCase()}`}>{group.status}</span>
        {isHost && authToken && <button type="button" className="back-genie-link" onClick={onBackHome}><ArrowLeft size={14} /> Back to Genie</button>}
      </header>

      <section className="group-shield-bar">
        <div className="group-shield-icon"><ShieldCheck size={17} /></div>
        <div className="group-shield-copy">
          <strong>Your Safety Shield</strong>
          <div className="group-tags">
            <span>{viewerParticipant?.diet || 'diet not set'}</span>
            {(viewerParticipant?.allergens || []).map((allergen) => <span key={allergen}>{allergen}</span>)}
            {viewerParticipant?.personal_budget !== null && viewerParticipant?.personal_budget !== undefined && (
              <span>Budget {money(viewerParticipant.personal_budget)}</span>
            )}
          </div>
        </div>
        {group.status === 'OPEN' && (
          <button type="button" className="edit-preferences-button" onClick={() => setEditingPreferences((current) => !current)}>
            {editingPreferences ? 'Close preferences' : 'Edit my preferences'}
          </button>
        )}
      </section>

      {editingPreferences && (
        <form className="group-preferences-drawer" onSubmit={savePreferences}>
          <button type="button" className="group-drawer-close" aria-label="Close preferences" onClick={() => setEditingPreferences(false)}><X size={15} /></button>
          <label><span>Diet</span>
            <select value={preferences.diet} onChange={(event) => setPreferences((current) => ({ ...current, diet: event.target.value }))}>
              {DIET_OPTIONS.map((diet) => <option key={diet.value} value={diet.value}>{diet.label}</option>)}
            </select>
          </label>
          <fieldset className="group-allergen-field">
            <legend>Allergens to avoid</legend>
            <div className="group-allergen-chips">
              {ALLERGEN_OPTIONS.map((allergen) => (
                <button
                  key={allergen}
                  type="button"
                  aria-pressed={preferences.allergens.includes(allergen)}
                  className={preferences.allergens.includes(allergen) ? 'selected' : ''}
                  onClick={() => togglePreferenceAllergen(allergen)}
                >
                  {preferences.allergens.includes(allergen) && <Check size={11} />}{allergen}
                </button>
              ))}
            </div>
          </fieldset>
          <label><span>Personal Budget (₹)</span>
            <input type="number" min="0" value={preferences.personal_budget} onChange={(event) => setPreferences((current) => ({ ...current, personal_budget: event.target.value }))} placeholder="No personal cap" />
          </label>
          <button className="group-primary-button" type="submit" disabled={busy !== ''}>{busy === 'preferences' ? 'Saving…' : 'Save my shield'}</button>
        </form>
      )}

      {error && <div className="group-alert group-room-alert" role="alert">{error}</div>}
      {group.status === 'LOCKED' && <div className="group-locked-banner">The host has locked the cart. You can still review the menu and split.</div>}
      {group.status === 'CANCELLED' && <div className="group-alert group-room-alert">The host cancelled this group order.</div>}

      <div className="group-room-columns">
        <section className="group-menu-panel">
          <div className="group-panel-heading">
            <div><span className="group-kicker">PICK SOMETHING LOVELY</span><h1><Utensils size={21} /> Restaurant Menu</h1></div>
            <span className="group-menu-count">{menu.length} dishes</span>
          </div>
          <div className="group-menu-filters">
            <div className="group-menu-search">
              <Search size={17} />
              <input value={search} onChange={(event) => setSearch(event.target.value)} placeholder="Search dishes or allergens" aria-label="Search dishes or allergens" />
              <button
                type="button"
                className={`group-voice-search-button ${voiceRecording ? 'is-recording' : ''}`}
                aria-label={voiceRecording ? 'Stop voice search recording' : 'Start voice search'}
                title={voiceRecording ? 'Stop and search' : 'Speak to search'}
                disabled={voiceBusy}
                onClick={toggleVoiceRecording}
              >
                {voiceRecording ? <Square size={16} /> : <Mic size={18} />}
              </button>
            </div>
            <label className="group-hide-unsafe"><input type="checkbox" checked={hideUnsafe} onChange={(event) => setHideUnsafe(event.target.checked)} /> Hide unsafe dishes</label>
          </div>
          {voiceTranscript && (
            <div className="group-voice-heard">
              <span>Heard: “{voiceTranscript}”</span>
              <button type="button" aria-label="Clear voice search" onClick={clearVoiceSearch}>×</button>
            </div>
          )}
          {voiceBusy && <div className="group-voice-processing">Finding matching dishes…</div>}
          {voiceError && <div className="group-alert group-voice-error" role="alert">{voiceError}</div>}
          <div className="group-menu-list">
            {menu.map((dish) => (
              <article className={`group-dish-card ${dish.safe_for_viewer ? '' : 'unsafe'}`} key={dish.id}>
                <div className="group-dish-main">
                  <span className={`dish-type-icon ${dish.veg_type === 'nonveg' ? 'nonveg' : dish.veg_type === 'egg' ? 'egg' : ''}`} title={dish.veg_type}>
                    {dish.veg_type === 'jain' || dish.jain_friendly ? 'J' : dish.veg_type === 'nonveg' ? '●' : dish.veg_type === 'egg' ? 'E' : '●'}
                  </span>
                  <div className="group-dish-copy">
                    <strong>{dish.name}</strong>
                    <span>{dish.allergens.length ? `Allergens: ${dish.allergens.join(', ')}` : 'No listed allergens'}</span>
                  </div>
                  <b>{money(dish.price)}</b>
                </div>
                {!dish.safe_for_viewer && (
                  <div className="unsafe-dish-reason"><ShieldAlert size={15} /> Blocked by your shield: {withoutBlockedPrefix(dish.blocked_reason)}</div>
                )}
                <button
                  type="button"
                  className={dish.safe_for_viewer ? 'group-add-dish' : 'group-add-dish disabled'}
                  disabled={!dish.safe_for_viewer || closedForChanges || busy !== ''}
                  onClick={() => addDish(dish)}
                >
                  {dish.safe_for_viewer && !closedForChanges ? <><Plus size={14} /> Add</> : dish.safe_for_viewer ? 'Cart closed' : 'Not safe for you'}
                </button>
              </article>
            ))}
            {!menu.length && <p className="group-menu-empty">No dishes match this search.</p>}
          </div>
        </section>

        <aside className="group-cart-panel">
          <div className="group-panel-heading">
            <div><span className="group-kicker">LIVE TOGETHER</span><h2><ShoppingBag size={19} /> Shared Cart</h2></div>
            <span className="group-participant-count"><Users size={13} /> {group.participants.length}</span>
          </div>
          <div className="group-participant-list">
            {group.participants.map((participant) => {
              const canEditParticipant = group.status === 'OPEN'
                && (isHost || participant.id === group.viewer.participant_id)
              return (
                <article className={`group-participant-card ${participant.id === group.viewer.participant_id ? 'is-you' : ''}`} key={participant.id}>
                  <div className="group-participant-heading">
                    <div><strong>{participant.display_name}</strong>{participant.is_host && <span className="host-badge">Host</span>}</div>
                    <b>{money(participant.subtotal)}</b>
                  </div>
                  <div className="group-tags">
                    <span>{participant.diet}</span>
                    {participant.allergens.map((allergen) => <span key={allergen}>{allergen}</span>)}
                  </div>
                  {participant.items.length ? participant.items.map((item) => (
                    <div className="group-cart-item" key={item.id}>
                      <div className="group-cart-item-copy">
                        <span>{item.quantity} × {item.name}</span>
                        <b>{money(item.line_total)}</b>
                      </div>
                      {canEditParticipant && (
                        <div className="group-item-controls">
                          <button type="button" aria-label={`Remove one ${item.name}`} disabled={busy !== ''} onClick={() => mutateItem(item, item.quantity - 1)}><Minus size={12} /></button>
                          <button type="button" aria-label={`Add one ${item.name}`} disabled={busy !== ''} onClick={() => mutateItem(item, item.quantity + 1)}><Plus size={12} /></button>
                          <button type="button" className="remove-item-button" disabled={busy !== ''} onClick={() => mutateItem(item, 0)}>remove</button>
                        </div>
                      )}
                    </div>
                  )) : <p className="group-no-items">Nothing in the cart yet.</p>}
                </article>
              )
            })}
          </div>
          <div className="group-bill-summary">
            <div><span>Your share</span><strong>{money(ownShare)}</strong></div>
            <div className="group-total-line"><span>Group Total</span><strong>{money(group.grand_total)}</strong></div>
          </div>

          {isHost ? (
            <div className="group-host-room-actions">
              {group.status !== 'CANCELLED' && (
                <>
                  <button type="button" className="group-secondary-button" disabled={busy !== ''} onClick={toggleLock}>
                    {group.status === 'LOCKED' ? 'Unlock Cart' : 'Lock Cart'}
                  </button>
                  <button type="button" className="group-primary-button" disabled={busy !== '' || group.status === 'PLACED'} onClick={previewOrder}>
                    {busy === 'preview' ? 'Checking split…' : 'Preview & Place'}
                  </button>
                </>
              )}
            </div>
          ) : (
            <p className="group-host-only-note">Only the host can place the final order.</p>
          )}
          {preview && (
            <div className="group-room-preview">
              <h3>Verified final split</h3>
              {(preview.per_person_bill_splits || preview.splits || []).map((split) => (
                <div key={split.participant_id}><span>{split.display_name}</span><strong>{money(split.subtotal)}</strong></div>
              ))}
              <div className="group-total-line"><span>Group total</span><strong>{money(preview.grand_total)}</strong></div>
              {preview.requires_high_value_confirmation && (
                <label><input type="checkbox" checked={highValueConfirmed} onChange={(event) => setHighValueConfirmed(event.target.checked)} /> I confirm this order over ₹2,000</label>
              )}
              <button type="button" className="group-primary-button" disabled={busy !== '' || (preview.requires_high_value_confirmation && !highValueConfirmed)} onClick={confirmOrder}>
                {busy === 'confirm' ? 'Placing order…' : 'Confirm & Place Group Order'}
              </button>
            </div>
          )}
        </aside>
      </div>
      {group.status === 'CANCELLED' && !error && <div className="group-alert group-room-alert">This group order is cancelled.</div>}
    </main>
  )
}

export default GroupOrderView
