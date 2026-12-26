const SPEECH_VOLUME_KEY = 'twiggy_tts_volume'
const DEFAULT_SPEECH_VOLUME = 0.72

// Limit speech volume to a safe playback range
export function clampSpeechVolume(value) {
  const volume = Number(value)
  if (!Number.isFinite(volume)) return DEFAULT_SPEECH_VOLUME
  return Math.min(1, Math.max(0.2, volume))
}

// restore saved speech volume
export function getSavedSpeechVolume() {
  if (typeof window === 'undefined') return DEFAULT_SPEECH_VOLUME
  try {
    const savedVolume = window.localStorage.getItem(SPEECH_VOLUME_KEY)
    return savedVolume === null
      ? DEFAULT_SPEECH_VOLUME
      : clampSpeechVolume(savedVolume)
  } catch {
    return DEFAULT_SPEECH_VOLUME
  }
}

// detect an Indian script in text
export function scriptLanguage(text) {
  const scriptRanges = [
    { expression: /[\u0C00-\u0C7F]/g, language: 'te-IN' },
    { expression: /[\u0900-\u097F]/g, language: 'hi-IN' },
    { expression: /[\u0980-\u09FF]/g, language: 'bn-IN' },
    { expression: /[\u0B80-\u0BFF]/g, language: 'ta-IN' },
    { expression: /[\u0C80-\u0CFF]/g, language: 'kn-IN' },
  ]
  let detectedScript = { count: 0, language: null }
  scriptRanges.forEach(({ expression, language }) => {
    const count = (text.match(expression) || []).length
    if (count > detectedScript.count) detectedScript = { count, language }
  })
  return detectedScript.language
}

// normalize a BCP-47 language tag
export function normalizeSpeechLanguage(language) {
  if (typeof language !== 'string') return null
  const tag = language.trim()
  if (!/^[A-Za-z]{2,8}(?:-[A-Za-z0-9]{1,8})*$/.test(tag)) return null
  return tag.split('-').map((subtag, index) => {
    if (index === 0) return subtag.toLowerCase()
    if (subtag.length === 4 && /^[A-Za-z]+$/.test(subtag)) {
      return `${subtag[0].toUpperCase()}${subtag.slice(1).toLowerCase()}`
    }
    if ((subtag.length === 2 && /^[A-Za-z]+$/.test(subtag))
      || (subtag.length === 3 && /^\d+$/.test(subtag))) {
      return subtag.toUpperCase()
    }
    return subtag.toLowerCase()
  }).join('-')
}

// speak text with the matching browser voice
export function speakText(text, speechLang, options = {}) {
  if (
    typeof window === 'undefined'
    || !('speechSynthesis' in window)
    || typeof SpeechSynthesisUtterance === 'undefined'
    || !text?.trim()
  ) {
    return false
  }
  const synthesis = window.speechSynthesis
  if (!synthesis || typeof synthesis.speak !== 'function') return false

  const preferredLanguage = normalizeSpeechLanguage(speechLang)
    || scriptLanguage(text)
    || 'en-IN'
  const baseLanguage = preferredLanguage.split('-')[0].toLowerCase()
  const voices = synthesis.getVoices?.() || []
  const voiceForLanguage = (language) => voices.find(
    (voice) => voice.lang?.toLowerCase() === language.toLowerCase(),
  ) || voices.find(
    (voice) => voice.lang?.toLowerCase().split('-')[0] === language.toLowerCase(),
  )

  const utterance = new SpeechSynthesisUtterance(text)
  utterance.voice = voiceForLanguage(preferredLanguage)
    || voiceForLanguage(baseLanguage)
    || voiceForLanguage('en-IN')
    || voices.find((voice) => voice.default)
    || null
  utterance.lang = preferredLanguage
  const playbackVolume = Number(options.volume ?? getSavedSpeechVolume())
  utterance.volume = Number.isFinite(playbackVolume)
    ? Math.min(1, Math.max(0, playbackVolume))
    : DEFAULT_SPEECH_VOLUME
  utterance.rate = 0.94
  utterance.pitch = 1.0
  utterance.onstart = options.onStart
  utterance.onend = options.onEnd
  utterance.onerror = options.onEnd
  synthesis.speak(utterance)
  return true
}
// Browser speech settings, language detection, and text-to-speech playback
