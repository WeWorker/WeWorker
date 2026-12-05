import { useEffect, useState } from 'react'
import { Link, useParams } from 'react-router-dom'
import { DOCS_SIDEBAR } from '../lib/docsConfig.js'

function itemClass(item, activeSlug) {
  return `block px-3 py-1.5 rounded-lg text-sm transition-colors whitespace-nowrap ${
    item.slug && activeSlug === item.slug
      ? 'bg-accent/15 text-accent font-semibold border border-accent/45'
      : 'text-muted hover:text-[rgb(var(--color-text))] hover:bg-surface'
  }`
}

function SidebarGroups({ activeSlug, onNavigate }) {
  return DOCS_SIDEBAR.map((group) => (
    <div key={group.group}>
      <div className="mb-2 px-3">
        <div className="inline-flex items-center rounded-md border border-accent/35 bg-accent/15 px-2 py-0.5 text-[11px] font-semibold tracking-wide text-accent">
          {group.group}
        </div>
      </div>
      <ul className="space-y-0.5 border-l border-border/80 ml-3 pl-2">
        {group.items.map((item) => {
          const key = item.slug || item.href || item.title
          const className = itemClass(item, activeSlug)

          if (item.href) {
            return (
              <li key={key}>
                <a
                  href={item.href}
                  target="_blank"
                  rel="noopener noreferrer"
                  className={className}
                  onClick={onNavigate}
                >
                  {item.title}
                </a>
              </li>
            )
          }

          return (
            <li key={key}>
              <Link to={`/docs/${item.slug}`} className={className} onClick={onNavigate}>
                {item.title}
              </Link>
            </li>
          )
        })}
      </ul>
    </div>
  ))
}

export default function DocsSidebar() {
  const { slug } = useParams()
  const activeSlug = slug || 'introduction'
  const [open, setOpen] = useState(false)

  useEffect(() => {
    if (!open) return
    const prev = document.body.style.overflow
    document.body.style.overflow = 'hidden'
    return () => {
      document.body.style.overflow = prev
    }
  }, [open])

  return (
    <>
      <button
        type="button"
        onClick={() => setOpen(true)}
        aria-label="打开文档目录"
        className="lg:hidden fixed left-0 top-1/2 z-40 -translate-y-1/2 flex flex-col items-center gap-1 rounded-r-xl border border-l-0 border-border bg-surface/95 py-3 pl-1.5 pr-1 text-muted shadow-lg backdrop-blur"
      >
        <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" className="text-accent">
          <line x1="8" y1="6" x2="21" y2="6" />
          <line x1="8" y1="12" x2="21" y2="12" />
          <line x1="8" y1="18" x2="21" y2="18" />
          <line x1="3" y1="6" x2="3.01" y2="6" />
          <line x1="3" y1="12" x2="3.01" y2="12" />
          <line x1="3" y1="18" x2="3.01" y2="18" />
        </svg>
        <span className="text-[11px] leading-none [writing-mode:vertical-rl] tracking-widest">目录</span>
      </button>

      {open && (
        <div className="lg:hidden fixed inset-0 z-[60]">
          <div
            className="absolute inset-0 bg-black/40 backdrop-blur-[1px]"
            onClick={() => setOpen(false)}
          />
          <aside className="absolute left-0 top-0 flex h-full w-[82vw] max-w-xs flex-col border-r border-border bg-surface shadow-2xl">
            <div className="flex items-center justify-between border-b border-border px-4 py-3">
              <span className="text-sm font-semibold text-[rgb(var(--color-text))]">文档目录</span>
              <button
                type="button"
                onClick={() => setOpen(false)}
                aria-label="关闭文档目录"
                className="rounded-lg p-1.5 text-muted transition-colors hover:bg-surface hover:text-[rgb(var(--color-text))]"
              >
                <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2">
                  <line x1="18" y1="6" x2="6" y2="18" />
                  <line x1="6" y1="6" x2="18" y2="18" />
                </svg>
              </button>
            </div>
            <div className="flex-1 space-y-5 overflow-y-auto p-3">
              <SidebarGroups activeSlug={activeSlug} onNavigate={() => setOpen(false)} />
            </div>
          </aside>
        </div>
      )}

      <nav className="hidden lg:block w-64 flex-shrink-0 pr-4">
        <div className="sticky top-20 space-y-6 border-r border-border/60 pr-3">
          <SidebarGroups activeSlug={activeSlug} />
        </div>
      </nav>
    </>
  )
}
