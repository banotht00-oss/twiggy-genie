import { useCallback, useEffect, useRef, useState } from 'react'
import {
  ArrowRight,
  Check,
  ChefHat,
  CircleCheck,
  Mic,
  ShieldCheck,
  Sparkles,
  Utensils,
  Volume2,
  VolumeX,
} from 'lucide-react'
import { api } from '../api'
import { ALLERGEN_OPTIONS, CITY_OPTIONS, DIET_OPTIONS } from '../constants'
import { clampSpeechVolume, getSavedSpeechVolume, speakText } from '../speech'
import './AuthView.css'

// convert a recorded audio blob to base64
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

// render a microphone button for form fields
function VoiceFieldButton({
  id,
  fieldName,
  label,
  allowedOptions,
  activeMic,
  activeMicRef,
  speechEpochRef,
  onActiveChange,
  onValue,
  note,
  onSpeakConfirmation,
}) {
  const [listening, setListening] = useState(false)
  const [stopping, setStopping] = useState(false)
  const [elapsedSeconds, setElapsedSeconds] = useState(0)
  const [confirmation, setConfirmation] = useState(null)
  const [error, setError] = useState('')
  const recorderRef = useRef(null)
  const streamRef = useRef(null)
  const sessionRef = useRef(0)
  const finishingRef = useRef(false)
  const recordingStartRef = useRef(0)
  const timerRef = useRef(null)

  const clearRecordingTimer = useCallback(() => {
    const timer = timerRef.current
    if (timer !== null) {
      window.clearInterval(timer)
      timerRef.current = null
    }
  }, [])

  const releaseTracks = useCallback(() => {
    const stream = streamRef.current
    if (stream) stream.getTracks().forEach((track) => track.stop())
    streamRef.current = null
  }, [])

  const clearActiveField = useCallback(() => {
    if (activeMicRef.current === id) onActiveChange(null)
  }, [activeMicRef, id, onActiveChange])

  const cancelRecording = useCallback(() => {
    sessionRef.current += 1
    finishingRef.current = false
    clearRecordingTimer()
    setStopping(false)
    const recorder = recorderRef.current
    if (recorder) {
      recorder.onstop = null
      recorder.onerror = null
      if (recorder.state !== 'inactive') recorder.stop()
    }
    recorderRef.current = null
    releaseTracks()
    setListening(false)
    clearActiveField()
  }, [clearActiveField, clearRecordingTimer, releaseTracks])

  // cancel recording if another voice field opens
  useEffect(() => {
    if (
      activeMic !== id
      && activeMicRef.current !== id
      && !finishingRef.current
      && (listening || streamRef.current)
    ) {
      cancelRecording()
    }
  }, [activeMic, activeMicRef, cancelRecording, id, listening])

  // stop recording and release microphone tracks
  useEffect(() => () => {
    sessionRef.current += 1
    finishingRef.current = false
    clearRecordingTimer()
    const recorder = recorderRef.current
    if (recorder) {
      recorder.onstop = null
      recorder.onerror = null
      if (recorder.state !== 'inactive') recorder.stop()
    }
    recorderRef.current = null
    releaseTracks()
  }, [clearRecordingTimer, releaseTracks])

  function stopAndSend() {
    if (finishingRef.current) return
    const recorder = recorderRef.current
    if (!recorder || recorder.state === 'inactive') {
      cancelRecording()
      return
    }
    finishingRef.current = true
    onActiveChange(null)
    setStopping(true)
    recorder.stop()
  }

  async function startRecording() {
    window.speechSynthesis?.cancel()
    setError('')
    setConfirmation(null)
    if (!navigator.mediaDevices?.getUserMedia || typeof MediaRecorder === 'undefined') {
      setError('Voice input is not supported in this browser.')
      return
    }

    const session = ++sessionRef.current
    finishingRef.current = false
    setStopping(false)
    onActiveChange(id)
    const speechEpoch = speechEpochRef.current
    try {
      const stream = await navigator.mediaDevices.getUserMedia({ audio: true })
      if (session !== sessionRef.current || activeMicRef.current !== id) {
        stream.getTracks().forEach((track) => track.stop())
        return
      }

      streamRef.current = stream
      const mimeTypes = [
        'audio/webm;codecs=opus',
        'audio/webm',
        'audio/ogg',
        'audio/mp4',
      ]
      const mimeType = mimeTypes.find((type) => MediaRecorder.isTypeSupported(type))
      const recorder = mimeType
        ? new MediaRecorder(stream, { mimeType })
        : new MediaRecorder(stream)
      const chunks = []
      recorderRef.current = recorder
      recorder.ondataavailable = (event) => {
        if (event.data.size > 0) chunks.push(event.data)
      }
      recorder.onerror = () => {
        if (session !== sessionRef.current) {
          recorder.onstop = null
          recorder.onerror = null
          stream.getTracks().forEach((track) => track.stop())
          if (streamRef.current === stream) streamRef.current = null
          if (recorderRef.current === recorder) recorderRef.current = null
          return
        }
        setError('Recording stopped unexpectedly. Please try again.')
        cancelRecording()
      }
      recorder.onstop = async () => {
        if (session === sessionRef.current) clearRecordingTimer()
        const isCurrentRecorder = recorderRef.current === recorder
        const shouldSend = isCurrentRecorder
          && finishingRef.current
          && session === sessionRef.current
        const blob = new Blob(chunks, {
          type: recorder.mimeType || mimeType,
        })
        stream.getTracks().forEach((track) => track.stop())
        if (isCurrentRecorder) {
          recorderRef.current = null
          if (streamRef.current === stream) streamRef.current = null
          if (session === sessionRef.current) {
            setListening(false)
            setStopping(false)
            finishingRef.current = false
            clearActiveField()
          }
        }
        if (!shouldSend) return
        if (!blob.size) {
          setError('No audio was recorded. Please try again.')
          return
        }

        try {
          const audioBase64 = await blobToBase64(blob)
          if (
            session !== sessionRef.current
            || speechEpoch !== speechEpochRef.current
          ) return
          const result = await api.voiceFillAuthField(
            audioBase64,
            blob.type || recorder.mimeType || 'audio/webm',
            fieldName,
            allowedOptions,
          )
          if (
            session !== sessionRef.current
            || speechEpoch !== speechEpochRef.current
          ) return
          onValue(result.value)
          const confirmationSpeech = result.confirmation_speech
            || (fieldName === 'password' ? 'Password entered' : `${label} entered`)
          const speechLang = result.speech_lang || 'en-IN'
          setConfirmation({ text: confirmationSpeech, speechLang })
          if (!onSpeakConfirmation(confirmationSpeech, speechLang)) {
            setError('Spoken confirmation is not supported in this browser.')
          }
        } catch (requestError) {
          if (session === sessionRef.current) {
            setError(requestError.message || 'Could not fill this field. Please try again.')
          }
        }
      }
      recorder.start()
      recordingStartRef.current = Date.now()
      setElapsedSeconds(0)
      setListening(true)
      timerRef.current = window.setInterval(() => {
        setElapsedSeconds(Math.floor((Date.now() - recordingStartRef.current) / 1000))
      }, 250)
    } catch (requestError) {
      if (session !== sessionRef.current) return
      const recorder = recorderRef.current
      clearRecordingTimer()
      if (recorder) {
        recorder.onstop = null
        recorder.onerror = null
        if (recorder.state !== 'inactive') recorder.stop()
      }
      recorderRef.current = null
      releaseTracks()
      setStopping(false)
      clearActiveField()
      setError(requestError.name === 'NotAllowedError' || requestError.name === 'SecurityError'
        ? 'Microphone access was denied. Allow access and try again.'
        : 'Could not start the microphone. Please try again.')
    }
  }

  function replayConfirmation() {
    if (!confirmation) return
    if (!onSpeakConfirmation(confirmation.text, confirmation.speechLang)) {
      setError('Spoken confirmation is not supported in this browser.')
    }
  }

  const elapsedLabel = `${Math.floor(elapsedSeconds / 60)}:${String(elapsedSeconds % 60).padStart(2, '0')}`

  return (
    <>
      {listening ? (
        <button
          type="button"
          className="voice-stop-button"
          aria-label={stopping ? 'Finishing voice input' : `Stop listening for ${label}`}
          onClick={stopAndSend}
          disabled={stopping}
        >
          <i />
          <span>{stopping ? 'Finishing' : 'Listening'}</span>
          <time>{elapsedLabel}</time>
          <strong>{stopping ? '…' : 'Stop'}</strong>
        </button>
      ) : (
        <button
          type="button"
          className="voice-field-button"
          aria-label={`Speak ${label}`}
          title={`Speak ${label}`}
          onClick={startRecording}
        >
          <Mic size={21} />
        </button>
      )}
      {note && <small className="voice-field-note">{note}</small>}
      {confirmation && (
        <span className="voice-heard-pill" role="status">
          <span>{confirmation.text}</span>
          <button type="button" onClick={replayConfirmation} aria-label="Replay spoken confirmation">
            <Volume2 size={16} />
            Replay
          </button>
        </span>
      )}
      {error && <span className="voice-field-error" role="status">{error}</span>}
    </>
  )
}

const initialForm = {
  name: '',
  email: '',
  phone: '',
  password: '',
  address: '',
  city: 'Bengaluru',
  diet: 'veg',
  allergens: [],
  budget: '',
}

// manage signup, login, and password reset
function AuthView({ onAuthenticate, busy, error }) {
  const [mode, setMode] = useState('login')
  const [form, setForm] = useState(initialForm)
  const [speechVolume, setSpeechVolume] = useState(getSavedSpeechVolume)
  const [speechMuted, setSpeechMuted] = useState(false)
  const [activeVoiceField, setActiveVoiceField] = useState(null)
  const activeVoiceFieldRef = useRef(null)
  const speechEpochRef = useRef(0)
  const [forgotStep, setForgotStep] = useState(1)
  const [resetIdentifier, setResetIdentifier] = useState('')
  const [resetChannel, setResetChannel] = useState('email')
  const [resetCode, setResetCode] = useState('')
  const [newPassword, setNewPassword] = useState('')
  const [resetInfo, setResetInfo] = useState(null)
  const [resetError, setResetError] = useState('')
  const [resetBusy, setResetBusy] = useState(false)
  const [successMessage, setSuccessMessage] = useState('')
  const speechSettingsRef = useRef({ speechVolume, speechMuted })
  speechSettingsRef.current = { speechVolume, speechMuted }

  // persist speech volume for future confirmations
  useEffect(() => {
    try {
      window.localStorage.setItem('twiggy_tts_volume', String(speechVolume))
    } catch {
    }
  }, [speechVolume])

  // cancel speech synthesis on auth view cleanup
  useEffect(() => () => {
    speechEpochRef.current += 1
    window.speechSynthesis?.cancel()
  }, [])

  const cancelSpeech = useCallback(() => {
    speechEpochRef.current += 1
    window.speechSynthesis?.cancel()
  }, [])

  const speakAuthConfirmation = useCallback((text, speechLang) => {
    window.speechSynthesis?.cancel()
    const settings = speechSettingsRef.current
    const volume = settings.speechMuted ? 0 : settings.speechVolume
    return speakText(text, speechLang, { volume })
  }, [])

  function updateField(event) {
    const { name, value } = event.target
    setForm((current) => ({ ...current, [name]: value }))
  }

  const changeActiveVoiceField = useCallback((fieldId) => {
    if (fieldId !== null) speechEpochRef.current += 1
    activeVoiceFieldRef.current = fieldId
    setActiveVoiceField(fieldId)
  }, [])

  function setFieldValue(name, value) {
    setForm((current) => ({ ...current, [name]: value }))
  }

  function voiceButton(id, fieldName, label, onValue, allowedOptions, note) {
    return (
      <VoiceFieldButton
        key={id}
        id={id}
        fieldName={fieldName}
        label={label}
        allowedOptions={allowedOptions}
        activeMic={activeVoiceField}
        activeMicRef={activeVoiceFieldRef}
        speechEpochRef={speechEpochRef}
        onActiveChange={changeActiveVoiceField}
        onValue={onValue}
        note={note}
        onSpeakConfirmation={speakAuthConfirmation}
      />
    )
  }

  function toggleAllergen(allergen) {
    setForm((current) => ({
      ...current,
      allergens: current.allergens.includes(allergen)
        ? current.allergens.filter((item) => item !== allergen)
        : [...current.allergens, allergen],
    }))
  }

  function submitAuth(event) {
    event.preventDefault()
    changeActiveVoiceField(null)
    const payload = {
      email: form.email.trim(),
      password: form.password,
    }
    if (mode === 'signup') {
      Object.assign(payload, {
        name: form.name.trim(),
        phone: form.phone.trim(),
        address: form.address.trim(),
        city: form.city,
        diet: form.diet,
        allergens: form.allergens,
        budget: form.budget === '' ? null : Number(form.budget),
      })
    }
    onAuthenticate(mode, payload)
  }

  function openForgotPassword() {
    changeActiveVoiceField(null)
    setResetIdentifier(form.email)
    setResetChannel('email')
    setForgotStep(1)
    setResetInfo(null)
    setResetError('')
    setMode('forgot')
  }

  async function requestReset(event) {
    event.preventDefault()
    changeActiveVoiceField(null)
    setResetBusy(true)
    setResetError('')
    try {
      const result = await api.requestPasswordReset(
        resetIdentifier.trim(),
        resetChannel,
      )
      setResetInfo(result)
      setForgotStep(2)
    } catch (requestError) {
      setResetError(requestError.message)
    } finally {
      setResetBusy(false)
    }
  }

  async function confirmReset(event) {
    event.preventDefault()
    changeActiveVoiceField(null)
    setResetBusy(true)
    setResetError('')
    try {
      const result = await api.confirmPasswordReset(
        resetIdentifier.trim(),
        resetCode.trim(),
        newPassword,
      )
      setMode('login')
      setForm((current) => ({
        ...current,
        email: resetIdentifier.includes('@') ? resetIdentifier.trim() : current.email,
        password: '',
      }))
      setResetCode('')
      setNewPassword('')
      setForgotStep(1)
      setSuccessMessage(result.message)
    } catch (requestError) {
      setResetError(requestError.message)
    } finally {
      setResetBusy(false)
    }
  }

  function backToSignIn() {
    changeActiveVoiceField(null)
    setMode('login')
    setResetError('')
  }

  return (
    <main className="auth-page">
      <section className="auth-story">
        <div className="auth-story-glow auth-story-glow-one" />
        <div className="auth-story-glow auth-story-glow-two" />
        <a className="brand-lockup brand-lockup-light" href="/" aria-label="Twiggy Genie home">
          <span className="brand-mark"><Sparkles size={19} /></span>
          <span>Twiggy <strong>Genie</strong></span>
        </a>

        <div className="auth-story-copy">
          <div className="eyebrow eyebrow-light"><Sparkles size={14} /> YOUR FOOD, YOUR WAY</div>
          <h1>Good food.<br /><span>Zero guesswork.</span></h1>
          <p>
            Meet your food ordering genie. Tell us what sounds good, and we’ll
            find a meal that fits your taste, your budget, and your needs.
          </p>
          <div className="hero-food-art" aria-hidden="true">
            <span className="food-orbit orbit-one" />
            <span className="food-orbit orbit-two" />
            <span className="food-plate"><span>🍛</span></span>
            <span className="floating-food food-samosa">🥟</span>
            <span className="floating-food food-leaf">🌿</span>
            <span className="floating-food food-pepper">🌶️</span>
            <span className="food-caption"><ChefHat size={15} /> Made for your cravings</span>
          </div>
        </div>

        <div className="auth-highlights">
          <article className="highlight-card">
            <span className="highlight-icon"><Utensils size={18} /></span>
            <span><strong>3,000+</strong><small>delicious dishes</small></span>
          </article>
          <article className="highlight-card">
            <span className="highlight-icon"><ShieldCheck size={18} /></span>
            <span><strong>Allergen & diet</strong><small>shield, always on</small></span>
          </article>
          <article className="highlight-card">
            <span className="highlight-icon"><Sparkles size={18} /></span>
            <span><strong>Instant AI</strong><small>cart building</small></span>
          </article>
        </div>
        <div className="auth-story-foot"><CircleCheck size={15} /> Thoughtful choices, from first chat to checkout.</div>
      </section>

      <section className="auth-form-side">
        <div className="auth-form-card">
          <div className="auth-card-heading">
            <div className="auth-card-icon"><Sparkles size={19} /></div>
            <div>
              <span className="eyebrow">WELCOME TO YOUR TABLE</span>
              <h2>
                {mode === 'forgot'
                  ? 'Reset your password.'
                  : mode === 'login'
                    ? 'Let’s eat well.'
                    : 'Make it personal.'}
              </h2>
              <p>
                {mode === 'forgot'
                  ? 'We’ll help you get back to your account.'
                  : mode === 'login'
                    ? 'Sign in and let the good bites begin.'
                    : 'A few details help Genie find your perfect plate.'}
              </p>
            </div>
          </div>

          <div className="auth-voice-sound">
            <button
              type="button"
              className={speechMuted ? 'is-muted' : ''}
              aria-pressed={speechMuted}
              onClick={() => {
                setSpeechMuted((muted) => {
                  if (!muted) cancelSpeech()
                  return !muted
                })
              }}
            >
              {speechMuted ? <VolumeX size={17} /> : <Volume2 size={17} />}
              {speechMuted ? 'Unmute' : 'Mute'}
            </button>
            <label>
              <span>Voice sound</span>
              <input
                type="range"
                min="0.2"
                max="1"
                step="0.05"
                value={speechVolume}
                aria-label="Voice sound volume"
                onChange={(event) => setSpeechVolume(clampSpeechVolume(event.target.value))}
              />
            </label>
            <span className="auth-voice-volume-value">{Math.round(speechVolume * 100)}%</span>
          </div>

          {mode === 'forgot' ? (
            <div className="reset-password-view">
              <button type="button" className="reset-back-button" onClick={backToSignIn}>
                Back to Sign In
              </button>
              {forgotStep === 1 ? (
                <form className="auth-form" onSubmit={requestReset} onInputCapture={cancelSpeech}>
                  <label className="form-field">
                    <span>{resetChannel === 'email' ? 'Registered email' : 'Registered phone'}</span>
                    <div className="auth-voice-input">
                      <input
                        type={resetChannel === 'email' ? 'email' : 'tel'}
                        autoComplete={resetChannel === 'email' ? 'email' : 'tel'}
                        placeholder={resetChannel === 'email' ? 'you@example.com' : '+91 98765 43210'}
                        value={resetIdentifier}
                        onChange={(event) => setResetIdentifier(event.target.value)}
                        required
                      />
                      {voiceButton(
                        'reset-identifier',
                        resetChannel === 'email' ? 'email' : 'phone',
                        resetChannel === 'email' ? 'registered email' : 'registered phone',
                        setResetIdentifier,
                      )}
                    </div>
                  </label>
                  <div className="reset-channel-toggle" role="group" aria-label="Reset delivery method">
                    <button
                      type="button"
                      className={resetChannel === 'email' ? 'selected' : ''}
                      aria-pressed={resetChannel === 'email'}
                      onClick={() => {
                        changeActiveVoiceField(null)
                        setResetChannel('email')
                      }}
                    >
                      Send via Email
                    </button>
                    <button
                      type="button"
                      className={resetChannel === 'sms' ? 'selected' : ''}
                      aria-pressed={resetChannel === 'sms'}
                      onClick={() => {
                        changeActiveVoiceField(null)
                        setResetChannel('sms')
                      }}
                    >
                      Send via SMS
                    </button>
                  </div>
                  {resetError && <div className="auth-error" role="alert">{resetError}</div>}
                  <button className="auth-submit" type="submit" disabled={resetBusy}>
                    {resetBusy ? 'Sending…' : 'Send reset code'}
                    {!resetBusy && <ArrowRight size={17} />}
                  </button>
                </form>
              ) : (
                <form className="auth-form" onSubmit={confirmReset} onInputCapture={cancelSpeech}>
                  <p className="reset-destination">
                    Enter the code sent to <strong>{resetInfo?.masked_destination || 'your registered contact'}</strong>.
                  </p>
                  {resetInfo?.delivery_mode === 'demo' && resetInfo.demo_code && (
                    <div className="reset-demo-banner" role="status">
                      <strong>Demo reset code</strong>
                      <span>{resetInfo.demo_code}</span>
                      <small>No email or SMS provider is configured.</small>
                    </div>
                  )}
                  <label className="form-field">
                    <span>6-digit reset code</span>
                    <div className="auth-voice-input">
                      <input
                        inputMode="numeric"
                        autoComplete="one-time-code"
                        pattern="[0-9]{6}"
                        maxLength={6}
                        placeholder="123456"
                        value={resetCode}
                        onChange={(event) => setResetCode(event.target.value)}
                        required
                      />
                      {voiceButton('reset-code', 'reset_code', 'reset code', setResetCode)}
                    </div>
                  </label>
                  <label className="form-field">
                    <span>New password</span>
                    <div className="auth-voice-input">
                      <input
                        type="password"
                        autoComplete="new-password"
                        minLength={8}
                        placeholder="Choose a new password"
                        value={newPassword}
                        onChange={(event) => setNewPassword(event.target.value)}
                        required
                      />
                      {voiceButton('reset-new-password', 'password', 'new password', setNewPassword)}
                    </div>
                  </label>
                  {resetError && <div className="auth-error" role="alert">{resetError}</div>}
                  <button className="auth-submit" type="submit" disabled={resetBusy}>
                    {resetBusy ? 'Updating…' : 'Update Password'}
                    {!resetBusy && <ArrowRight size={17} />}
                  </button>
                </form>
              )}
            </div>
          ) : (
            <>
              <div className="auth-tabs" role="tablist" aria-label="Account options">
                <button
                  type="button"
                  className={mode === 'login' ? 'selected' : ''}
                  onClick={() => {
                    changeActiveVoiceField(null)
                    setMode('login')
                    setSuccessMessage('')
                  }}
                >
                  Sign in
                </button>
                <button
                  type="button"
                  className={mode === 'signup' ? 'selected' : ''}
                  onClick={() => {
                    changeActiveVoiceField(null)
                    setMode('signup')
                    setSuccessMessage('')
                  }}
                >
                  Create account
                </button>
              </div>

              {successMessage && mode === 'login' && (
                <div className="auth-success" role="status">{successMessage}</div>
              )}

              <form className="auth-form" onSubmit={submitAuth} onInputCapture={cancelSpeech}>
                {mode === 'signup' && (
                  <>
                    <label className="form-field">
                      <span>Your name</span>
                      <div className="auth-voice-input">
                        <input
                          name="name"
                          autoComplete="name"
                          placeholder="How should Genie call you?"
                          value={form.name}
                          onChange={updateField}
                          required
                        />
                        {voiceButton('signup-name', 'name', 'name', (value) => setFieldValue('name', value))}
                      </div>
                    </label>
                  </>
                )}
                <label className="form-field">
                  <span>Email address</span>
                  <div className="auth-voice-input">
                    <input
                      name="email"
                      type="email"
                      autoComplete="email"
                      placeholder="you@example.com"
                      value={form.email}
                      onChange={updateField}
                      required
                    />
                    {voiceButton('auth-email', 'email', 'email address', (value) => setFieldValue('email', value))}
                  </div>
                </label>
                {mode === 'signup' && (
                  <label className="form-field">
                    <span>Phone number <small>Optional, for SMS password reset</small></span>
                    <div className="auth-voice-input">
                      <input
                        name="phone"
                        type="tel"
                        autoComplete="tel"
                        placeholder="+91 98765 43210"
                        value={form.phone}
                        onChange={updateField}
                      />
                      {voiceButton('signup-phone', 'phone', 'phone number', (value) => setFieldValue('phone', value))}
                    </div>
                  </label>
                )}
                <label className="form-field">
                  <span>Password</span>
                  <div className="auth-voice-input">
                    <input
                      name="password"
                      type="password"
                      autoComplete={mode === 'login' ? 'current-password' : 'new-password'}
                      minLength={mode === 'signup' ? 8 : undefined}
                      placeholder="Your password"
                      value={form.password}
                      onChange={updateField}
                      required
                    />
                    {voiceButton(
                      `${mode}-password`,
                      'password',
                      'password',
                      (value) => setFieldValue('password', value),
                      undefined,
                      mode === 'login' ? 'Speak only in private' : undefined,
                    )}
                  </div>
                  {mode === 'login' && (
                    <button type="button" className="forgot-password-link" onClick={openForgotPassword}>
                      Forgot password?
                    </button>
                  )}
                </label>

                {mode === 'signup' && (
                  <div className="signup-preferences">
                    <label className="form-field">
                      <span>Your city</span>
                      <div className="auth-voice-input">
                        <select name="city" value={form.city} onChange={updateField}>
                          {CITY_OPTIONS.map((city) => <option key={city}>{city}</option>)}
                        </select>
                        {voiceButton(
                          'signup-city',
                          'city',
                          'city',
                          (value) => setFieldValue('city', value),
                          CITY_OPTIONS,
                        )}
                      </div>
                    </label>
                    <div className="form-field">
                      <div className="auth-section-heading">
                        <span>How do you eat?</span>
                        {voiceButton(
                          'signup-diet',
                          'diet',
                          'diet preference',
                          (value) => setFieldValue('diet', value),
                          DIET_OPTIONS.map((diet) => diet.value),
                        )}
                      </div>
                      <div className="diet-pill-list">
                        {DIET_OPTIONS.map((diet) => (
                          <button
                            key={diet.value}
                            type="button"
                            className={`diet-pill ${form.diet === diet.value ? 'selected' : ''}`}
                            aria-pressed={form.diet === diet.value}
                            onClick={() => setFieldValue('diet', diet.value)}
                          >
                            <span>{diet.icon}</span>{diet.label}
                          </button>
                        ))}
                      </div>
                    </div>
                    <label className="form-field">
                      <span>Delivery address</span>
                      <div className="auth-voice-input">
                        <input
                          name="address"
                          autoComplete="street-address"
                          placeholder="Street or area"
                          value={form.address}
                          onChange={updateField}
                        />
                        {voiceButton('signup-address', 'address', 'delivery address', (value) => setFieldValue('address', value))}
                      </div>
                    </label>
                    <div className="form-field">
                      <div className="auth-section-heading">
                        <span className="field-label-row">Allergens to avoid <small>Choose all that apply</small></span>
                        {voiceButton(
                          'signup-allergens',
                          'allergens',
                          'allergens',
                          (value) => setFieldValue('allergens', Array.isArray(value) ? value : []),
                          ALLERGEN_OPTIONS,
                        )}
                      </div>
                      <div className="allergen-chip-list">
                        {ALLERGEN_OPTIONS.map((allergen) => {
                          const selected = form.allergens.includes(allergen)
                          return (
                            <button
                              key={allergen}
                              type="button"
                              className={`allergen-chip ${selected ? 'selected' : ''}`}
                              aria-pressed={selected}
                              onClick={() => toggleAllergen(allergen)}
                            >
                              {selected && <Check size={12} />}{allergen}
                            </button>
                          )
                        })}
                      </div>
                    </div>
                    <label className="form-field">
                      <span>Usual meal budget <small>Optional · ₹ per order</small></span>
                      <div className="auth-voice-input">
                        <div className="budget-input">
                          <span>₹</span>
                          <input name="budget" type="number" min="1" value={form.budget} onChange={updateField} />
                        </div>
                        {voiceButton('signup-budget', 'budget', 'meal budget', (value) => setFieldValue('budget', value))}
                      </div>
                    </label>
                  </div>
                )}

                {error && <div className="auth-error" role="alert">{error}</div>}
                <button className="auth-submit" type="submit" disabled={busy}>
                  {busy ? 'One moment…' : mode === 'login' ? 'Sign in to Twiggy Genie' : 'Create my account'}
                  {!busy && <ArrowRight size={17} />}
                </button>
              </form>
            </>
          )}

          <p className="auth-safe-note"><ShieldCheck size={15} /> Your food preferences stay yours. Always.</p>
        </div>
        <div className="auth-side-note">A little magic, a lot of good food <span>✦</span></div>
      </section>
    </main>
  )
}

export default AuthView
