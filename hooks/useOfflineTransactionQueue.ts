'use client';

import { useCallback, useEffect, useState } from 'react';
import {
  OfflineTransactionQueue,
  isBadSeqError,
  TX_BAD_SEQ,
  type EnqueueOptions,
  type OfflineQueuedTransaction,
  type SubmitFunction,
} from '@/lib/stellar/offline-queue';
import { submitTransaction } from '@/lib/stellar/transaction';

function createQueue(): OfflineTransactionQueue | null {
  if (typeof window === 'undefined' || !window.indexedDB) return null;
  return new OfflineTransactionQueue(window.indexedDB as unknown as IDBFactory);
}

/**
 * React hook that exposes the IndexedDB offline XDR queue to UI components.
 *
 * Provides:
 *  - `enqueue` to store a signed XDR for later broadcast
 *  - `retry` to manually re-broadcast a single queued transaction
 *  - `cancel` to remove a queued transaction
 *  - `reSign` to replace a `needs-resign` XDR and re-broadcast
 *  - `broadcastAll` to flush the queue once connectivity returns
 */
export function useOfflineTransactionQueue() {
  const [queue, setQueue] = useState<OfflineQueuedTransaction[]>([]);
  const [isOnline, setIsOnline] = useState(true);
  const [isBroadcasting, setIsBroadcasting] = useState(false);

  const queueRef = useState<OfflineTransactionQueue | null>(() => createQueue())[0];

  const refresh = useCallback(async () => {
    if (!queueRef) return;
    try {
      const items = await queueRef.list();
      setQueue(items);
    } catch (error) {
      console.error('[offline-queue] failed to list transactions', error);
    }
  }, [queueRef]);

  useEffect(() => {
    if (typeof window === 'undefined') return;
    setIsOnline(navigator.onLine);
    const onOnline = () => setIsOnline(true);
    const onOffline = () => setIsOnline(false);
    window.addEventListener('online', onOnline);
    window.addEventListener('offline', onOffline);
    refresh();
    return () => {
      window.removeEventListener('online', onOnline);
      window.removeEventListener('offline', onOffline);
    };
  }, [refresh]);

  const submitFn: SubmitFunction = useCallback(
    (signedXdr, network) => submitTransaction(signedXdr, network as 'testnet' | 'mainnet'),
    []
  );

  const enqueue = useCallback(
    async (options: EnqueueOptions): Promise<OfflineQueuedTransaction> => {
      if (!queueRef) throw new Error('IndexedDB is not available in this environment');
      const record = await queueRef.enqueue(options);
      await refresh();
      return record;
    },
    [queueRef, refresh]
  );

  const retry = useCallback(
    async (id: string): Promise<OfflineQueuedTransaction> => {
      if (!queueRef) throw new Error('IndexedDB is not available');
      const result = await queueRef.broadcast(id, submitFn);
      await refresh();
      return result;
    },
    [queueRef, refresh, submitFn]
  );

  const cancel = useCallback(
    async (id: string): Promise<void> => {
      if (!queueRef) throw new Error('IndexedDB is not available');
      await queueRef.updateStatus(id, 'cancelled');
      await refresh();
    },
    [queueRef, refresh]
  );

  /**
   * Replace the signed XDR of a `needs-resign` transaction (after the user
   * re-signs due to `tx_bad_seq`) and immediately re-broadcast.
   */
  const reSign = useCallback(
    async (id: string, newSignedXdr: string): Promise<OfflineQueuedTransaction> => {
      if (!queueRef) throw new Error('IndexedDB is not available');
      const existing = await queueRef.get(id);
      if (!existing) throw new Error(`Transaction not found: ${id}`);
      const updated = await queueRef.updateStatus(id, 'pending', {
        signedXdr: newSignedXdr,
        error: undefined,
        errorCode: undefined,
        attemptCount: existing.attemptCount,
      });
      const result = await queueRef.broadcast(updated.id, submitFn);
      await refresh();
      return result;
    },
    [queueRef, refresh, submitFn]
  );

  const broadcastAll = useCallback(async () => {
    if (!queueRef || !isOnline || isBroadcasting) return;
    setIsBroadcasting(true);
    try {
      await queueRef.broadcastAll(submitFn);
    } catch (error) {
      console.error('[offline-queue] broadcastAll failed', error);
    } finally {
      setIsBroadcasting(false);
      await refresh();
    }
  }, [queueRef, isOnline, isBroadcasting, refresh, submitFn]);

  return {
    queue,
    isOnline,
    isBroadcasting,
    enqueue,
    retry,
    cancel,
    reSign,
    broadcastAll,
    refresh,
    isBadSeqError,
    TX_BAD_SEQ,
  };
}
