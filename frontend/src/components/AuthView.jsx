import { useState } from 'react'
import {
  ArrowRight,
  Check,
  ChefHat,
  CircleCheck,
  ShieldCheck,
  Sparkles,
  Utensils,
} from 'lucide-react'
import { ALLERGEN_OPTIONS, CITY_OPTIONS, DIET_OPTIONS } from '../constants'
import './AuthView.css'

const initialForm = {
  name: '',
  email: '',
  password: '',
  city: 'Bengaluru',
  diet: 'veg',
  allergens: [],
  budget: 500,
}

function AuthView({ onAuthenticate, busy, error }) {
  const [mode, setMode] = useState('login')
  const [form, setForm] = useState(initialForm)

  function updateField(event) {
    const { name, value } = event.target
    setForm((current) => ({ ...current, [name]: value }))
  }

  function toggleAllergen(allergen) {
    setForm((current) => ({
      ...current,
      allergens: current.allergens.includes(allergen)
        ? current.allergens.filter((item) => item !== allergen)
        : [...current.allergens, allergen],
    }))
  }

  function submit(event) {
    event.preventDefault()
    const payload = {
      email: form.email.trim(),
      password: form.password,
    }
    if (mode === 'signup') {
      Object.assign(payload, {
        name: form.name.trim(),
        city: form.city,
        diet: form.diet,
        allergens: form.allergens,
        budget: Number(form.budget),
      })
    }
    onAuthenticate(mode, payload)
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
              <h2>{mode === 'login' ? 'Let’s eat well.' : 'Make it personal.'}</h2>
              <p>{mode === 'login' ? 'Sign in and let the good bites begin.' : 'A few details help Genie find your perfect plate.'}</p>
            </div>
          </div>

          <div className="auth-tabs" role="tablist" aria-label="Account options">
            <button type="button" className={mode === 'login' ? 'selected' : ''} onClick={() => { setMode('login'); }}>
              Sign in
            </button>
            <button type="button" className={mode === 'signup' ? 'selected' : ''} onClick={() => { setMode('signup'); }}>
              Create account
            </button>
          </div>

          <form className="auth-form" onSubmit={submit}>
            {mode === 'signup' && (
              <>
                <label className="form-field">
                  <span>Your name</span>
                  <input name="name" autoComplete="name" placeholder="How should Genie call you?" value={form.name} onChange={updateField} required />
                </label>
              </>
            )}
            <label className="form-field">
              <span>Email address</span>
              <input name="email" type="email" autoComplete="email" placeholder="you@example.com" value={form.email} onChange={updateField} required />
            </label>
            <label className="form-field">
              <span>Password</span>
              <input name="password" type="password" autoComplete={mode === 'login' ? 'current-password' : 'new-password'} placeholder="Your password" value={form.password} onChange={updateField} required />
            </label>

            {mode === 'signup' && (
              <div className="signup-preferences">
                <label className="form-field">
                  <span>Your city</span>
                  <select name="city" value={form.city} onChange={updateField}>
                    {CITY_OPTIONS.map((city) => <option key={city}>{city}</option>)}
                  </select>
                </label>
                <div className="form-field">
                  <span>How do you eat?</span>
                  <div className="diet-pill-list">
                    {DIET_OPTIONS.map((diet) => (
                      <button
                        key={diet.value}
                        type="button"
                        className={`diet-pill ${form.diet === diet.value ? 'selected' : ''}`}
                        onClick={() => setForm((current) => ({ ...current, diet: diet.value }))}
                      >
                        <span>{diet.icon}</span>{diet.label}
                      </button>
                    ))}
                  </div>
                </div>
                <div className="form-field">
                  <span className="field-label-row">Allergens to avoid <small>Choose all that apply</small></span>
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
                  <span>Usual meal budget <small>₹ per order</small></span>
                  <div className="budget-input">
                    <span>₹</span>
                    <input name="budget" type="number" min="1" value={form.budget} onChange={updateField} required />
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

          <p className="auth-safe-note"><ShieldCheck size={15} /> Your food preferences stay yours. Always.</p>
        </div>
        <div className="auth-side-note">A little magic, a lot of good food <span>✦</span></div>
      </section>
    </main>
  )
}

export default AuthView
