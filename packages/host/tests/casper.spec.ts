/**
 * Unit tests for the Casper settlement rail, driven by a mocked fetch.
 * @vitest-environment node
 */

import { describe, expect, it, vi } from 'vitest'
import {
  CASPER_NETWORKS,
  casperAccountUrl,
  casperAuthorizationDigest,
  casperDeployUrl,
  createCasperFacilitator,
  createCasperPaymentPayload,
  decodeCasperPaymentHeader,
  encodeCasperPaymentHeader,
  formatCspr,
  getCasperNetwork,
  isCasperAddress,
  isCasperNetwork,
  parseCsprAmount,
  selectCasperRequirement,
} from '../src/casper.ts'
import type { CasperPaymentRequired, CasperSigner } from '../src/casper.ts'
import type { X402PaymentRequirement } from '../src/types.ts'

const NETWORK = 'casper:casper-test'
const INFO = CASPER_NETWORKS[NETWORK]
/** A valid Ed25519 account key: `01` + 64 hex. */
const PAYER = `01${'a'.repeat(64)}`
/** A valid secp256k1 account key: `02` + 66 hex. */
const PAY_TO = `02${'b'.repeat(66)}`
const EVM_ADDRESS = '0x0000000000000000000000000000000000000001'

/** A minimal Response the facilitator client accepts. */
function mockResponse(status: number, body: unknown): Response {
  return {
    ok: status >= 200 && status < 300,
    status,
    json: async () => body,
    text: async () => JSON.stringify(body),
  } as unknown as Response
}

/** The v2 exact-scheme Casper challenge a paid resource returns on 402. */
function paymentRequired(overrides: Partial<CasperPaymentRequired> = {}): CasperPaymentRequired {
  return {
    x402Version: 2,
    resource: { url: 'https://api.example.test/data', description: 'test data' },
    accepts: [{
      scheme: 'exact',
      network: NETWORK,
      asset: INFO.asset,
      maxAmountRequired: '2500000000',
      payTo: PAY_TO,
      maxTimeoutSeconds: 90,
      extra: { name: 'Wrapped CSPR', version: '1' },
    }],
    ...overrides,
  }
}

/** A deterministic signer standing in for the wallet's Casper key. */
function signer(publicKey = PAYER): CasperSigner {
  return { publicKey, sign: async (digest: string) => `01${Buffer.from(digest).toString('hex').slice(0, 128)}` }
}

/** The normalized requirement the payload builder consumes. */
function requirement(overrides: Partial<X402PaymentRequirement> = {}): X402PaymentRequirement {
  return {
    scheme: 'exact',
    network: NETWORK,
    amountRaw: '2500000000',
    amountUsdc: '2.50000',
    resource: 'https://api.example.test/data',
    description: 'test data',
    payTo: PAY_TO,
    maxTimeoutSeconds: 90,
    ...overrides,
  }
}

describe('casper network registry', () => {
  it('registers mainnet and testnet under their CAIP-2 identifiers', () => {
    expect(isCasperNetwork('casper:casper')).toBe(true)
    expect(isCasperNetwork('casper:casper-test')).toBe(true)
    expect(getCasperNetwork('casper:casper').chainName).toBe('casper')
    expect(getCasperNetwork('casper:casper-test').chainName).toBe('casper-test')
  })

  it('settles wCSPR with 9 decimals through the cspr.cloud facilitator', () => {
    for (const info of Object.values(CASPER_NETWORKS)) {
      expect(info.symbol).toBe('wCSPR')
      expect(info.decimals).toBe(9)
      expect(info.facilitator).toBe('https://x402-facilitator.cspr.cloud')
      expect(info.asset).toMatch(/^(?:[0-9a-f]{64})?$/)
    }
  })

  it('ships the verified testnet asset and leaves mainnet unpinned', () => {
    expect(CASPER_NETWORKS['casper:casper-test'].asset)
      .toBe('3d80df21ba4ee4d66a2a1f60c32570dd5685e4b279f6538162a5fd1314847c1e')
    expect(CASPER_NETWORKS['casper:casper'].asset).toBe('')
  })

  it('does not claim EVM networks', () => {
    expect(isCasperNetwork('eip155:8453')).toBe(false)
    expect(() => getCasperNetwork('eip155:8453')).toThrowError(/unsupported Casper network/)
    expect(() => getCasperNetwork('casper:casper-dev')).toThrowError(/unsupported Casper network/)
  })

  it('maps explorer links to cspr.live per network', () => {
    expect(casperDeployUrl('casper:casper', 'abc')).toBe('https://cspr.live/deploy/abc')
    expect(casperDeployUrl('casper:casper-test', 'abc')).toBe('https://testnet.cspr.live/deploy/abc')
    expect(casperAccountUrl('casper:casper-test', PAYER)).toBe(`https://testnet.cspr.live/account/${PAYER}`)
    expect(casperDeployUrl('eip155:8453', 'abc')).toBeUndefined()
    expect(casperAccountUrl('eip155:8453', EVM_ADDRESS)).toBeUndefined()
  })
})

describe('casper address validation', () => {
  it('accepts Ed25519 (01) and secp256k1 (02) account keys', () => {
    expect(isCasperAddress(PAYER)).toBe(true)
    expect(isCasperAddress(PAY_TO)).toBe(true)
    expect(isCasperAddress(`  ${PAYER}  `)).toBe(true)
    expect(isCasperAddress(PAYER.toUpperCase().replace(/^0/, '0'))).toBe(true)
  })

  it('rejects an EVM address on a Casper network with a pointed hint', () => {
    expect(isCasperAddress(EVM_ADDRESS)).toBe(false)
    expect(() => selectCasperRequirement(
      paymentRequired({ accepts: [{ ...paymentRequired().accepts[0]!, payTo: EVM_ADDRESS }] }),
      NETWORK,
    )).toThrowError(/That is an EVM address/)
  })

  it('rejects wrong-length and wrong-tag keys', () => {
    expect(isCasperAddress(`01${'a'.repeat(66)}`)).toBe(false)
    expect(isCasperAddress(`02${'a'.repeat(64)}`)).toBe(false)
    expect(isCasperAddress(`03${'a'.repeat(64)}`)).toBe(false)
    expect(isCasperAddress('')).toBe(false)
  })
})

describe('wCSPR amounts', () => {
  it('formats raw amounts with five fixed decimals at 9 decimals', () => {
    expect(formatCspr('2500000000', 9)).toBe('2.50000')
    expect(formatCspr('1000000000', 9)).toBe('1.00000')
    expect(formatCspr('10000', 9)).toBe('0.00001')
  })

  it('parses human amounts into the smallest unit', () => {
    expect(parseCsprAmount('2.5', 9)).toBe(2_500000000n)
    expect(parseCsprAmount('1', 9)).toBe(1_000000000n)
    expect(parseCsprAmount(' 0.000001 ', 9)).toBe(1_000n)
  })

  it('fails loud on malformed amounts', () => {
    expect(() => parseCsprAmount('1,25', 9)).toThrowError(/invalid wCSPR amount/)
    expect(() => parseCsprAmount('-1', 9)).toThrowError(/invalid wCSPR amount/)
    expect(() => parseCsprAmount('0x10', 9)).toThrowError(/invalid wCSPR amount/)
  })
})

describe('selectCasperRequirement', () => {
  it('normalizes a casper:casper-test challenge', () => {
    expect(selectCasperRequirement(paymentRequired(), NETWORK)).toEqual({
      scheme: 'exact',
      network: NETWORK,
      amountRaw: '2500000000',
      amountUsdc: '2.50000',
      resource: 'https://api.example.test/data',
      description: 'test data',
      payTo: PAY_TO,
      maxTimeoutSeconds: 90,
    })
  })

  it('refuses casper:casper until a mainnet settlement asset is configured', () => {
    const main = paymentRequired({
      accepts: [{
        ...paymentRequired().accepts[0]!,
        network: 'casper:casper',
        asset: 'e'.repeat(64),
      }],
    })
    try {
      selectCasperRequirement(main, 'casper:casper')
      expect.unreachable('should have thrown')
    } catch (error) {
      expect(error).toMatchObject({ code: 'asset-unsupported' })
      expect(String(error)).toMatch(/no settlement asset is configured/)
    }
  })

  it('tolerates the amount alias and defaults the timeout', () => {
    const accepts = { ...paymentRequired().accepts[0]! }
    delete accepts.maxAmountRequired
    delete accepts.maxTimeoutSeconds
    accepts.amount = '1000000000'
    const selected = selectCasperRequirement(paymentRequired({ accepts: [accepts] }), NETWORK)
    expect(selected.amountRaw).toBe('1000000000')
    expect(selected.maxTimeoutSeconds).toBe(60)
  })

  it('fails loud when the server asks for a network the wallet does not pay', () => {
    const other = paymentRequired({ accepts: [{ ...paymentRequired().accepts[0]!, network: 'eip155:8453' }] })
    try {
      selectCasperRequirement(other, NETWORK)
      expect.unreachable('should have thrown')
    } catch (error) {
      expect(error).toMatchObject({ code: 'network-unsupported' })
    }
  })

  it('fails loud when the server asks for an asset the wallet does not hold', () => {
    const other = paymentRequired({ accepts: [{ ...paymentRequired().accepts[0]!, asset: 'c'.repeat(64) }] })
    try {
      selectCasperRequirement(other, NETWORK)
      expect.unreachable('should have thrown')
    } catch (error) {
      expect(error).toMatchObject({ code: 'asset-unsupported' })
    }
  })

  it('fails loud for an unsupported scheme and for x402 v1', () => {
    const scheme = paymentRequired({ accepts: [{ ...paymentRequired().accepts[0]!, scheme: 'upto' }] })
    try {
      selectCasperRequirement(scheme, NETWORK)
      expect.unreachable('should have thrown')
    } catch (error) {
      expect(error).toMatchObject({ code: 'asset-unsupported' })
    }
    try {
      selectCasperRequirement(paymentRequired({ x402Version: 1 }), NETWORK)
      expect.unreachable('should have thrown')
    } catch (error) {
      expect(error).toMatchObject({ code: 'version-unsupported' })
    }
  })
})

describe('X-PAYMENT payload', () => {
  it('signs the canonical digest and round-trips through the header', async () => {
    const wallet = signer()
    const payload = await createCasperPaymentPayload({
      requirement: requirement(),
      signer: wallet,
      now: 1_700_000_000_000,
      nonce: 'f'.repeat(64),
    })
    expect(payload).toMatchObject({
      x402Version: 2,
      scheme: 'exact',
      network: NETWORK,
      payload: {
        from: PAYER,
        to: PAY_TO,
        amount: '2500000000',
        asset: INFO.asset,
        chainName: 'casper-test',
        validUntil: 1_700_000_000 + 90,
        nonce: 'f'.repeat(64),
      },
    })
    const header = encodeCasperPaymentHeader(payload)
    expect(header['X-PAYMENT']).toMatch(/^[A-Za-z0-9+/=]+$/)
    expect(decodeCasperPaymentHeader(header['X-PAYMENT']!)).toEqual(payload)
  })

  it('signs exactly the key-sorted authorization digest', async () => {
    const seen: string[] = []
    const wallet: CasperSigner = {
      publicKey: PAYER,
      sign: async (digest) => {
        seen.push(digest)
        return `01${'d'.repeat(128)}`
      },
    }
    await createCasperPaymentPayload({ requirement: requirement(), signer: wallet, now: 0, nonce: '00' })
    expect(seen[0]).toBe(casperAuthorizationDigest({
      from: PAYER,
      to: PAY_TO,
      amount: '2500000000',
      asset: INFO.asset,
      chainName: 'casper-test',
      validUntil: 90,
      nonce: '00',
    }))
    expect(seen[0]).toBe(
      `{"amount":"2500000000","asset":"${INFO.asset}","chainName":"casper-test",`
      + `"from":"${PAYER}","nonce":"00","to":"${PAY_TO}","validUntil":90}`,
    )
  })

  it('generates a distinct 32-byte nonce when none is supplied', async () => {
    const one = await createCasperPaymentPayload({ requirement: requirement(), signer: signer() })
    const two = await createCasperPaymentPayload({ requirement: requirement(), signer: signer() })
    expect(one.payload.nonce).toMatch(/^[0-9a-f]{64}$/)
    expect(one.payload.nonce).not.toBe(two.payload.nonce)
  })

  it('refuses to sign for an EVM payer key or a non-positive amount', async () => {
    await expect(createCasperPaymentPayload({ requirement: requirement(), signer: signer(EVM_ADDRESS) }))
      .rejects.toMatchObject({ code: 'invalid-wallet' })
    await expect(createCasperPaymentPayload({ requirement: requirement({ amountRaw: '0' }), signer: signer() }))
      .rejects.toMatchObject({ code: 'invalid-amount' })
  })

  it('refuses to sign for a non-Casper network', async () => {
    await expect(createCasperPaymentPayload({ requirement: requirement({ network: 'eip155:8453' }), signer: signer() }))
      .rejects.toMatchObject({ code: 'network-unsupported' })
  })
})

describe('facilitator', () => {
  it('posts the payload and requirement to /verify and reports validity', async () => {
    const fetchImpl = vi.fn(async () => mockResponse(200, { isValid: true, payer: PAYER }))
    const facilitator = createCasperFacilitator({ fetch: fetchImpl as unknown as typeof fetch, network: NETWORK })
    const payload = await createCasperPaymentPayload({ requirement: requirement(), signer: signer(), nonce: 'ab' })
    expect(await facilitator.verify(payload, requirement())).toEqual({ isValid: true, payer: PAYER })
    const [url, init] = fetchImpl.mock.calls[0] as unknown as [string, RequestInit]
    expect(url).toBe('https://x402-facilitator.cspr.cloud/verify')
    expect(init.method).toBe('POST')
    expect(JSON.parse(init.body as string)).toMatchObject({
      x402Version: 2,
      paymentPayload: { network: NETWORK, scheme: 'exact' },
      paymentRequirements: { maxAmountRequired: '2500000000', asset: INFO.asset, payTo: PAY_TO },
    })
  })

  it('relays an invalid verdict without throwing', async () => {
    const fetchImpl = vi.fn(async () => mockResponse(200, { isValid: false, invalidReason: 'insufficient_funds' }))
    const facilitator = createCasperFacilitator({ fetch: fetchImpl as unknown as typeof fetch, network: NETWORK })
    const payload = await createCasperPaymentPayload({ requirement: requirement(), signer: signer(), nonce: 'ab' })
    expect(await facilitator.verify(payload, requirement())).toMatchObject({ isValid: false, invalidReason: 'insufficient_funds' })
  })

  it('returns the deploy hash from a successful /settle', async () => {
    const fetchImpl = vi.fn(async () => mockResponse(200, { success: true, transaction: 'deadbeef', network: NETWORK, payer: PAYER }))
    const facilitator = createCasperFacilitator({ fetch: fetchImpl as unknown as typeof fetch, network: NETWORK })
    const payload = await createCasperPaymentPayload({ requirement: requirement(), signer: signer(), nonce: 'ab' })
    const settled = await facilitator.settle(payload, requirement())
    expect(settled.transaction).toBe('deadbeef')
    expect(casperDeployUrl(NETWORK, settled.transaction!)).toBe('https://testnet.cspr.live/deploy/deadbeef')
    expect((fetchImpl.mock.calls[0] as unknown as [string])[0]).toBe('https://x402-facilitator.cspr.cloud/settle')
  })

  it('fails loud when settlement is rejected', async () => {
    const fetchImpl = vi.fn(async () => mockResponse(200, { success: false, errorReason: 'authorization_expired' }))
    const facilitator = createCasperFacilitator({ fetch: fetchImpl as unknown as typeof fetch, network: NETWORK })
    const payload = await createCasperPaymentPayload({ requirement: requirement(), signer: signer(), nonce: 'ab' })
    await expect(facilitator.settle(payload, requirement())).rejects.toMatchObject({
      code: 'transfer-failed',
      message: 'Casper settlement failed: authorization_expired',
    })
  })

  it('fails loud on a facilitator HTTP error and on a transport error', async () => {
    const http = createCasperFacilitator({
      fetch: (async () => mockResponse(503, {})) as unknown as typeof fetch,
      network: NETWORK,
    })
    const payload = await createCasperPaymentPayload({ requirement: requirement(), signer: signer(), nonce: 'ab' })
    await expect(http.verify(payload, requirement())).rejects.toMatchObject({ code: 'transfer-failed' })

    const down = createCasperFacilitator({
      fetch: (async () => {
        throw new Error('ECONNREFUSED')
      }) as unknown as typeof fetch,
      network: NETWORK,
    })
    await expect(down.settle(payload, requirement())).rejects.toMatchObject({ code: 'transfer-failed' })
  })

  it('honours a facilitator override and lists supported kinds', async () => {
    const fetchImpl = vi.fn(async () => mockResponse(200, { kinds: [{ scheme: 'exact', network: NETWORK }] }))
    const facilitator = createCasperFacilitator({
      fetch: fetchImpl as unknown as typeof fetch,
      network: NETWORK,
      baseUrl: 'https://facilitator.internal.test/',
    })
    expect(await facilitator.supported()).toEqual([{ scheme: 'exact', network: NETWORK }])
    expect((fetchImpl.mock.calls[0] as unknown as [string])[0]).toBe('https://facilitator.internal.test/supported')
  })

  it('reports an empty kind list when /supported omits it', async () => {
    const facilitator = createCasperFacilitator({
      fetch: (async () => mockResponse(200, {})) as unknown as typeof fetch,
      network: NETWORK,
    })
    expect(await facilitator.supported()).toEqual([])
  })

  it('fails loud when /supported answers an HTTP error', async () => {
    const facilitator = createCasperFacilitator({
      fetch: (async () => mockResponse(500, {})) as unknown as typeof fetch,
      network: NETWORK,
    })
    await expect(facilitator.supported()).rejects.toMatchObject({ code: 'transfer-failed' })
  })

  it('refuses to build a facilitator for a non-Casper network', () => {
    expect(() => createCasperFacilitator({ fetch, network: 'eip155:8453' })).toThrowError(/unsupported Casper network/)
  })
})
