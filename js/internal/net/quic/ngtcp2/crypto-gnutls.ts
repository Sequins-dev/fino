/**
 * internal:net/quic/ngtcp2/crypto-gnutls — ngtcp2 GnuTLS crypto backend.
 *
 * Implements `GnuTlsQuicContext` (`QuicTlsContext`) and `GnuTlsQuicSession`
 * (`QuicTlsSession`) over `libngtcp2_crypto_gnutls` and `libgnutls`. Selected
 * by `internal:net/quic/ngtcp2/crypto` as the fallback when the OpenSSL QUIC
 * backend is unavailable.
 *
 * ngtcp2 crypto helpers: https://nghttp2.org/ngtcp2/
 * GnuTLS manual: https://www.gnutls.org/manual/
 *
 * @internal
 */
import { encodeHex } from 'fino:bytes';
import { FfiCallback, Pointer, type NativeSymbolMap } from 'fino:ffi';
import { libraryCandidates, openFirst } from 'internal:ffi/library';
import { cstr, readCStr } from 'internal:ffi/marshal';
import { freeNative } from 'internal:runtime/libc';
import type {
  QuicCaOptions,
  QuicImportedSession,
  QuicTlsContext,
  QuicTlsContextOptions,
  QuicTlsHandshakeInfo,
  QuicTlsSession,
} from './crypto.ts';

export { Pointer };

const _CRYPTO_SYMBOLS = {
  ngtcp2_crypto_gnutls_configure_client_session: {
    parameters: ['pointer'],
    result: 'i32',
  },
  ngtcp2_crypto_gnutls_configure_server_session: {
    parameters: ['pointer'],
    result: 'i32',
  },
  ngtcp2_crypto_client_initial_cb: {
    parameters: ['pointer', 'pointer', 'pointer', 'pointer', 'usize', 'pointer'],
    result: 'i32',
  },
  ngtcp2_crypto_recv_client_initial_cb: {
    parameters: ['pointer', 'pointer', 'pointer', 'pointer'],
    result: 'i32',
  },
  ngtcp2_crypto_recv_crypto_data_cb: {
    parameters: ['pointer', 'i32', 'u64', 'pointer', 'usize', 'pointer'],
    result: 'i32',
  },
  ngtcp2_crypto_encrypt_cb: {
    parameters: ['pointer', 'pointer', 'pointer', 'pointer', 'usize', 'pointer'],
    result: 'i32',
  },
  ngtcp2_crypto_decrypt_cb: {
    parameters: ['pointer', 'pointer', 'pointer', 'pointer', 'usize', 'pointer'],
    result: 'i32',
  },
  ngtcp2_crypto_hp_mask_cb: {
    parameters: ['pointer', 'pointer', 'pointer', 'pointer'],
    result: 'i32',
  },
  ngtcp2_crypto_update_key_cb: {
    parameters: ['pointer', 'pointer', 'pointer', 'pointer', 'pointer', 'pointer'],
    result: 'i32',
  },
  ngtcp2_crypto_delete_crypto_aead_ctx_cb: {
    parameters: ['pointer', 'pointer'],
    result: 'void',
  },
  ngtcp2_crypto_delete_crypto_cipher_ctx_cb: {
    parameters: ['pointer', 'pointer'],
    result: 'void',
  },
  ngtcp2_crypto_get_path_challenge_data_cb: {
    parameters: ['pointer', 'pointer', 'pointer'],
    result: 'i32',
  },
  ngtcp2_crypto_version_negotiation_cb: {
    parameters: ['pointer', 'pointer', 'pointer', 'usize', 'pointer'],
    result: 'i32',
  },
  ngtcp2_crypto_recv_retry_cb: {
    parameters: ['pointer', 'pointer', 'pointer'],
    result: 'i32',
  },
  ngtcp2_crypto_read_write_crypto_data: {
    parameters: ['pointer', 'i32', 'pointer', 'usize'],
    result: 'i32',
  },
  ngtcp2_crypto_write_connection_close: {
    parameters: ['buffer', 'usize', 'u32', 'pointer', 'pointer', 'u64', 'buffer', 'usize'],
    result: 'isize',
  },
  ngtcp2_crypto_generate_stateless_reset_token: {
    parameters: ['buffer', 'buffer', 'usize', 'pointer'],
    result: 'i32',
  },
  ngtcp2_crypto_generate_regular_token: {
    parameters: ['buffer', 'buffer', 'usize', 'pointer', 'u32', 'u64'],
    result: 'isize',
  },
  ngtcp2_crypto_verify_regular_token: {
    parameters: ['buffer', 'usize', 'buffer', 'usize', 'pointer', 'u32', 'u64', 'u64'],
    result: 'i32',
  },
  ngtcp2_crypto_generate_retry_token2: {
    parameters: ['buffer', 'buffer', 'usize', 'u32', 'pointer', 'u32', 'pointer', 'pointer', 'u64'],
    result: 'isize',
  },
  ngtcp2_crypto_verify_retry_token2: {
    parameters: [
      'pointer',
      'buffer',
      'usize',
      'buffer',
      'usize',
      'u32',
      'pointer',
      'u32',
      'pointer',
      'u64',
      'u64',
    ],
    result: 'i32',
  },
  ngtcp2_crypto_write_retry: {
    parameters: ['buffer', 'usize', 'u32', 'pointer', 'pointer', 'pointer', 'buffer', 'usize'],
    result: 'isize',
  },
} satisfies NativeSymbolMap;

const _GNUTLS_SYMBOLS = {
  gnutls_global_init: {
    parameters: [],
    result: 'i32',
  },
  _gnutls_global_set_gettime_function: {
    parameters: ['pointer'],
    result: 'void',
  },
  gnutls_certificate_allocate_credentials: {
    parameters: ['pointer'],
    result: 'i32',
  },
  gnutls_certificate_free_credentials: {
    parameters: ['pointer'],
    result: 'void',
  },
  gnutls_certificate_set_x509_key_file: {
    parameters: ['pointer', 'buffer', 'buffer', 'i32'],
    result: 'i32',
  },
  gnutls_certificate_set_x509_system_trust: {
    parameters: ['pointer'],
    result: 'i32',
  },
  gnutls_init: {
    parameters: ['pointer', 'u32'],
    result: 'i32',
  },
  gnutls_deinit: {
    parameters: ['pointer'],
    result: 'void',
  },
  gnutls_credentials_set: {
    parameters: ['pointer', 'u32', 'pointer'],
    result: 'i32',
  },
  gnutls_set_default_priority: {
    parameters: ['pointer'],
    result: 'i32',
  },
  gnutls_priority_set_direct: {
    parameters: ['pointer', 'buffer', 'pointer'],
    result: 'i32',
  },
  gnutls_alpn_set_protocols: {
    parameters: ['pointer', 'pointer', 'u32', 'u32'],
    result: 'i32',
  },
  gnutls_alpn_get_selected_protocol: {
    parameters: ['pointer', 'pointer'],
    result: 'i32',
  },
  gnutls_cipher_get: {
    parameters: ['pointer'],
    result: 'i32',
  },
  gnutls_cipher_get_name: {
    parameters: ['i32'],
    result: 'pointer',
  },
  gnutls_protocol_get_version: {
    parameters: ['pointer'],
    result: 'i32',
  },
  gnutls_protocol_get_name: {
    parameters: ['i32'],
    result: 'pointer',
  },
  gnutls_server_name_set: {
    parameters: ['pointer', 'u32', 'buffer', 'usize'],
    result: 'i32',
  },
  gnutls_session_set_ptr: {
    parameters: ['pointer', 'pointer'],
    result: 'void',
  },
  gnutls_session_set_verify_cert: {
    parameters: ['pointer', 'buffer', 'u32'],
    result: 'void',
  },
  gnutls_handshake_set_hook_function: {
    parameters: ['pointer', 'u32', 'i32', 'pointer'],
    result: 'void',
  },
  gnutls_session_get_data2: {
    parameters: ['pointer', 'pointer'],
    result: 'i32',
  },
  gnutls_session_set_data: {
    parameters: ['pointer', 'buffer', 'usize'],
    result: 'i32',
  },
  gnutls_session_get_random: {
    parameters: ['pointer', 'pointer', 'pointer'],
    result: 'void',
  },
  gnutls_prf_rfc5705: {
    parameters: ['pointer', 'usize', 'buffer', 'usize', 'buffer', 'usize', 'buffer'],
    result: 'i32',
  },
  gnutls_session_set_keylog_function: {
    parameters: ['pointer', 'pointer'],
    result: 'void',
  },
  gnutls_session_ticket_key_generate: {
    parameters: ['pointer'],
    result: 'i32',
  },
  gnutls_session_ticket_enable_server: {
    parameters: ['pointer', 'pointer'],
    result: 'i32',
  },
  gnutls_session_ticket_send: {
    parameters: ['pointer', 'u32', 'u32'],
    result: 'i32',
  },
  gnutls_record_set_max_early_data_size: {
    parameters: ['pointer', 'usize'],
    result: 'i32',
  },
  gnutls_anti_replay_init: {
    parameters: ['pointer'],
    result: 'i32',
  },
  gnutls_anti_replay_deinit: {
    parameters: ['pointer'],
    result: 'void',
  },
  gnutls_anti_replay_set_window: {
    parameters: ['pointer', 'u32'],
    result: 'void',
  },
  gnutls_anti_replay_set_add_function: {
    parameters: ['pointer', 'pointer'],
    result: 'void',
  },
  gnutls_anti_replay_set_ptr: {
    parameters: ['pointer', 'pointer'],
    result: 'void',
  },
  gnutls_anti_replay_enable: {
    parameters: ['pointer', 'pointer'],
    result: 'void',
  },
  gnutls_memset: {
    parameters: ['pointer', 'i32', 'usize'],
    result: 'void',
  },
  gnutls_strerror: {
    parameters: ['i32'],
    result: 'pointer',
  },
  gnutls_certificate_server_set_request: {
    parameters: ['pointer', 'u32'],
    result: 'void',
  },
  gnutls_certificate_verify_peers3: {
    parameters: ['pointer', 'buffer', 'pointer'],
    result: 'i32',
  },
  gnutls_certificate_get_peers: {
    parameters: ['pointer', 'pointer'],
    result: 'pointer',
  },
  gnutls_certificate_set_x509_trust_file: {
    parameters: ['pointer', 'buffer', 'i32'],
    result: 'i32',
  },
  gnutls_certificate_set_x509_trust_dir: {
    parameters: ['pointer', 'buffer', 'i32'],
    result: 'i32',
  },
  gnutls_certificate_set_x509_trust_mem: {
    parameters: ['pointer', 'pointer', 'i32'],
    result: 'i32',
  },
} satisfies NativeSymbolMap;

const _crypto =
  openFirst(libraryCandidates('ngtcp2_crypto_gnutls'), _CRYPTO_SYMBOLS)?.value ?? null;
const _gnutls = openFirst(libraryCandidates('gnutls'), _GNUTLS_SYMBOLS)?.value ?? null;

/** Whether the GnuTLS QUIC backend loaded successfully. @internal */
export const cryptoGnutlsAvailable = _crypto !== null && _gnutls !== null;
/** Backend tag `'gnutls'` when available, otherwise `null`. @internal */
export const cryptoBackend = cryptoGnutlsAvailable ? ('gnutls' as const) : null;
/** Bound `ngtcp2_crypto_gnutls_*` symbol table, or `null`. @internal */
export const sym = _crypto?.symbols ?? null;
/** Native callback function pointers for `ngtcp2_crypto_*`, or `null`. @internal */
export const ptr = _crypto?.pointers ?? null;
/** Bound `libgnutls` symbol table, or `null`. @internal */
export const gnutlsSym = _gnutls?.symbols ?? null;

const GNUTLS_CERT_REQUEST = 1;
const GNUTLS_CERT_REQUIRE = 2;
const GNUTLS_SERVER = 1;
const GNUTLS_CLIENT = 2;
const GNUTLS_ENABLE_EARLY_DATA = 1 << 20;
const GNUTLS_NO_AUTO_SEND_TICKET = 1 << 21;
const GNUTLS_NO_END_OF_EARLY_DATA = 1 << 22;
const GNUTLS_CRD_CERTIFICATE = 1;
const GNUTLS_X509_FMT_PEM = 1;
const GNUTLS_ALPN_MAND = 1;
const GNUTLS_ALPN_SERVER_PRECEDENCE = 1 << 1;
const GNUTLS_NAME_DNS = 1;
const GNUTLS_HANDSHAKE_NEW_SESSION_TICKET = 4;
const GNUTLS_HOOK_POST = 1;
const GNUTLS_DATUM_SIZE = 16;
const GNUTLS_DATUM_DATA = 0;
const GNUTLS_DATUM_SIZE_OFFSET = 8;
const GNUTLS_E_DB_ENTRY_EXISTS = -428;
const GNUTLS_QUIC_PRIORITY = '%DISABLE_TLS13_COMPAT_MODE:NORMAL';
const GNUTLS_CIPHER_PRIORITIES: Record<string, string> = {
  TLS_AES_128_GCM_SHA256: 'AES-128-GCM',
  TLS_AES_256_GCM_SHA384: 'AES-256-GCM',
  TLS_CHACHA20_POLY1305_SHA256: 'CHACHA20-POLY1305',
};

type FfiCallbackHandle = InstanceType<typeof FfiCallback>;

let _initialized = false;
let _gettimeCallback: FfiCallbackHandle | null = null;
let _truncateTicketTimestamp = false;

function errorString(code: number): string {
  try {
    const p = gnutlsSym?.gnutls_strerror(code) as ArrayBuffer | null | undefined;
    if (p !== null && p !== undefined) return readCStr(p);
  } catch {}
  return String(code);
}

function check(rc: number, context: string): void {
  if (rc < 0) throw new Error(`${context}: ${errorString(rc)} (${rc})`);
}

function pointerAddress(handle: ArrayBuffer, offset = 0): bigint {
  return new DataView(handle).getBigUint64(offset, true);
}

function pointerField(buf: ArrayBuffer, offset: number): ArrayBuffer | null {
  const addr = pointerAddress(buf, offset);
  if (addr === 0n) return null;
  const out = new ArrayBuffer(8);
  new DataView(out).setBigUint64(0, addr, true);
  return out;
}

function datumBytes(datum: ArrayBuffer | null): Uint8Array {
  if (datum === null) return new Uint8Array();
  const data = Pointer.readPointer(datum, GNUTLS_DATUM_DATA) as ArrayBuffer | null;
  const len = Pointer.readU32(datum, GNUTLS_DATUM_SIZE_OFFSET) as number;
  if (data === null || len === 0) return new Uint8Array();
  return Pointer.copyFrom(data, len) as Uint8Array;
}

function checkedPointerHandle(out: ArrayBuffer, context: string): ArrayBuffer {
  if (pointerAddress(out) === 0n) throw new Error(`${context} returned NULL`);
  return out;
}

function makeAlpnDatums(protocols: string[]): {
  datums: ArrayBuffer;
  keepalive: Uint8Array[];
} {
  const datums = new ArrayBuffer(protocols.length * GNUTLS_DATUM_SIZE);
  const view = new DataView(datums);
  const keepalive: Uint8Array[] = [];
  for (let i = 0; i < protocols.length; i++) {
    const bytes = new TextEncoder().encode(protocols[i]);
    keepalive.push(bytes);
    const offset = i * GNUTLS_DATUM_SIZE;
    view.setBigUint64(offset + GNUTLS_DATUM_DATA, Pointer.addr(bytes), true);
    view.setUint32(offset + GNUTLS_DATUM_SIZE_OFFSET, bytes.byteLength, true);
  }
  return { datums, keepalive };
}

interface GnutlsAntiReplay {
  handle: ArrayBuffer;
  addCallback: FfiCallbackHandle;
  entries: Map<string, bigint>;
}

function newGnutlsTicketKey(): ArrayBuffer {
  const key = new ArrayBuffer(GNUTLS_DATUM_SIZE);
  check(
    gnutlsSym!.gnutls_session_ticket_key_generate(Pointer.of(key)) as number,
    'gnutls_session_ticket_key_generate',
  );
  return key;
}

function freeGnutlsTicketKey(key: ArrayBuffer): void {
  const data = pointerField(key, GNUTLS_DATUM_DATA);
  const size = new DataView(key).getUint32(GNUTLS_DATUM_SIZE_OFFSET, true);
  if (data === null || size === 0) return;
  gnutlsSym!.gnutls_memset(data, 0, size);
  freeNative(data);
}

function newGnutlsAntiReplay(): GnutlsAntiReplay {
  const out = new ArrayBuffer(8);
  check(gnutlsSym!.gnutls_anti_replay_init(Pointer.of(out)) as number, 'gnutls_anti_replay_init');
  const antiReplay = checkedPointerHandle(out, 'gnutls_anti_replay_init');
  const entries = new Map<string, bigint>();
  const addCallback = new FfiCallback(
    {
      parameters: ['pointer', 'i64', 'pointer', 'pointer'],
      result: 'i32',
    },
    (
      _ptr: ArrayBuffer | null,
      expTime: bigint | number,
      key: ArrayBuffer | null,
      _data: ArrayBuffer | null,
    ) => {
      const now = BigInt(Math.floor(Date.now() / 1e3));
      for (const [entry, expires] of entries) {
        if (expires <= now) entries.delete(entry);
      }
      const expires = typeof expTime === 'bigint' ? expTime : BigInt(expTime);
      const entry = encodeHex(datumBytes(key));
      const existing = entries.get(entry);
      if (existing !== undefined && existing > now) {
        return GNUTLS_E_DB_ENTRY_EXISTS;
      }
      entries.set(entry, expires);
      return 0;
    },
  );
  gnutlsSym!.gnutls_anti_replay_set_add_function(antiReplay, addCallback.pointer);
  gnutlsSym!.gnutls_anti_replay_set_ptr(antiReplay, null);
  return { handle: antiReplay, addCallback, entries };
}

function enableServerSessionTickets(session: ArrayBuffer, key: ArrayBuffer | null): void {
  if (key === null) return;
  check(
    gnutlsSym!.gnutls_session_ticket_enable_server(session, Pointer.of(key)) as number,
    'gnutls_session_ticket_enable_server',
  );
}

function priorityString(cipherSuites: readonly string[] | null): string {
  if (cipherSuites === null) return GNUTLS_QUIC_PRIORITY;
  const ciphers = cipherSuites.map((suite) => {
    const priority = GNUTLS_CIPHER_PRIORITIES[suite];
    if (priority === undefined)
      throw new TypeError(`Unsupported GnuTLS QUIC TLS cipher suite: ${suite}`);
    return `+${priority}`;
  });
  return `${GNUTLS_QUIC_PRIORITY}:-CIPHER-ALL:${ciphers.join(':')}`;
}

function configureGnutlsCa(
  cred: ArrayBuffer,
  ca: QuicCaOptions | undefined,
  verifyPeer: boolean,
): void {
  if (ca !== undefined) {
    if (ca.file !== undefined) {
      check(
        gnutlsSym!.gnutls_certificate_set_x509_trust_file(
          cred,
          cstr(ca.file),
          GNUTLS_X509_FMT_PEM,
        ) as number,
        'gnutls_certificate_set_x509_trust_file',
      );
    }
    if (ca.directory !== undefined) {
      check(
        gnutlsSym!.gnutls_certificate_set_x509_trust_dir(
          cred,
          cstr(ca.directory),
          GNUTLS_X509_FMT_PEM,
        ) as number,
        'gnutls_certificate_set_x509_trust_dir',
      );
    }
    if (ca.pem !== undefined) {
      const pems = Array.isArray(ca.pem) ? ca.pem : [ca.pem];
      for (const pem of pems) {
        const bytes = typeof pem === 'string' ? new TextEncoder().encode(pem) : pem;
        const datum = new ArrayBuffer(GNUTLS_DATUM_SIZE);
        const view = new DataView(datum);
        view.setBigUint64(GNUTLS_DATUM_DATA, Pointer.addr(bytes), true);
        view.setUint32(GNUTLS_DATUM_SIZE_OFFSET, bytes.byteLength, true);
        check(
          gnutlsSym!.gnutls_certificate_set_x509_trust_mem(
            cred,
            Pointer.of(datum),
            GNUTLS_X509_FMT_PEM,
          ) as number,
          'gnutls_certificate_set_x509_trust_mem',
        );
        void bytes;
      }
    }
  } else if (verifyPeer) {
    check(
      gnutlsSym!.gnutls_certificate_set_x509_system_trust(cred) as number,
      'gnutls_certificate_set_x509_system_trust',
    );
  }
}

function gnutlsClientRandom(session: ArrayBuffer): Uint8Array {
  const client = new ArrayBuffer(GNUTLS_DATUM_SIZE);
  const server = new ArrayBuffer(GNUTLS_DATUM_SIZE);
  gnutlsSym!.gnutls_session_get_random(session, Pointer.of(client), Pointer.of(server));
  return datumBytes(client);
}

/** Assert that `libngtcp2_crypto_gnutls` and `libgnutls` loaded. @internal */
export function requireCryptoGnutls(): void {
  if (_crypto === null) throw new Error('libngtcp2_crypto_gnutls not found');
  if (_gnutls === null) throw new Error('libgnutls not found');
}

/** Perform one-time global GnuTLS initialization for this process. @internal */
export function initCryptoGnutls(): void {
  requireCryptoGnutls();
  if (_initialized) return;
  check(gnutlsSym!.gnutls_global_init() as number, 'gnutls_global_init');
  _gettimeCallback = new FfiCallback(
    {
      parameters: ['pointer'],
      result: 'void',
    },
    (timespec: ArrayBuffer | null) => {
      if (timespec === null) return;
      const nowMs = Date.now();
      const sec = BigInt(Math.floor(nowMs / 1e3));
      const nsec = _truncateTicketTimestamp ? 0n : BigInt((nowMs % 1e3) * 1e6);
      Pointer.writeI64(timespec, 0, sec);
      Pointer.writeI64(timespec, 8, nsec);
    },
  );
  gnutlsSym!._gnutls_global_set_gettime_function(_gettimeCallback.pointer);
  _initialized = true;
}

/**
 * GnuTLS implementation of `QuicTlsContext`.
 *
 * Owns the `gnutls_certificate_credentials_t` handle plus any server-side
 * session-ticket key and 0-RTT anti-replay table, releasing all of them on
 * `dispose()` / `[Symbol.dispose]()`.
 *
 * @internal
 */
export class GnuTlsQuicContext implements QuicTlsContext {
  readonly backend = 'gnutls' as const;
  readonly cipherSuites: readonly string[] | null;
  readonly groups: readonly string[] | null = null;
  readonly clientAuth: 'none' | 'request' | 'require';

  #handle: ArrayBuffer | null;
  #ticketKey: ArrayBuffer | null;
  #antiReplay: GnutlsAntiReplay | null;
  #keylogLine: ((line: string) => void) | null;

  private constructor(
    handle: ArrayBuffer,
    ticketKey: ArrayBuffer | null,
    antiReplay: GnutlsAntiReplay | null,
    cipherSuites: readonly string[] | null,
    keylogLine: ((line: string) => void) | null,
    clientAuth: 'none' | 'request' | 'require',
  ) {
    this.#handle = handle;
    this.#ticketKey = ticketKey;
    this.#antiReplay = antiReplay;
    this.cipherSuites = cipherSuites;
    this.#keylogLine = keylogLine;
    this.clientAuth = clientAuth;
  }

  /** Create a server-side GnuTLS QUIC context. */
  static server(
    certFile: string,
    keyFile: string,
    cipherSuites: readonly string[] | null = null,
    onKeylogLine?: (line: string) => void,
    tlsOptions: QuicTlsContextOptions = {},
  ): GnuTlsQuicContext {
    if (tlsOptions.groups !== undefined && tlsOptions.groups !== null) {
      throw new Error('QUIC TLS groups are only supported by the OpenSSL crypto backend');
    }
    initCryptoGnutls();
    const clientAuth =
      tlsOptions.clientAuth ?? (tlsOptions.verifyClient === true ? 'require' : 'none');
    const out = new ArrayBuffer(8);
    check(
      gnutlsSym!.gnutls_certificate_allocate_credentials(Pointer.of(out)) as number,
      'gnutls_certificate_allocate_credentials',
    );
    const cred = checkedPointerHandle(out, 'gnutls_certificate_allocate_credentials');
    let ticketKey: ArrayBuffer | null = null;
    let antiReplay: GnutlsAntiReplay | null = null;
    try {
      check(
        gnutlsSym!.gnutls_certificate_set_x509_key_file(
          cred,
          cstr(certFile),
          cstr(keyFile),
          GNUTLS_X509_FMT_PEM,
        ) as number,
        'gnutls_certificate_set_x509_key_file',
      );
      if (clientAuth !== 'none') {
        configureGnutlsCa(cred, tlsOptions.ca, true);
      }
      ticketKey = newGnutlsTicketKey();
      antiReplay = newGnutlsAntiReplay();
      return new GnuTlsQuicContext(
        cred,
        ticketKey,
        antiReplay,
        cipherSuites,
        onKeylogLine ?? null,
        clientAuth,
      );
    } catch (error) {
      if (ticketKey !== null) freeGnutlsTicketKey(ticketKey);
      if (antiReplay !== null) {
        gnutlsSym!.gnutls_anti_replay_deinit(antiReplay.handle);
        antiReplay.addCallback.close();
      }
      gnutlsSym!.gnutls_certificate_free_credentials(cred);
      throw error;
    }
  }

  /** Create a client-side GnuTLS QUIC context. */
  static client(
    verifyPeer: boolean,
    cipherSuites: readonly string[] | null = null,
    onKeylogLine?: (line: string) => void,
    tlsOptions: QuicTlsContextOptions = {},
  ): GnuTlsQuicContext {
    if (tlsOptions.groups !== undefined && tlsOptions.groups !== null) {
      throw new Error('QUIC TLS groups are only supported by the OpenSSL crypto backend');
    }
    initCryptoGnutls();
    const out = new ArrayBuffer(8);
    check(
      gnutlsSym!.gnutls_certificate_allocate_credentials(Pointer.of(out)) as number,
      'gnutls_certificate_allocate_credentials',
    );
    const cred = checkedPointerHandle(out, 'gnutls_certificate_allocate_credentials');
    try {
      if (tlsOptions.certificateFile !== undefined && tlsOptions.privateKeyFile !== undefined) {
        check(
          gnutlsSym!.gnutls_certificate_set_x509_key_file(
            cred,
            cstr(tlsOptions.certificateFile),
            cstr(tlsOptions.privateKeyFile),
            GNUTLS_X509_FMT_PEM,
          ) as number,
          'gnutls_certificate_set_x509_key_file',
        );
      }
      configureGnutlsCa(cred, tlsOptions.ca, verifyPeer);
      return new GnuTlsQuicContext(cred, null, null, cipherSuites, onKeylogLine ?? null, 'none');
    } catch (error) {
      gnutlsSym!.gnutls_certificate_free_credentials(cred);
      throw error;
    }
  }

  get #credHandle(): ArrayBuffer {
    if (this.#handle === null) throw new Error('GnuTlsQuicContext has been disposed');
    return this.#handle;
  }

  newServerSession(alpnProtocols: string[], earlyDataMax = 0): GnuTlsQuicSession {
    return GnuTlsQuicSession.create(
      'server',
      this.#credHandle,
      this.#ticketKey,
      this.#antiReplay,
      this.clientAuth,
      alpnProtocols,
      undefined,
      false,
      earlyDataMax,
      this.cipherSuites,
      this.#keylogLine ?? undefined,
    );
  }

  newClientSession(
    alpnProtocols: string[],
    serverName: string,
    verifyPeer: boolean,
    earlyDataMax = 0,
  ): GnuTlsQuicSession {
    const session = GnuTlsQuicSession.create(
      'client',
      this.#credHandle,
      null,
      null,
      'none',
      alpnProtocols,
      serverName,
      verifyPeer,
      earlyDataMax,
      this.cipherSuites,
      this.#keylogLine ?? undefined,
    );
    try {
      session.configureSessionForConnection('client');
      return session;
    } catch (error) {
      session.dispose();
      throw error;
    }
  }

  setSNIContexts(_entries: ReadonlyMap<string, QuicTlsContext>): void {
    throw new Error('QUIC per-SNI TLS contexts are only supported by the OpenSSL crypto backend');
  }

  dispose(): void {
    const handle = this.#handle;
    if (handle === null) return;
    this.#handle = null;
    if (this.#ticketKey !== null) {
      freeGnutlsTicketKey(this.#ticketKey);
      this.#ticketKey = null;
    }
    if (this.#antiReplay !== null) {
      gnutlsSym!.gnutls_anti_replay_deinit(this.#antiReplay.handle);
      this.#antiReplay.addCallback.close();
      this.#antiReplay = null;
    }
    gnutlsSym!.gnutls_certificate_free_credentials(handle);
  }

  [Symbol.dispose](): void {
    this.dispose();
  }
}

/**
 * GnuTLS implementation of `QuicTlsSession`.
 *
 * Owns one `gnutls_session_t` handle together with the retained ALPN/hostname
 * buffers and ticket/keylog FFI callbacks.
 *
 * @internal
 */
export class GnuTlsQuicSession implements QuicTlsSession {
  readonly backend = 'gnutls' as const;

  #handle: ArrayBuffer | null;
  #hostname: Uint8Array | null;
  // Retained so pointers handed to GnuTLS stay alive for the session's lifetime.
  #alpnBytes: Uint8Array[];
  #antiReplay: GnutlsAntiReplay | null;
  #earlyDataMax: number;
  #earlyDataConfigured = false;
  #configured = false;
  #ticketHook: FfiCallbackHandle | null = null;
  #keylogHook: FfiCallbackHandle | null = null;

  private constructor(
    handle: ArrayBuffer,
    hostname: Uint8Array | null,
    alpnBytes: Uint8Array[],
    antiReplay: GnutlsAntiReplay | null,
    earlyDataMax: number,
  ) {
    this.#handle = handle;
    this.#hostname = hostname;
    this.#alpnBytes = alpnBytes;
    this.#antiReplay = antiReplay;
    this.#earlyDataMax = earlyDataMax;
    void this.#alpnBytes;
  }

  /** @internal */
  static create(
    role: 'client' | 'server',
    credHandle: ArrayBuffer,
    ticketKey: ArrayBuffer | null,
    antiReplay: GnutlsAntiReplay | null,
    clientAuth: 'none' | 'request' | 'require',
    protocols: string[],
    serverName: string | undefined,
    verifyPeer: boolean,
    earlyDataMax: number,
    cipherSuites: readonly string[] | null,
    onKeylogLine: ((line: string) => void) | undefined,
  ): GnuTlsQuicSession {
    initCryptoGnutls();
    const out = new ArrayBuffer(8);
    const flags =
      (role === 'server' ? GNUTLS_SERVER | GNUTLS_NO_AUTO_SEND_TICKET : GNUTLS_CLIENT) |
      (earlyDataMax > 0 ? GNUTLS_ENABLE_EARLY_DATA | GNUTLS_NO_END_OF_EARLY_DATA : 0);
    check(gnutlsSym!.gnutls_init(Pointer.of(out), flags) as number, 'gnutls_init');
    const sessionHandle = checkedPointerHandle(out, 'gnutls_init');
    try {
      check(
        gnutlsSym!.gnutls_priority_set_direct(
          sessionHandle,
          cstr(priorityString(cipherSuites)),
          null,
        ) as number,
        'gnutls_priority_set_direct',
      );
      if (role === 'server') enableServerSessionTickets(sessionHandle, ticketKey);
      check(
        gnutlsSym!.gnutls_credentials_set(
          sessionHandle,
          GNUTLS_CRD_CERTIFICATE,
          credHandle,
        ) as number,
        'gnutls_credentials_set',
      );
      if (role === 'server' && clientAuth !== 'none') {
        const requestMode = clientAuth === 'require' ? GNUTLS_CERT_REQUIRE : GNUTLS_CERT_REQUEST;
        gnutlsSym!.gnutls_certificate_server_set_request(sessionHandle, requestMode);
      }
      const alpn = makeAlpnDatums(protocols);
      const alpnFlags =
        role === 'server' ? GNUTLS_ALPN_MAND | GNUTLS_ALPN_SERVER_PRECEDENCE : GNUTLS_ALPN_MAND;
      check(
        gnutlsSym!.gnutls_alpn_set_protocols(
          sessionHandle,
          Pointer.of(alpn.datums),
          protocols.length,
          alpnFlags,
        ) as number,
        'gnutls_alpn_set_protocols',
      );
      let hostname: Uint8Array | null = null;
      if (role === 'client' && serverName !== undefined) {
        hostname = cstr(serverName);
        check(
          gnutlsSym!.gnutls_server_name_set(
            sessionHandle,
            GNUTLS_NAME_DNS,
            hostname,
            hostname.byteLength - 1,
          ) as number,
          'gnutls_server_name_set',
        );
        if (verifyPeer) gnutlsSym!.gnutls_session_set_verify_cert(sessionHandle, hostname, 0);
      }
      const instance = new GnuTlsQuicSession(
        sessionHandle,
        hostname,
        alpn.keepalive,
        antiReplay,
        earlyDataMax,
      );
      instance.#installKeylog(onKeylogLine);
      return instance;
    } catch (error) {
      gnutlsSym!.gnutls_deinit(sessionHandle);
      throw error;
    }
  }

  get #sessionHandle(): ArrayBuffer {
    if (this.#handle === null) throw new Error('GnuTlsQuicSession has been disposed');
    return this.#handle;
  }

  #installKeylog(onKeylogLine: ((line: string) => void) | undefined): void {
    if (onKeylogLine === undefined) return;
    this.#keylogHook = new FfiCallback(
      {
        parameters: ['pointer', 'pointer', 'pointer'],
        result: 'i32',
      },
      (
        sessionPtr: ArrayBuffer | null,
        labelPtr: ArrayBuffer | null,
        secretPtr: ArrayBuffer | null,
      ) => {
        if (sessionPtr === null || labelPtr === null || secretPtr === null) return 0;
        const label = readCStr(labelPtr);
        const clientRandom = gnutlsClientRandom(sessionPtr);
        const secret = datumBytes(secretPtr);
        if (label.length > 0 && clientRandom.byteLength > 0 && secret.byteLength > 0) {
          onKeylogLine(`${label} ${encodeHex(clientRandom)} ${encodeHex(secret)}`);
        }
        return 0;
      },
    );
    gnutlsSym!.gnutls_session_set_keylog_function(this.#sessionHandle, this.#keylogHook.pointer);
  }

  getAlpnSelected(): string {
    const datum = new ArrayBuffer(GNUTLS_DATUM_SIZE);
    const rc = gnutlsSym!.gnutls_alpn_get_selected_protocol(
      this.#sessionHandle,
      Pointer.of(datum),
    ) as number;
    if (rc !== 0) return '';
    const data = pointerField(datum, GNUTLS_DATUM_DATA);
    const len = new DataView(datum).getUint32(GNUTLS_DATUM_SIZE_OFFSET, true);
    if (data === null || len === 0) return '';
    return new TextDecoder().decode(Pointer.copyFrom(data, len) as Uint8Array);
  }

  #getServername(): string | null {
    if (this.#hostname === null) return null;
    const bytes = this.#hostname.subarray(0, Math.max(0, this.#hostname.byteLength - 1));
    return new TextDecoder().decode(bytes);
  }

  #getVerifyResult(): { code: number; reason: string | null } {
    const statusBuf = new ArrayBuffer(4);
    const hostname = this.#hostname;
    const rc = gnutlsSym!.gnutls_certificate_verify_peers3(
      this.#sessionHandle,
      hostname !== null ? hostname : new Uint8Array(),
      Pointer.of(statusBuf),
    ) as number;
    if (rc < 0) return { code: rc, reason: errorString(rc) };
    const status = new DataView(statusBuf).getUint32(0, true);
    if (status === 0) return { code: 0, reason: null };
    return { code: status, reason: `certificate verification failed (status=${status})` };
  }

  getHandshakeInfo(fallbackServername: string | null = null): QuicTlsHandshakeInfo {
    const handle = this.#sessionHandle;
    const protocol = this.getAlpnSelected();
    const cipherId = gnutlsSym!.gnutls_cipher_get(handle) as number;
    const protocolId = gnutlsSym!.gnutls_protocol_get_version(handle) as number;
    const cipher =
      readCStr(gnutlsSym!.gnutls_cipher_get_name(cipherId) as ArrayBuffer | null) || null;
    const cipherVersion =
      readCStr(gnutlsSym!.gnutls_protocol_get_name(protocolId) as ArrayBuffer | null) || null;
    const verification = this.#getVerifyResult();
    return {
      servername: this.#getServername() ?? fallbackServername,
      protocol,
      cipher,
      cipherVersion,
      validationErrorReason: verification.reason,
      validationErrorCode: verification.code,
    };
  }

  getPeerCertificate(): Uint8Array | null {
    const countBuf = new ArrayBuffer(4);
    const peers = gnutlsSym!.gnutls_certificate_get_peers(
      this.#sessionHandle,
      Pointer.of(countBuf),
    ) as ArrayBuffer | null;
    if (peers === null) return null;
    const count = new DataView(countBuf).getUint32(0, true);
    if (count === 0) return null;
    const cert = datumBytes(peers);
    return cert.byteLength > 0 ? cert : null;
  }

  exportKeyingMaterial(label: string, context: Uint8Array, length: number): ArrayBuffer {
    if (!Number.isInteger(length) || length < 0) {
      throw new RangeError('TLS exporter length must be a non-negative integer');
    }
    const labelBytes = new TextEncoder().encode(label);
    const out = new Uint8Array(length);
    check(
      gnutlsSym!.gnutls_prf_rfc5705(
        this.#sessionHandle,
        labelBytes.byteLength,
        labelBytes,
        context.byteLength,
        context,
        out.byteLength,
        out,
      ) as number,
      'gnutls_prf_rfc5705',
    );
    return out.buffer;
  }

  exportSession(): Uint8Array | null {
    const datum = new ArrayBuffer(GNUTLS_DATUM_SIZE);
    const rc = gnutlsSym!.gnutls_session_get_data2(
      this.#sessionHandle,
      Pointer.of(datum),
    ) as number;
    if (rc !== 0) return null;
    const data = pointerField(datum, GNUTLS_DATUM_DATA);
    const len = new DataView(datum).getUint32(GNUTLS_DATUM_SIZE_OFFSET, true);
    if (data === null || len === 0) return null;
    try {
      return Pointer.copyFrom(data, len) as Uint8Array;
    } finally {
      freeNative(data);
    }
  }

  importSession(data: Uint8Array, _earlyDataMax = 0): QuicImportedSession {
    const resumed =
      (gnutlsSym!.gnutls_session_set_data(this.#sessionHandle, data, data.byteLength) as number) ===
      0;
    return {
      resumed,
      maxEarlyData: Number.MAX_SAFE_INTEGER,
    };
  }

  sendSessionTicket(count = 1): void {
    _truncateTicketTimestamp = true;
    try {
      check(
        gnutlsSym!.gnutls_session_ticket_send(this.#sessionHandle, count, 0) as number,
        'gnutls_session_ticket_send',
      );
    } finally {
      _truncateTicketTimestamp = false;
    }
  }

  setSessionTicketCallback(callback: ((ticket: Uint8Array) => void) | null): void {
    const handle = this.#sessionHandle;
    if (this.#ticketHook !== null) {
      gnutlsSym!.gnutls_handshake_set_hook_function(
        handle,
        GNUTLS_HANDSHAKE_NEW_SESSION_TICKET,
        GNUTLS_HOOK_POST,
        null,
      );
      this.#ticketHook.close();
      this.#ticketHook = null;
    }
    if (callback === null) return;
    this.#ticketHook = new FfiCallback(
      {
        parameters: ['pointer', 'u32', 'u32', 'u32', 'pointer'],
        result: 'i32',
      },
      (
        _session: ArrayBuffer | null,
        htype: number,
        when: number,
        _incoming: number,
        _msg: ArrayBuffer | null,
      ) => {
        if (htype !== GNUTLS_HANDSHAKE_NEW_SESSION_TICKET || when !== GNUTLS_HOOK_POST) return 0;
        const ticket = this.exportSession();
        if (ticket !== null && ticket.byteLength > 0) callback(ticket);
        return 0;
      },
    );
    gnutlsSym!.gnutls_handshake_set_hook_function(
      handle,
      GNUTLS_HANDSHAKE_NEW_SESSION_TICKET,
      GNUTLS_HOOK_POST,
      this.#ticketHook.pointer,
    );
  }

  setConnectionRef(connRef: ArrayBuffer): void {
    gnutlsSym!.gnutls_session_set_ptr(this.#sessionHandle, Pointer.of(connRef));
  }

  clearConnectionRef(): void {
    if (this.#handle === null) return;
    gnutlsSym!.gnutls_session_set_ptr(this.#handle, null);
  }

  newNativeHandle(): ArrayBuffer {
    return this.#sessionHandle;
  }

  freeNativeHandle(_nativeHandle: ArrayBuffer): void {
    // GnuTLS owns the session handle directly; released in dispose().
  }

  configureSessionForConnection(role: 'client' | 'server'): void {
    if (this.#configured) return;
    const handle = this.#sessionHandle;
    const rc =
      role === 'server'
        ? (sym!.ngtcp2_crypto_gnutls_configure_server_session(handle) as number)
        : (sym!.ngtcp2_crypto_gnutls_configure_client_session(handle) as number);
    if (rc !== 0) throw new Error(`ngtcp2_crypto_gnutls_configure_${role}_session failed: ${rc}`);
    this.#configured = true;
    if (role === 'server' && this.#earlyDataMax > 0 && !this.#earlyDataConfigured) {
      if (this.#antiReplay !== null) {
        gnutlsSym!.gnutls_anti_replay_enable(handle, this.#antiReplay.handle);
      }
      check(
        gnutlsSym!.gnutls_record_set_max_early_data_size(handle, this.#earlyDataMax) as number,
        'gnutls_record_set_max_early_data_size',
      );
      this.#earlyDataConfigured = true;
    }
  }

  dispose(): void {
    const handle = this.#handle;
    if (handle === null) return;
    this.#handle = null;
    const ticketHook = this.#ticketHook;
    const keylogHook = this.#keylogHook;
    this.#ticketHook = null;
    this.#keylogHook = null;
    gnutlsSym!.gnutls_deinit(handle);
    ticketHook?.close();
    keylogHook?.close();
  }

  [Symbol.dispose](): void {
    this.dispose();
  }
}
