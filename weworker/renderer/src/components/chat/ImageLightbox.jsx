import React, { useLayoutEffect, useRef, useState } from 'react'
import { createPortal } from 'react-dom'

export default function ImageLightbox({ src, onClose }) {
  const dialog = useRef(null)
  const [original, setOriginal] = useState(false)
  useLayoutEffect(() => {
    const el = dialog.current
    el.showModal()
    return () => el.close()
  }, [])
  return createPortal(
    <dialog ref={dialog} aria-label="图片预览" onCancel={e => { e.preventDefault(); onClose() }}
      onClick={e => { e.stopPropagation(); if (e.target === e.currentTarget) onClose() }}
      style={{ position: 'fixed', inset: 0, width: '100%', height: '100%', maxWidth: 'none', maxHeight: 'none',
        boxSizing: 'border-box', margin: 0, border: 0, padding: 20, background: '#111', overflow: 'auto',
        overscrollBehavior: 'contain', WebkitAppRegion: 'no-drag', color: 'white' }}>
      <button type="button" aria-label="关闭图片预览" onClick={onClose}
        style={{ position: 'fixed', zIndex: 1, right: 16, top: 16, width: 36, height: 36, borderRadius: '50%',
          background: '#333', color: 'white', border: 0, fontSize: 22, cursor: 'pointer' }}>×</button>
      <button type="button" aria-label={original ? '适应窗口' : '查看原图'} aria-pressed={original}
        onClick={() => setOriginal(value => !value)}
        style={{ display: 'block', width: 'fit-content', margin: 'auto', padding: 0, border: 0, background: 'none',
          position: 'relative', top: original ? 0 : '50%', transform: original ? 'none' : 'translateY(-50%)',
          cursor: original ? 'zoom-out' : 'zoom-in' }}>
        <img src={src} alt="截图" draggable={false} style={{ display: 'block', width: 'auto', height: 'auto',
          maxWidth: original ? 'none' : 'calc(100vw - 40px)', maxHeight: original ? 'none' : 'calc(100vh - 40px)' }} />
      </button>
    </dialog>, document.body)
}
