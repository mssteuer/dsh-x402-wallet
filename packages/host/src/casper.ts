/**
 * Casper Network settlement rail for x402: network registry, address and amount
 * validation, X-PAYMENT payload construction, and the facilitator client that
 * verifies and settles a wallet-signed transfer authorization.
 *
 * Casper mirrors the EVM `exact` scheme conceptually — the wallet signs a
 * transfer authorization off-chain and a facilitator broadcasts it, so the
 * payer never needs gas — but the signature is a Casper Ed25519/secp256k1
 * signature over the authorization digest rather than EIP-712 typed data, and
 * the settlement asset is wCSPR (a CEP-18 token) instead of USDC.
 *
 * All network access goes through an injected fetch so unit tests run without
 * sockets, matching `./protocol.ts`.
 * @module @danielng23/dsh-x402/casper
 */

import { Buffer } from 'node:buffer'
import { X402Error } from './protocol.ts'
import type { X402PaymentRequirement } from './types.ts'

/** CAIP-2 identifier of one supported Casper network. */
export type CasperNetwork = 'casper:casper' | 'casper:casper-test'

/** Static facts about one Casper network the wallet can settle on. */
export interface CasperNetworkInfo {
  /** CAIP-2 network identifier. */
  network: CasperNetwork
  /** Casper chain name carried inside the signed authorization. */
  chainName: string
  /** Default x402 facilitator that verifies and settles payments. */
  facilitator: string
  /**
   * Default settlement asset: the wCSPR CEP-18 contract package hash. Empty
   * when the canonical hash for that network is not pinned yet, in which case
   * payments are refused rather than sent to a guessed contract.
   */
  asset: string
  /** Human asset ticker used in model-facing messages. */
  symbol: string
  /** wCSPR decimals; CEP-18 Wrapped CSPR uses 9, unlike USDC's 6. */
  decimals: number
  /** Block-explorer base URL for deploy and account links. */
  explorer: string
  /** Faucet URL, for testnets only. */
  faucet?: string
}

/** Every Casper network this plugin can pay on, keyed by CAIP-2 identifier. */
export const CASPER_NETWORKS: Readonly<Record<CasperNetwork, CasperNetworkInfo>> = {
  'casper:casper': {
    network: 'casper:casper',
    chainName: 'casper',
    facilitator: 'https://x402-facilitator.cspr.cloud',
    // Intentionally unpinned: the canonical mainnet Wrapped CSPR package hash
    // is confirmed per deployment, and paying a guessed contract loses funds.
    // Set it in config to enable mainnet; until then the rail fails loud.
    asset: '',
    symbol: 'wCSPR',
    decimals: 9,
    explorer: 'https://cspr.live',
  },
  'casper:casper-test': {
    network: 'casper:casper-test',
    chainName: 'casper-test',
    facilitator: 'https://x402-facilitator.cspr.cloud',
    // Wrapped CSPR on Casper testnet, verified on-chain: 9 decimals, CEP-18
    // `transfer_with_authorization` present.
    asset: '3d80df21ba4ee4d66a2a1f60c32570dd5685e4b279f6538162a5fd1314847c1e',
    symbol: 'wCSPR',
    decimals: 9,
    explorer: 'https://testnet.cspr.live',
    faucet: 'https://testnet.cspr.live/tools/faucet',
  },
}

/**
 * A Casper account key: a one-byte algorithm tag (`01` Ed25519, `02` secp256k1)
 * followed by the hex-encoded public key. Deliberately not the EVM `0x`+40-hex
 * shape, so an address pasted from the wrong rail fails loud.
 */
const CASPER_ADDRESS = /^0(?:1[0-9a-fA-F]{64}|2[0-9a-fA-F]{66})$/

/** Contract package hashes are bare 32-byte hex, optionally `hash-` prefixed. */
const CASPER_CONTRACT_HASH = /^(?:hash-)?[0-9a-fA-F]{64}$/

/**
 * Whether one CAIP-2 identifier names a Casper network this plugin supports.
 * @param network - CAIP-2 network identifier from config or a 402 challenge.
 * @returns true when the network resolves to a `CasperNetworkInfo`.
 */
export function isCasperNetwork(network: string): network is CasperNetwork {
  return Object.hasOwn(CASPER_NETWORKS, network)
}

/**
 * Look up one Casper network's static facts, failing loud when unsupported.
 * @param network - CAIP-2 network identifier.
 * @returns the network info; throws `network-unsupported` for anything else.
 */
export function getCasperNetwork(network: string): CasperNetworkInfo {
  if (!isCasperNetwork(network)) {
    const known = Object.keys(CASPER_NETWORKS).join(', ')
    throw new X402Error('network-unsupported', `unsupported Casper network ${network}; this plugin pays ${known}.`)
  }
  return CASPER_NETWORKS[network]
}

/**
 * Whether one string is a well-formed Casper account key.
 * @param address - candidate account key.
 * @returns true for `01` + 64 hex (Ed25519) or `02` + 66 hex (secp256k1).
 */
export function isCasperAddress(address: string): boolean {
  return CASPER_ADDRESS.test(address.trim())
}

/**
 * Assert one string is a Casper account key, with a message that names the
 * likely mistake when an EVM address arrives on a Casper network.
 * @param address - candidate account key.
 * @returns the trimmed account key; throws `invalid-wallet` otherwise.
 */
export function assertCasperAddress(address: string): string {
  const trimmed = address.trim()
  if (isCasperAddress(trimmed)) return trimmed
  const hint = trimmed.startsWith('0x')
    ? ' That is an EVM address; Casper account keys start with 01 (Ed25519) or 02 (secp256k1) and carry no 0x prefix.'
    : ''
  throw new X402Error('invalid-wallet', `invalid Casper account key "${address}".${hint}`)
}

/**
 * Parse a human wCSPR amount into motes-style smallest units.
 * @param amount - decimal string, e.g. `1.25`.
 * @param decimals - token decimals; wCSPR uses 18.
 * @returns the raw amount; throws `invalid-amount` on malformed input.
 */
export function parseCsprAmount(amount: string, decimals: number): bigint {
  const match = /^(\d+)(?:\.(\d+))?$/.exec(amount.trim())
  if (match === null) throw new X402Error('invalid-amount', `invalid wCSPR amount "${amount}" — use a plain decimal like 1.25`)
  const whole = BigInt(match[1] ?? '0')
  const fraction = (match[2] ?? '').padEnd(decimals, '0').slice(0, decimals)
  const fractionValue = fraction.length === 0 ? 0n : BigInt(fraction)
  return whole * 10n ** BigInt(decimals) + fractionValue
}

/**
 * Format a raw wCSPR amount as a fixed five-fraction-digit string.
 * @param raw - amount in the token's smallest unit.
 * @param decimals - token decimals; wCSPR uses 18.
 * @returns a five-fraction-digit wCSPR string, e.g. `1.25000`.
 */
export function formatCspr(raw: string, decimals: number): string {
  const value = BigInt(raw)
  const scale = 10n ** BigInt(decimals)
  const whole = value / scale
  const fraction = value % scale
  return `${whole}.${fraction.toString().padStart(decimals, '0').slice(0, 5)}`
}

/** One `accepts` entry of an x402 v2 challenge, as the wire carries it. */
export interface CasperPaymentRequirements {
  /** Payment scheme; Casper implements `exact`. */
  scheme: string
  /** CAIP-2 network the payment settles on. */
  network: string
  /** Largest raw amount the resource will charge. */
  maxAmountRequired?: string
  /** Alias some servers emit instead of `maxAmountRequired`. */
  amount?: string
  /** CEP-18 contract package hash of the settlement asset. */
  asset: string
  /** Casper account key that receives the payment. */
  payTo: string
  /** Resource being paid for. */
  resource?: string
  /** What the resource provides. */
  description?: string
  /** Response media type the resource returns. */
  mimeType?: string
  /** Seconds the payment authorization stays valid. */
  maxTimeoutSeconds?: number
  /** Scheme-specific extras, e.g. the asset name and version. */
  extra?: Record<string, unknown>
}

/** An x402 v2 challenge body restricted to the fields the Casper rail reads. */
export interface CasperPaymentRequired {
  /** Protocol version; the plugin pays v2. */
  x402Version: number
  /** Every requirement the server would accept. */
  accepts: CasperPaymentRequirements[]
  /** Resource metadata, when the server nests it (v2 style). */
  resource?: { url: string; description?: string }
}

/** The default authorization validity when the server does not state one. */
const DEFAULT_TIMEOUT_SECONDS = 60

/** The raw amount of one requirement, tolerating either wire field name. */
function requirementAmount(accepts: CasperPaymentRequirements): string {
  const amount = accepts.maxAmountRequired ?? accepts.amount
  if (amount === undefined) {
    throw new X402Error('invalid-amount', 'Casper requirement carries no maxAmountRequired.')
  }
  return amount
}

/** Compare two CEP-18 package hashes, ignoring case and the `hash-` prefix. */
function sameAsset(left: string, right: string): boolean {
  const strip = (value: string) => value.trim().toLowerCase().replace(/^hash-/, '')
  return strip(left) === strip(right)
}

/**
 * Pick the one Casper requirement this wallet can pay, or fail loud.
 * @param required - the parsed 402 challenge body.
 * @param network - CAIP-2 Casper network the wallet is configured for.
 * @returns the normalized requirement shared with the model and approval UI.
 */
export function selectCasperRequirement(required: CasperPaymentRequired, network: string): X402PaymentRequirement {
  const info = getCasperNetwork(network)
  if (required.x402Version !== 2) {
    throw new X402Error(
      'version-unsupported',
      `this server speaks x402 v${required.x402Version}; the plugin pays x402 v2. `,
    )
  }
  const matches = required.accepts.filter(accepts => accepts.network === info.network)
  if (matches.length === 0) {
    const offered = [...new Set(required.accepts.map(accepts => accepts.network))].join(', ')
    throw new X402Error(
      'network-unsupported',
      `server accepts payment on ${offered}; the wallet is configured for ${info.network}.`,
    )
  }
  const chosen = matches[0]
  /* v8 ignore next 1 -- the length check above guarantees a first element; TS cannot narrow indexing. */
  if (chosen === undefined) throw new X402Error('network-unsupported', 'server accepted no payable requirement.')
  if (chosen.scheme !== 'exact') {
    throw new X402Error('asset-unsupported', `server wants scheme ${chosen.scheme}; the Casper rail implements exact.`)
  }
  if (info.asset.length === 0) {
    throw new X402Error(
      'asset-unsupported',
      `no settlement asset is configured for ${info.network}; set the wCSPR CEP-18 package hash before paying on this network.`,
    )
  }
  if (!sameAsset(chosen.asset, info.asset)) {
    throw new X402Error(
      'asset-unsupported',
      `server wants asset ${chosen.asset}; the wallet pays the ${info.network} default ${info.asset}.`,
    )
  }
  if (!CASPER_CONTRACT_HASH.test(chosen.asset.trim())) {
    throw new X402Error('asset-unsupported', `asset ${chosen.asset} is not a CEP-18 contract package hash.`)
  }
  const amountRaw = requirementAmount(chosen)
  return {
    scheme: chosen.scheme,
    network: chosen.network,
    amountRaw,
    amountUsdc: formatCspr(amountRaw, info.decimals),
    resource: chosen.resource ?? required.resource?.url ?? '',
    description: chosen.description ?? required.resource?.description ?? 'x402 resource',
    payTo: assertCasperAddress(chosen.payTo),
    maxTimeoutSeconds: chosen.maxTimeoutSeconds ?? DEFAULT_TIMEOUT_SECONDS,
  }
}

/** The wallet-signed transfer authorization carried inside an X-PAYMENT header. */
export interface CasperExactPayload {
  /** Payer account key (`01`/`02` prefixed hex public key). */
  from: string
  /** Recipient account key, copied from the requirement. */
  to: string
  /** Raw wCSPR amount in the token's smallest unit. */
  amount: string
  /** CEP-18 contract package hash of the settlement asset. */
  asset: string
  /** Casper chain name the authorization is bound to. */
  chainName: string
  /** Unix seconds after which the facilitator must reject the authorization. */
  validUntil: number
  /** Replay-protection nonce, hex-encoded. */
  nonce: string
  /** Hex signature over the authorization digest, algorithm-tagged like the key. */
  signature: string
}

/** An x402 v2 payment payload restricted to the Casper `exact` scheme. */
export interface CasperPaymentPayload {
  /** Protocol version; always 2. */
  x402Version: 2
  /** Payment scheme; always `exact`. */
  scheme: 'exact'
  /** CAIP-2 network the payment settles on. */
  network: CasperNetwork
  /** The wallet-signed transfer authorization. */
  payload: CasperExactPayload
}

/** Signs the authorization digest with the wallet's Casper key. */
export interface CasperSigner {
  /** Payer account key (`01`/`02` prefixed hex public key). */
  publicKey: string
  /**
   * Sign one canonical authorization digest.
   * @param digest - canonical JSON of the unsigned authorization.
   * @returns the algorithm-tagged hex signature.
   */
  sign: (digest: string) => Promise<string>
}

/**
 * The canonical, key-sorted JSON of one unsigned authorization; both the wallet
 * and the facilitator must hash exactly these bytes.
 * @param payload - the authorization without its signature.
 * @returns the canonical JSON string that is signed.
 */
export function casperAuthorizationDigest(payload: Omit<CasperExactPayload, 'signature'>): string {
  return JSON.stringify({
    amount: payload.amount,
    asset: payload.asset,
    chainName: payload.chainName,
    from: payload.from,
    nonce: payload.nonce,
    to: payload.to,
    validUntil: payload.validUntil,
  })
}

/** Inputs of one payload build; `now` and `nonce` are injected so tests are deterministic. */
export interface CasperPayloadInputs {
  /** The requirement selected from the 402 challenge. */
  requirement: X402PaymentRequirement
  /** The wallet signer. */
  signer: CasperSigner
  /** Current epoch milliseconds; defaults to `Date.now()`. */
  now?: number
  /** Replay nonce; defaults to a random 32-byte hex value. */
  nonce?: string
}

/**
 * Build and sign the Casper `exact` payment payload for one requirement.
 * @param inputs - requirement, signer, and optional deterministic clock/nonce.
 * @returns the x402 v2 payload ready for `encodeCasperPaymentHeader`.
 */
export async function createCasperPaymentPayload(inputs: CasperPayloadInputs): Promise<CasperPaymentPayload> {
  const { requirement, signer } = inputs
  const info = getCasperNetwork(requirement.network)
  if (info.asset.length === 0) {
    throw new X402Error(
      'asset-unsupported',
      `no settlement asset is configured for ${info.network}; set the wCSPR CEP-18 package hash before paying on this network.`,
    )
  }
  const from = assertCasperAddress(signer.publicKey)
  const to = assertCasperAddress(requirement.payTo)
  if (BigInt(requirement.amountRaw) <= 0n) {
    throw new X402Error('invalid-amount', `Casper payment amount must be positive, got ${requirement.amountRaw}`)
  }
  const now = inputs.now ?? Date.now()
  const nonce = inputs.nonce ?? randomNonce()
  const unsigned = {
    from,
    to,
    amount: requirement.amountRaw,
    asset: info.asset,
    chainName: info.chainName,
    validUntil: Math.floor(now / 1000) + requirement.maxTimeoutSeconds,
    nonce,
  }
  const signature = await signer.sign(casperAuthorizationDigest(unsigned))
  return { x402Version: 2, scheme: 'exact', network: info.network, payload: { ...unsigned, signature } }
}

/** A random 32-byte replay nonce, hex-encoded. */
function randomNonce(): string {
  const bytes = new Uint8Array(32)
  crypto.getRandomValues(bytes)
  return [...bytes].map(byte => byte.toString(16).padStart(2, '0')).join('')
}

/**
 * Base64-encode one payload into the `X-PAYMENT` request header.
 * @param payload - the signed Casper payment payload.
 * @returns the header record to merge into the paid request.
 */
export function encodeCasperPaymentHeader(payload: CasperPaymentPayload): Record<string, string> {
  return { 'X-PAYMENT': Buffer.from(JSON.stringify(payload), 'utf8').toString('base64') }
}

/**
 * Decode an `X-PAYMENT` header back into a payload; the inverse used by tests
 * and by anyone inspecting a request the plugin sent.
 * @param header - base64 header value.
 * @returns the decoded payload.
 */
export function decodeCasperPaymentHeader(header: string): CasperPaymentPayload {
  return JSON.parse(Buffer.from(header, 'base64').toString('utf8')) as CasperPaymentPayload
}

/** The facilitator's verdict on one payload, before any state changes. */
export interface CasperVerifyResult {
  /** Whether the authorization is well-formed, funded, and unexpired. */
  isValid: boolean
  /** Machine-readable reason when invalid. */
  invalidReason?: string
  /** Payer account key the facilitator recovered from the signature. */
  payer?: string
}

/** The facilitator's report after broadcasting the settlement deploy. */
export interface CasperSettleResult {
  /** Whether the deploy executed successfully. */
  success: boolean
  /** Casper deploy hash, when one was broadcast. */
  transaction?: string
  /** CAIP-2 network the deploy landed on. */
  network?: string
  /** Payer account key. */
  payer?: string
  /** Machine-readable reason when the settlement failed. */
  errorReason?: string
}

/** The facilitator surface the Casper rail and its tests share. */
export interface CasperFacilitator {
  /** Ask the facilitator to validate one payload against its requirement. */
  verify(payload: CasperPaymentPayload, requirement: X402PaymentRequirement): Promise<CasperVerifyResult>
  /** Ask the facilitator to broadcast and confirm the settlement deploy. */
  settle(payload: CasperPaymentPayload, requirement: X402PaymentRequirement): Promise<CasperSettleResult>
  /** List the scheme/network pairs the facilitator currently settles. */
  supported(): Promise<Array<{ scheme: string; network: string }>>
}

/** Injectable inputs that keep the facilitator client socket-free in tests. */
export interface CasperFacilitatorDeps {
  /** Fetch implementation; production uses the host global. */
  fetch: typeof fetch
  /** Facilitator base URL; defaults to the network's published facilitator. */
  baseUrl?: string
  /** CAIP-2 Casper network the wallet pays on. */
  network: string
}

/** Per-facilitator-call timeout: a hung facilitator must not stall a paid call. */
const FACILITATOR_TIMEOUT_MS = 20_000

/**
 * Create the Casper facilitator client for one network.
 * @param deps - fetch, network, and an optional facilitator override.
 * @returns the verify/settle/supported surface.
 */
export function createCasperFacilitator(deps: CasperFacilitatorDeps): CasperFacilitator {
  const info = getCasperNetwork(deps.network)
  const baseUrl = (deps.baseUrl ?? info.facilitator).replace(/\/+$/, '')

  /** POST one JSON body to a facilitator endpoint and parse the JSON reply. */
  async function post<T>(path: string, body: unknown): Promise<T> {
    let response: Response
    try {
      response = await deps.fetch(`${baseUrl}${path}`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(body),
        signal: AbortSignal.timeout(FACILITATOR_TIMEOUT_MS),
      })
    } catch (error) {
      if (error instanceof Error && error.name === 'TimeoutError') {
        throw new X402Error('transfer-failed', `Casper facilitator ${path} timed out after ${FACILITATOR_TIMEOUT_MS}ms`)
      }
      throw new X402Error('transfer-failed', `Casper facilitator ${path} failed: ${error instanceof Error ? error.message : String(error)}`)
    }
    if (!response.ok) {
      throw new X402Error('transfer-failed', `Casper facilitator ${path} answered HTTP ${response.status}`)
    }
    return await response.json() as T
  }

  /** The wire shape both /verify and /settle expect. */
  function envelope(payload: CasperPaymentPayload, requirement: X402PaymentRequirement) {
    return {
      x402Version: 2,
      paymentPayload: payload,
      paymentRequirements: {
        scheme: requirement.scheme,
        network: requirement.network,
        maxAmountRequired: requirement.amountRaw,
        asset: info.asset,
        payTo: requirement.payTo,
        resource: requirement.resource,
        description: requirement.description,
        mimeType: 'application/json',
        maxTimeoutSeconds: requirement.maxTimeoutSeconds,
      },
    }
  }

  return {
    async verify(payload, requirement) {
      return await post<CasperVerifyResult>('/verify', envelope(payload, requirement))
    },

    async settle(payload, requirement) {
      const result = await post<CasperSettleResult>('/settle', envelope(payload, requirement))
      if (!result.success) {
        throw new X402Error('transfer-failed', `Casper settlement failed: ${result.errorReason ?? 'unknown reason'}`)
      }
      return result
    },

    async supported() {
      const result = await (async () => {
        const response = await deps.fetch(`${baseUrl}/supported`, {
          method: 'GET',
          signal: AbortSignal.timeout(FACILITATOR_TIMEOUT_MS),
        })
        if (!response.ok) {
          throw new X402Error('transfer-failed', `Casper facilitator /supported answered HTTP ${response.status}`)
        }
        return await response.json() as { kinds?: Array<{ scheme: string; network: string }> }
      })()
      return result.kinds ?? []
    },
  }
}

/**
 * The block-explorer deploy URL for one Casper network.
 * @param network - CAIP-2 network identifier.
 * @param hash - Casper deploy hash.
 * @returns the explorer URL, or undefined for a non-Casper network.
 */
export function casperDeployUrl(network: string, hash: string): string | undefined {
  return isCasperNetwork(network) ? `${CASPER_NETWORKS[network].explorer}/deploy/${hash}` : undefined
}

/**
 * The block-explorer account URL for one Casper network.
 * @param network - CAIP-2 network identifier.
 * @param publicKey - Casper account key.
 * @returns the explorer URL, or undefined for a non-Casper network.
 */
export function casperAccountUrl(network: string, publicKey: string): string | undefined {
  return isCasperNetwork(network) ? `${CASPER_NETWORKS[network].explorer}/account/${publicKey}` : undefined
}
