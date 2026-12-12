import type { ReactNode } from 'react'

const paths: Record<string, ReactNode> = {
  brand: <><path d="M3 5a2 2 0 0 1 2-2h10a2 2 0 0 1 2 2v7a2 2 0 0 1-2 2H8l-5 4V5Z"/><path d="M11 18h5l5 3V10a2 2 0 0 0-2-2M7 7h6m-6 3h4"/></>,
  plus: <path d="M12 5v14M5 12h14"/>,
  room: <path d="M4 5h16v11H9l-5 4V5Zm4 4h8m-8 3h5"/>,
  history: <><path d="M3 12a9 9 0 1 1 2.7 6.4M3 5v7h7"/><path d="M12 7v5l3 2"/></>,
  folder: <path d="M3 5h7l2 2h9v12H3V5Z"/>,
  lock: <><rect x="5" y="10" width="14" height="10" rx="2"/><path d="M8 10V7a4 4 0 0 1 8 0v3m-4 4v2"/></>,
  members: <><circle cx="9" cy="8" r="3"/><path d="M3 19v-2a4 4 0 0 1 4-4h4a4 4 0 0 1 4 4v2m2-14a3 3 0 0 1 0 6m1 2a4 4 0 0 1 3 4v2"/></>,
  quota: <><path d="M3 19h18M6 15v-4m6 4V5m6 10V8"/></>,
  panel: <><rect x="3" y="4" width="18" height="16" rx="2"/><path d="M9 4v16"/></>,
  chevron: <path d="m6 9 6 6 6-6"/>,
  close: <path d="m6 6 12 12M18 6 6 18"/>,
  send: <path d="M12 20V4m-6 6 6-6 6 6"/>,
  copy: <><rect x="8" y="8" width="12" height="12" rx="2"/><path d="M16 8V6a2 2 0 0 0-2-2H6a2 2 0 0 0-2 2v8a2 2 0 0 0 2 2h2"/></>,
  search: <><circle cx="10" cy="10" r="5.5"/><path d="m14 14 5 5"/></>,
  external: <path d="M14 4h6v6m0-6-9 9m6-1v7H5V7h7"/>,
  settings: <><path d="M4 7h16M4 17h16"/><circle cx="9" cy="7" r="2" fill="var(--surface)"/><circle cx="15" cy="17" r="2" fill="var(--surface)"/></>,
  gear: <><path d="m11 3-.6 2.3-1.8.8-2.1-1.2-2 2L5.7 9l-.8 1.8-2.4.6v2.8l2.4.6.8 1.8-1.2 2.1 2 2 2.1-1.2 1.8.8.6 2.4h2.8l.6-2.4 1.8-.8 2.1 1.2 2-2-1.2-2.1.8-1.8 2.4-.6v-2.8l-2.4-.6-.8-1.8 1.2-2.1-2-2-2.1 1.2-1.8-.8L13.8 3Z" transform="translate(0 -1)"/><circle cx="12.4" cy="11.8" r="3"/></>,
  glm: <><path d="M12 3 4 7.5v9L12 21l8-4.5v-9L12 3Z"/><path d="m4 7.5 8 4.5 8-4.5M12 12v9m-4-6 4 2.25 4-2.25"/></>,
  gateway: <><rect x="8" y="5" width="8" height="14" rx="2"/><path d="M3 9h5m-5 6h5m8-6h5m-5 6h5m-10-3h2"/></>,
  trash: <path d="M4 7h16M9 7V4h6v3m3 0-.7 12a1 1 0 0 1-1 1H7.7a1 1 0 0 1-1-1L6 7m4 4v5m4-5v5"/>,
  reply: <path d="M10 7 5 12l5 5m-5-5h9a5 5 0 0 1 5 5"/>,
}

export function listIconNames() {
  return Object.keys(paths)
}

export function Icon({ name, size = 18 }: { name: keyof typeof paths; size?: number }) {
  return <svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.65" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">{paths[name]}</svg>
}
