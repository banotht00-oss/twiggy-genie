import { useState } from 'react'
import {
  ChevronDown,
  LogOut,
  MapPin,
  Settings2,
  ShieldAlert,
  Sparkles,
  X,
} from 'lucide-react'
import { ALLERGEN_OPTIONS, CITY_OPTIONS, DIET_OPTIONS } from '../constants'
import './Navbar.css'

// render navigation and profile preferences
function Navbar({ profile, onSignOut, onProfileSave, savingProfile }) {
  const [preferencesOpen, setPreferencesOpen] = useState(false)
  const [draft, setDraft] = useState(null)

  // copy profile values into the preference draft
  function openPreferences() {
    setDraft({
      name: profile.name,
      city: profile.city,
      address: profile.address,
      diet: profile.diet,
      allergens: profile.allergens || [],
      budget: profile.budget ?? '',
    })
    setPreferencesOpen(true)
  }

  // toggle one allergen in the preference draft
  function toggleAllergen(allergen) {
    setDraft((current) => ({
      ...current,
      allergens: current.allergens.includes(allergen)
        ? current.allergens.filter((item) => item !== allergen)
        : [...current.allergens, allergen],
    }))
  }

  // submit edited profile preferences
  function savePreferences(event) {
    event.preventDefault()
    const payload = {
      ...draft,
      budget: draft.budget === '' ? null : Number(draft.budget),
    }
    if (draft.city !== profile.city && draft.address === profile.address) {
      delete payload.address
    }
    onProfileSave(payload).then((saved) => {
      if (saved) setPreferencesOpen(false)
    })
  }

  const dietLabel = DIET_OPTIONS.find((diet) => diet.value === profile.diet)?.label || profile.diet

  return (
    <>
      <header className="topbar">
        <div className="topbar-inner">
          <a className="topbar-brand" href="/" aria-label="Twiggy Genie home">
            <span className="topbar-brand-mark"><Sparkles size={17} /></span>
            <span>Twiggy <strong>Genie</strong></span>
          </a>
          <div className="topbar-context">
            <span className="context-pill city-pill"><MapPin size={14} />{profile.city}<ChevronDown size={12} /></span>
            <span className="context-pill diet-context"><span className="diet-context-dot" />{dietLabel}</span>
            {profile.allergens?.length > 0 && (
              <span className="context-pill allergen-context" title={`Avoiding: ${profile.allergens.join(', ')}`}>
                <ShieldAlert size={14} /><span className="allergen-context-label">Shield on</span>
                {profile.allergens.slice(0, 2).map((allergen) => <span className="allergen-context-chip" key={allergen}>{allergen}</span>)}
                <span className="allergen-count">{profile.allergens.length}</span>
              </span>
            )}
          </div>
          <div className="topbar-actions">
            <button type="button" className="profile-button" onClick={openPreferences} aria-label="Profile preferences">
              <span className="profile-avatar">{profile.name?.charAt(0)?.toUpperCase() || 'G'}</span>
              <span className="profile-button-name">{profile.name}</span>
              <Settings2 size={15} />
            </button>
            <button type="button" className="signout-button" onClick={onSignOut} aria-label="Sign out">
              <LogOut size={16} /><span>Sign out</span>
            </button>
          </div>
        </div>
      </header>

      {preferencesOpen && draft && (
        <div className="preferences-backdrop" role="presentation" onMouseDown={(event) => {
          if (event.target === event.currentTarget) setPreferencesOpen(false)
        }}>
          <section className="preferences-dialog" role="dialog" aria-modal="true" aria-labelledby="preferences-title">
            <div className="preferences-heading">
              <div><span className="eyebrow">YOUR TABLE, YOUR RULES</span><h2 id="preferences-title">Food preferences</h2></div>
              <button type="button" className="icon-button" aria-label="Close preferences" onClick={() => setPreferencesOpen(false)}><X size={18} /></button>
            </div>
            <form className="preferences-form" onSubmit={savePreferences}>
              <label className="form-field">
                <span>Your name</span>
                <input value={draft.name} onChange={(event) => setDraft({ ...draft, name: event.target.value })} required />
              </label>
              <label className="form-field">
                <span>City</span>
                <select value={draft.city} onChange={(event) => setDraft({ ...draft, city: event.target.value })}>
                  {CITY_OPTIONS.map((city) => <option key={city}>{city}</option>)}
                </select>
              </label>
              <label className="form-field">
                <span>Delivery address</span>
                <input value={draft.address} onChange={(event) => setDraft({ ...draft, address: event.target.value })} required />
              </label>
              <div className="form-field">
                <span>Diet preference</span>
                <div className="diet-pill-list">
                  {DIET_OPTIONS.map((diet) => (
                    <button key={diet.value} type="button" className={`diet-pill ${draft.diet === diet.value ? 'selected' : ''}`} onClick={() => setDraft({ ...draft, diet: diet.value })}>
                      <span>{diet.icon}</span>{diet.label}
                    </button>
                  ))}
                </div>
              </div>
              <div className="form-field">
                <span>Allergens to avoid</span>
                <div className="allergen-chip-list">
                  {ALLERGEN_OPTIONS.map((allergen) => (
                    <button key={allergen} type="button" className={`allergen-chip ${draft.allergens.includes(allergen) ? 'selected' : ''}`} aria-pressed={draft.allergens.includes(allergen)} onClick={() => toggleAllergen(allergen)}>
                      {allergen}
                    </button>
                  ))}
                </div>
              </div>
              <label className="form-field">
                <span>Usual meal budget (₹) <small>Optional</small></span>
                <input type="number" min="1" value={draft.budget} onChange={(event) => setDraft({ ...draft, budget: event.target.value })} />
              </label>
              <button className="preferences-save" type="submit" disabled={savingProfile}>
                {savingProfile ? 'Saving…' : 'Save preferences'}
              </button>
            </form>
          </section>
        </div>
      )}
    </>
  )
}

export default Navbar
