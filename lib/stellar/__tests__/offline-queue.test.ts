import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import 'fake-indexeddb/auto';
import {
  OfflineTransactionQueue,
  isBadSeqError,
  TX_BAD_SEQ,
  type SubmitFunction,
} from '../offline-queue';

function makeQueue(): OfflineTransactionQueue {
  return new OfflineTransactionQueue(globalThis.indexedDB as unknown as IDBFactory);
}

const SAMPLE_XDR = 'AAAAAgAAAABAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA';

describe('OfflineTransactionQueue', () => {
  let queue: OfflineTransactionQueue;

  beforeEach(async () => {
    // fake-indexeddb persists across tests in the same file; ensure the
    // previous connection is closed before deleting the database, otherwise
    // the delete is blocked by the open connection and subsequent opens hang.
    if (queue) {
      await queue.close();
    }
    await new Promise<void>((resolve) => {
      const req = indexedDB.deleteDatabase('farmcredit-offline-tx');
      req.onsuccess = () => resolve();
      req.onerror = () => resolve();
      req.onblocked = () => resolve();
    });
    queue = makeQueue();
  });

  afterEach(async () => {
    if (queue) {
      await queue.close();
    }
  });

  describe('enqueue', () => {
    it('stores a signed XDR with pending status and returns the record', async () => {
      const record = await queue.enqueue({
        signedXdr: SAMPLE_XDR,
        network: 'testnet',
        sourcePublicKey: 'GABC',
      });

      expect(record.id).toBeTruthy();
      expect(record.signedXdr).toBe(SAMPLE_XDR);
      expect(record.network).toBe('testnet');
      expect(record.sourcePublicKey).toBe('GABC');
      expect(record.status).toBe('pending');
      expect(record.attemptCount).toBe(0);
      expect(record.createdAt).toBeGreaterThan(0);
    });

    it('rejects empty signed XDRs', async () => {
      await expect(queue.enqueue({ signedXdr: '', network: 'testnet' })).rejects.toThrow(
        'signedXdr'
      );
    });

    it('rejects unsupported networks', async () => {
      await expect(
        queue.enqueue({ signedXdr: SAMPLE_XDR, network: 'mainnet2' as never })
      ).rejects.toThrow('Unsupported network');
    });
  });

  describe('list / get / remove', () => {
    it('lists all enqueued transactions', async () => {
      await queue.enqueue({ signedXdr: SAMPLE_XDR, network: 'testnet' });
      await queue.enqueue({ signedXdr: SAMPLE_XDR + '2', network: 'mainnet' });

      const items = await queue.list();
      expect(items).toHaveLength(2);
      expect(items.map((i) => i.network).sort()).toEqual(['mainnet', 'testnet']);
    });

    it('returns null for a missing id', async () => {
      const record = await queue.get('does-not-exist');
      expect(record).toBeNull();
    });

    it('removes a transaction by id', async () => {
      const record = await queue.enqueue({ signedXdr: SAMPLE_XDR, network: 'testnet' });
      await queue.remove(record.id);
      expect(await queue.get(record.id)).toBeNull();
      expect(await queue.list()).toHaveLength(0);
    });

    it('clears all transactions', async () => {
      await queue.enqueue({ signedXdr: SAMPLE_XDR, network: 'testnet' });
      await queue.enqueue({ signedXdr: SAMPLE_XDR + '2', network: 'mainnet' });
      await queue.clear();
      expect(await queue.list()).toHaveLength(0);
    });
  });

  describe('broadcast', () => {
    const successSubmit: SubmitFunction = vi.fn().mockResolvedValue('txhash-abc123');

    it('marks a successful broadcast with the on-chain hash', async () => {
      const record = await queue.enqueue({ signedXdr: SAMPLE_XDR, network: 'testnet' });

      const result = await queue.broadcast(record.id, successSubmit);

      expect(result.status).toBe('broadcast');
      expect(result.transactionHash).toBe('txhash-abc123');
      expect(result.attemptCount).toBe(1);
      expect(successSubmit).toHaveBeenCalledWith(SAMPLE_XDR, 'testnet');
    });

    it('marks tx_bad_seq failures as needs-resign', async () => {
      const badSeqSubmit: SubmitFunction = vi
        .fn()
        .mockRejectedValue(new Error('Transaction failed: tx_bad_seq'));

      const record = await queue.enqueue({ signedXdr: SAMPLE_XDR, network: 'testnet' });

      const result = await queue.broadcast(record.id, badSeqSubmit);

      expect(result.status).toBe('needs-resign');
      expect(result.errorCode).toBe(TX_BAD_SEQ);
      expect(result.error).toContain('tx_bad_seq');
    });

    it('marks other submission failures as failed', async () => {
      const failingSubmit: SubmitFunction = vi
        .fn()
        .mockRejectedValue(new Error('Network unreachable'));

      const record = await queue.enqueue({ signedXdr: SAMPLE_XDR, network: 'testnet' });

      const result = await queue.broadcast(record.id, failingSubmit);

      expect(result.status).toBe('failed');
      expect(result.error).toBe('Network unreachable');
      expect(result.errorCode).toBeUndefined();
    });

    it('skips already-broadcast records without re-submitting', async () => {
      const submit: SubmitFunction = vi.fn().mockResolvedValue('hash');
      const record = await queue.enqueue({ signedXdr: SAMPLE_XDR, network: 'testnet' });
      await queue.broadcast(record.id, submit);

      vi.mocked(submit).mockClear();
      const again = await queue.broadcast(record.id, submit);

      expect(again.status).toBe('broadcast');
      expect(submit).not.toHaveBeenCalled();
    });

    it('rejects broadcast of a cancelled transaction', async () => {
      const submit: SubmitFunction = vi.fn().mockResolvedValue('hash');
      const record = await queue.enqueue({ signedXdr: SAMPLE_XDR, network: 'testnet' });
      await queue.updateStatus(record.id, 'cancelled');

      await expect(queue.broadcast(record.id, submit)).rejects.toThrow('cancelled');
    });

    it('throws for an unknown id', async () => {
      await expect(queue.broadcast('unknown-id', successSubmit)).rejects.toThrow(
        'Transaction not found'
      );
    });
  });

  describe('broadcastAll', () => {
    it('broadcasts only pending and failed records', async () => {
      const submit: SubmitFunction = vi.fn().mockResolvedValue('hash');

      await queue.enqueue({ signedXdr: SAMPLE_XDR, network: 'testnet' });
      const failed = await queue.enqueue({ signedXdr: SAMPLE_XDR + '2', network: 'mainnet' });
      await queue.updateStatus(failed.id, 'failed', { error: 'boom' });
      const broadcast = await queue.enqueue({ signedXdr: SAMPLE_XDR + '3', network: 'testnet' });
      await queue.updateStatus(broadcast.id, 'broadcast', { transactionHash: 'done' });
      const cancelled = await queue.enqueue({ signedXdr: SAMPLE_XDR + '4', network: 'testnet' });
      await queue.updateStatus(cancelled.id, 'cancelled');

      const result = await queue.broadcastAll(submit);

      expect(result.broadcast).toBe(2);
      expect(result.failed).toBe(0);
      expect(result.needsResign).toBe(0);
      // broadcast + cancelled should be skipped
      expect(vi.mocked(submit)).toHaveBeenCalledTimes(2);
    });

    it('counts needs-resign and failed outcomes separately', async () => {
      const submit: SubmitFunction = vi
        .fn()
        .mockRejectedValueOnce(new Error('Transaction failed: tx_bad_seq'))
        .mockRejectedValueOnce(new Error('Network down'));

      await queue.enqueue({ signedXdr: SAMPLE_XDR, network: 'testnet' });
      await queue.enqueue({ signedXdr: SAMPLE_XDR + '2', network: 'testnet' });

      const result = await queue.broadcastAll(submit);

      expect(result.needsResign).toBe(1);
      expect(result.failed).toBe(1);
      expect(result.broadcast).toBe(0);
    });
  });

  describe('error recovery via re-sign', () => {
    it('allows replacing a needs-resign XDR and re-broadcasting', async () => {
      const badSeqSubmit: SubmitFunction = vi
        .fn()
        .mockRejectedValue(new Error('Transaction failed: tx_bad_seq'));
      const successSubmit: SubmitFunction = vi.fn().mockResolvedValue('recovered-hash');

      const record = await queue.enqueue({ signedXdr: SAMPLE_XDR, network: 'testnet' });
      const failed = await queue.broadcast(record.id, badSeqSubmit);
      expect(failed.status).toBe('needs-resign');

      // Re-sign: reset to pending with a fresh XDR, then broadcast.
      const reset = await queue.updateStatus(record.id, 'pending', {
        signedXdr: SAMPLE_XDR + '-RESIGNED',
        error: undefined,
        errorCode: undefined,
      });
      const recovered = await queue.broadcast(reset.id, successSubmit);

      expect(recovered.status).toBe('broadcast');
      expect(recovered.transactionHash).toBe('recovered-hash');
      expect(recovered.signedXdr).toBe(SAMPLE_XDR + '-RESIGNED');
    });
  });
});

describe('isBadSeqError', () => {
  it('detects tx_bad_seq in an Error', () => {
    expect(isBadSeqError(new Error('Transaction failed: tx_bad_seq'))).toBe(true);
  });

  it('detects bad_seq variants', () => {
    expect(isBadSeqError(new Error('bad_seq'))).toBe(true);
  });

  it('returns false for unrelated errors', () => {
    expect(isBadSeqError(new Error('Network down'))).toBe(false);
    expect(isBadSeqError(null)).toBe(false);
    expect(isBadSeqError(undefined)).toBe(false);
  });
});
