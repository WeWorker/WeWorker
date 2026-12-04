// A successful new release attributes that version, not every Adapter to the signed-in user.
const releases = new Map()
const key = (name, version) => JSON.stringify([name, version])

export function rememberPublishedAdapter(receipt) {
  if (!receipt?.duplicate && receipt?.name && receipt.version && typeof receipt.userid === 'string' && receipt.userid.trim()) {
    releases.set(key(receipt.name, receipt.version), receipt.userid.trim())
  }
}

export function publishedAdapterUser(name, version) {
  return releases.get(key(name, version))
}
