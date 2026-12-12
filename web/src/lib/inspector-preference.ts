type InspectorPreference = { open: boolean; tab: 'members' | 'changes' }

function read(key: keyof InspectorPreference): unknown {
  try { return JSON.parse(localStorage.getItem(`wb.inspector.${key}`) ?? 'null') }
  catch { return null }
}

export function readInspectorPreference(): InspectorPreference {
  return { open: read('open') === true, tab: read('tab') === 'changes' ? 'changes' : 'members' }
}

export function writeInspectorPreference(patch: Partial<InspectorPreference>) {
  try {
    if (patch.tab !== undefined) localStorage.setItem('wb.inspector.tab', JSON.stringify(patch.tab))
    if (patch.open !== undefined) localStorage.setItem('wb.inspector.open', JSON.stringify(patch.open))
  } catch { /* Storage may be disabled. */ }
}
