import { expect, it, vi } from 'vitest'
import { createAdapterHubPublisher } from '../adapter-hub-publisher.js'

vi.mock('../adapter-publish-package.js', () => ({
  prepareAdapterPublishPackage: async (bytes: Buffer) => ({
    bytes, name: 'fixture-adapter', version: '1.0.0', description: 'Fixture', commands: [], sha256: `sha256:${'a'.repeat(64)}`,
  }),
  prepareInstalledAdapterPublishPackage: vi.fn(),
}))

it('hands the exact preview to the desktop session only once without a remote request', async () => {
  const request = vi.fn<typeof fetch>()
  const publisher = createAdapterHubPublisher('https://example.com/hub', request)
  const bytes = Buffer.from('synthetic preview')
  const preview = await publisher.preview(bytes)
  expect(() => publisher.takeSessionPackage('not-the-preview')).toThrow()
  const pkg = publisher.takeSessionPackage(preview.upload_id)
  expect(pkg.bytes).toEqual(bytes)
  expect(pkg.name).toBe(preview.name)
  expect(() => publisher.takeSessionPackage(preview.upload_id)).toThrow()
  expect(request).not.toHaveBeenCalled()
})

it('previews locally, keeps the desktop credential private, and publishes the confirmed package after a restart', async () => {
  const deviceCode = 'd'.repeat(43)
  const pat = `ahd_${'t'.repeat(32)}`
  let saved: string | undefined
  const credential = {
    getPassword: () => saved ?? null,
    setPassword: (value: string) => { saved = value },
    deletePassword: () => { saved = undefined; return true },
  }
  const endpoint = 'https://example.com/adapterhub'
  const bytes = Buffer.from('fixture bytes')
  const request = vi.fn<typeof fetch>(async (url, init) => {
    const path = new URL(String(url)).pathname
    expect(init?.redirect).toBe('error')
    const authorization = new Headers(init?.headers).get('Authorization')
    if (path.endsWith('/start')) return Response.json({ device_code: deviceCode, user_code: 'ABCD-EFGH', verification_uri_complete: 'api/v1/desktop/device/verify?request=fixture', expires_in: 300, interval: 5 })
    if (path.endsWith('/poll')) return Response.json({ status: 'confirmed', token: pat, expires_at: Date.now() + 60000, userid: 'fixture-user' })
    expect(authorization).toBe(`Bearer ${pat}`)
    if (path.endsWith('/session')) return Response.json(init?.method === 'DELETE' ? { ok: true } : { userid: 'fixture-user', expires_at: Date.now() + 60000 })
    if (path.endsWith('/publish-preflight')) return Response.json({ authorized: true, items: [{ name: 'fixture-adapter', version: '1.0.0', status: 'publishable' }] })
    expect(Buffer.from(init?.body as Uint8Array)).toEqual(bytes)
    return Response.json({ ok: true, name: 'fixture-adapter', version: '1.0.0', owner: 'fixture-user' })
  })
  const publisher = createAdapterHubPublisher(endpoint, request, credential)
  const preview = await publisher.preview(bytes)
  expect(request).not.toHaveBeenCalled()
  await expect(publisher.publish(preview.upload_id)).rejects.toMatchObject({ status: 401 })
  const qr = await publisher.start()
  expect(qr.verification_uri_complete).toBe(`${endpoint}/api/v1/desktop/device/verify?request=fixture`)
  expect(qr).not.toHaveProperty('device_code')
  expect(await publisher.poll()).not.toHaveProperty('token')
  const restarted = createAdapterHubPublisher(endpoint, request, credential)
  expect(await restarted.status()).toMatchObject({ available: true, userid: 'fixture-user' })
  await expect(restarted.publish(preview.upload_id)).rejects.toMatchObject({ status: 409 })
  const next = await restarted.preview(bytes)
  expect(await restarted.publish(next.upload_id)).toMatchObject({ name: 'fixture-adapter', version: '1.0.0', userid: 'fixture-user', detailUrl: `${endpoint}/sites/fixture-adapter` })
  await expect(restarted.publish(next.upload_id)).rejects.toMatchObject({ status: 409 })
  await restarted.logout()
  expect(saved).toBeUndefined()
})
