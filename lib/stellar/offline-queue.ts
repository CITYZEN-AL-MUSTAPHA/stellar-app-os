/**
 * IndexedDB-backed offline queue for signed Stellar XDRs.
 *
 * Planters and field inspectors in 2G/offline zones can sign transactions
 * locally, queue the signed XDRs here, and have them broadcast to Horizon
 * once connectivity resumes. Sequence-number collisions (`tx_bad_seq`) are
 * surfaced as `needs-resign` so the UI can prompt a one-tap re-sign.
 */

export const OFFLINE_QUEUE_DB_NAME = 'farmcredit-offline-tx';
export const OFFLINE_QUEUE_STORE_NAME = 'queued-transactions';
const DB_VERSION = 1;

export const TX_BAD_SEQ = 'tx_bad_seq';

export type OfflineTxStatus =
  'pending' | 'broadcasting' | 'broadcast' | 'failed' | 'needs-resign' | 'cancelled';

export interface OfflineQueuedTransaction {
  id: string;
  signedXdr: string;
  network: 'testnet' | 'mainnet';
  sourcePublicKey?: string;
  status: OfflineTxStatus;
  createdAt: number;
  updatedAt: number;
  error?: string;
  errorCode?: string;
  transactionHash?: string;
  attemptCount: number;
  metadata?: Record<string, unknown>;
}

export interface EnqueueOptions {
  signedXdr: string;
  network: 'testnet' | 'mainnet';
  sourcePublicKey?: string;
  metadata?: Record<string, unknown>;
}

export type SubmitFunction = (signedXdr: string, network: string) => Promise<string>;

/** Returns true when a Horizon rejection indicates a stale sequence number. */
export function isBadSeqError(error: unknown): boolean {
  if (!error) return false;
  const message = error instanceof Error ? error.message : String(error);
  return message.includes('tx_bad_seq') || message.includes('bad_seq');
}

function generateId(): string {
  if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
    return crypto.randomUUID();
  }
  return `tx-${Date.now()}-${Math.random().toString(36).slice(2, 10)}`;
}

interface IndexedDBFactory {
  open(name: string, version: number): IDBOpenDBRequest;
}

export class OfflineTransactionQueue {
  private readonly idbFactory: IndexedDBFactory;
  private dbPromise: Promise<IDBDatabase> | null = null;

  /**
   * @param indexedDBFactory Optional IndexedDB factory (defaults to the global
   *   `indexedDB`). Injected in tests with `fake-indexeddb`.
   */
  constructor(indexedDBFactory?: IndexedDBFactory) {
    this.idbFactory = indexedDBFactory ?? (globalThis.indexedDB as IndexedDBFactory);
  }

  private openDatabase(): Promise<IDBDatabase> {
    if (this.dbPromise) return this.dbPromise;

    this.dbPromise = new Promise<IDBDatabase>((resolve, reject) => {
      const request = this.idbFactory.open(OFFLINE_QUEUE_DB_NAME, DB_VERSION);

      request.onupgradeneeded = () => {
        const db = request.result;
        if (!db.objectStoreNames.contains(OFFLINE_QUEUE_STORE_NAME)) {
          const store = db.createObjectStore(OFFLINE_QUEUE_STORE_NAME, { keyPath: 'id' });
          store.createIndex('status', 'status', { unique: false });
          store.createIndex('createdAt', 'createdAt', { unique: false });
          store.createIndex('network', 'network', { unique: false });
        }
      };

      request.onsuccess = () => resolve(request.result);
      request.onerror = () => reject(request.error);
    });

    return this.dbPromise;
  }

  /**
   * Close the underlying IndexedDB connection and forget the cached handle.
   * Call this when the queue is no longer needed (e.g. in test teardown) so
   * that `deleteDatabase` requests are not blocked by an open connection.
   */
  async close(): Promise<void> {
    if (!this.dbPromise) return;
    const db = await this.dbPromise;
    db.close();
    this.dbPromise = null;
  }

  private async withStore<T>(
    mode: IDBTransactionMode,
    callback: (store: IDBObjectStore) => IDBRequest<T> | Promise<T>
  ): Promise<T> {
    const db = await this.openDatabase();
    return new Promise<T>((resolve, reject) => {
      const transaction = db.transaction(OFFLINE_QUEUE_STORE_NAME, mode);
      const store = transaction.objectStore(OFFLINE_QUEUE_STORE_NAME);

      // Abort the whole transaction if any request errors; this surfaces the
      // original error via transaction.onerror below.
      transaction.onerror = () => reject(transaction.error);
      transaction.onabort = () => reject(transaction.error);

      const outcome = callback(store);
      if (outcome instanceof Promise) {
        outcome.then(resolve, (error) => {
          transaction.abort();
          reject(error);
        });
      } else {
        // Resolve as soon as the individual request succeeds. We don't wait for
        // transaction.oncomplete because some IndexedDB polyfills (and real
        // engines under heavy load) only fire oncomplete asynchronously, which
        // can starve promise microtasks in tests.
        outcome.onsuccess = () => resolve(outcome.result as T);
        outcome.onerror = () => reject(outcome.error);
      }
    });
  }

  async enqueue(options: EnqueueOptions): Promise<OfflineQueuedTransaction> {
    if (!options.signedXdr) {
      throw new Error('signedXdr is required to enqueue a transaction');
    }
    if (options.network !== 'testnet' && options.network !== 'mainnet') {
      throw new Error(`Unsupported network: ${options.network}`);
    }

    const now = Date.now();
    const record: OfflineQueuedTransaction = {
      id: generateId(),
      signedXdr: options.signedXdr,
      network: options.network,
      sourcePublicKey: options.sourcePublicKey,
      status: 'pending',
      createdAt: now,
      updatedAt: now,
      attemptCount: 0,
      metadata: options.metadata,
    };

    await this.withStore('readwrite', (store) => store.add(record));
    return record;
  }

  async list(): Promise<OfflineQueuedTransaction[]> {
    return this.withStore<OfflineQueuedTransaction[]>('readonly', (store) => store.getAll());
  }

  async get(id: string): Promise<OfflineQueuedTransaction | null> {
    const result = await this.withStore<OfflineQueuedTransaction | undefined>('readonly', (store) =>
      store.get(id)
    );
    return result ?? null;
  }

  async remove(id: string): Promise<void> {
    await this.withStore('readwrite', (store) => store.delete(id));
  }

  async clear(): Promise<void> {
    await this.withStore('readwrite', (store) => store.clear());
  }

  async updateStatus(
    id: string,
    status: OfflineTxStatus,
    extra: Partial<OfflineQueuedTransaction> = {}
  ): Promise<OfflineQueuedTransaction> {
    const existing = await this.get(id);
    if (!existing) {
      throw new Error(`Transaction not found: ${id}`);
    }

    const updated: OfflineQueuedTransaction = {
      ...existing,
      status,
      updatedAt: Date.now(),
      ...extra,
    };

    await this.withStore('readwrite', (store) => store.put(updated));
    return updated;
  }

  /**
   * Attempt to broadcast a single queued transaction.
   *
   * - On success the record is marked `broadcast` and the on-chain hash stored.
   * - A `tx_bad_seq` rejection marks the record `needs-resign` so the caller
   *   can rebuild and re-sign before retrying.
   * - Any other rejection marks the record `failed` with the error message.
   */
  async broadcast(id: string, submitFn: SubmitFunction): Promise<OfflineQueuedTransaction> {
    const record = await this.get(id);
    if (!record) {
      throw new Error(`Transaction not found: ${id}`);
    }
    if (record.status === 'broadcast') {
      return record;
    }
    if (record.status === 'cancelled') {
      throw new Error(`Transaction ${id} was cancelled and cannot be broadcast`);
    }

    const broadcasting = await this.updateStatus(id, 'broadcasting', {
      attemptCount: record.attemptCount + 1,
    });

    try {
      const hash = await submitFn(broadcasting.signedXdr, broadcasting.network);
      return this.updateStatus(id, 'broadcast', {
        transactionHash: hash,
        error: undefined,
        errorCode: undefined,
      });
    } catch (error) {
      if (isBadSeqError(error)) {
        return this.updateStatus(id, 'needs-resign', {
          error: error instanceof Error ? error.message : String(error),
          errorCode: TX_BAD_SEQ,
        });
      }
      return this.updateStatus(id, 'failed', {
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }

  /**
   * Broadcast every `pending` (or retryable `failed`) transaction in the queue.
   * Cancelled and already-broadcast records are skipped.
   */
  async broadcastAll(
    submitFn: SubmitFunction
  ): Promise<{ broadcast: number; failed: number; needsResign: number }> {
    const all = await this.list();
    const eligible = all.filter((tx) => tx.status === 'pending' || tx.status === 'failed');

    let broadcast = 0;
    let failed = 0;
    let needsResign = 0;

    for (const tx of eligible) {
      try {
        const result = await this.broadcast(tx.id, submitFn);
        if (result.status === 'broadcast') broadcast += 1;
        else if (result.status === 'needs-resign') needsResign += 1;
        else if (result.status === 'failed') failed += 1;
      } catch {
        failed += 1;
      }
    }

    return { broadcast, failed, needsResign };
  }
}

/** Default queue instance backed by the browser's global IndexedDB. */
export const offlineTransactionQueue =
  typeof globalThis !== 'undefined' && globalThis.indexedDB ? new OfflineTransactionQueue() : null;
