import React, { useId } from 'react'
import { useThemePreference } from '../../hooks/useThemePreference.js'
import './theme-settings.css'

const modes = [
  ['system', '跟随系统'],
  ['light', '浅色'],
  ['dark', '深色'],
]

function ThemePreview({ mode }) {
  return (
    <span className="theme-settings__preview" aria-hidden="true">
      {mode !== 'dark' && <span className="theme-settings__chat" />}
      {mode !== 'light' && <span className={`theme-settings__chat theme-settings__chat--dark${mode === 'system' ? ' theme-settings__chat--split' : ''}`} />}
    </span>
  )
}

export default function ThemeSettings() {
  const id = useId()
  const { preference, setPreference } = useThemePreference()
  return (
    <div className="settings-group theme-settings">
      <div className="settings-row settings-row-main theme-settings__row">
        <div className="settings-row-text">
          <div className="settings-row-title" id={`${id}-title`}>颜色模式</div>
          <div className="settings-row-desc" id={`${id}-hint`}>跟随系统，或固定使用浅色或深色外观。</div>
        </div>
        <div className="theme-settings__choices" role="radiogroup" aria-labelledby={`${id}-title`} aria-describedby={`${id}-hint`}>
          {modes.map(([value, label]) => (
            <label key={value} className="theme-settings__option">
              <input type="radio" name={id} value={value} checked={preference === value}
                onChange={() => setPreference(value)} />
              <ThemePreview mode={value} />
              <span>{label}</span>
            </label>
          ))}
        </div>
      </div>
    </div>
  )
}
