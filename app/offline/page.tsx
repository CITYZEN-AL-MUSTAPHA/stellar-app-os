'use client';

import { useState } from 'react';
import { Text } from '@/components/atoms/Text';
import { Button } from '@/components/atoms/Button';
import { Badge } from '@/components/atoms/Badge';
import {
  Card,
  CardHeader,
  CardTitle,
  CardDescription,
  CardContent,
} from '@/components/molecules/Card';
import { useOfflineTransactionQueue } from '@/hooks/useOfflineTransactionQueue';
import type { OfflineQueuedTransaction } from '@/lib/stellar/offline-queue';

type BadgeVariant = 'default' | 'secondary' | 'success' | 'destructive' | 'outline' | 'accent';

const STATUS_LABELS: Record<
  OfflineQueuedTransaction['status'],
  { label: string; variant: BadgeVariant }
> = {
  pending: { label: 'Pending Broadcast', variant: 'secondary' },
  broadcasting: { label: 'Broadcasting…', variant: 'default' },
  broadcast: { label: 'Broadcast', variant: 'success' },
  failed: { label: 'Failed', variant: 'destructive' },
  'needs-resign': { label: 'Needs Re-sign', variant: 'accent' },
  cancelled: { label: 'Cancelled', variant: 'outline' },
};

function formatTime(timestamp: number): string {
  try {
    return new Date(timestamp).toLocaleString();
  } catch {
    return String(timestamp);
  }
}

function TransactionRow({
  tx,
  onRetry,
  onCancel,
  onReSign,
}: {
  tx: OfflineQueuedTransaction;
  onRetry: (id: string) => void;
  onCancel: (id: string) => void;
  onReSign: (id: string) => void;
}) {
  const status = STATUS_LABELS[tx.status];
  const isRetryable = tx.status === 'pending' || tx.status === 'failed';
  const needsResign = tx.status === 'needs-resign';
  const canCancel =
    tx.status === 'pending' || tx.status === 'failed' || tx.status === 'needs-resign';

  return (
    <div className="flex flex-col gap-3 rounded-lg border border-white/10 bg-white/5 p-4">
      <div className="flex items-center justify-between gap-2">
        <div className="flex items-center gap-2">
          <Badge variant={status.variant}>{status.label}</Badge>
          <span className="text-xs text-white/50">{tx.network}</span>
          {tx.transactionHash && (
            <span className="text-xs text-white/40">hash: {tx.transactionHash.slice(0, 12)}…</span>
          )}
        </div>
        <span className="text-xs text-white/40">{formatTime(tx.createdAt)}</span>
      </div>

      {tx.error && (
        <p className="text-xs text-red-300">
          {tx.errorCode === 'tx_bad_seq'
            ? 'Sequence number expired (tx_bad_seq). Re-sign to retry.'
            : tx.error}
        </p>
      )}

      <div className="flex flex-wrap gap-2">
        {isRetryable && (
          <Button size="sm" onClick={() => onRetry(tx.id)}>
            Retry
          </Button>
        )}
        {needsResign && (
          <Button size="sm" stellar="accent" onClick={() => onReSign(tx.id)}>
            Re-sign &amp; Retry
          </Button>
        )}
        {canCancel && (
          <Button size="sm" variant="outline" onClick={() => onCancel(tx.id)}>
            Cancel
          </Button>
        )}
      </div>
    </div>
  );
}

export default function OfflinePage() {
  const { queue, isOnline, isBroadcasting, retry, cancel, reSign, broadcastAll } =
    useOfflineTransactionQueue();
  const [resigningId, setResigningId] = useState<string | null>(null);
  const [resignXdr, setResignXdr] = useState('');

  const handleReSign = (id: string) => {
    setResigningId(id);
    setResignXdr('');
  };

  const submitResign = async () => {
    if (!resigningId || !resignXdr.trim()) return;
    await reSign(resigningId, resignXdr.trim());
    setResigningId(null);
    setResignXdr('');
  };

  const active = queue.filter((tx) => tx.status !== 'cancelled' && tx.status !== 'broadcast');
  const sorted = [...active].sort((a, b) => a.createdAt - b.createdAt);

  return (
    <div className="flex min-h-screen flex-col items-center gap-8 p-8 bg-stellar-navy">
      <Card className="w-full max-w-2xl">
        <CardHeader className="text-center">
          <div className="mx-auto mb-4 flex h-16 w-16 items-center justify-center rounded-full bg-stellar-blue/10">
            <svg
              className="h-8 w-8 text-stellar-blue"
              fill="none"
              stroke="currentColor"
              viewBox="0 0 24 24"
              xmlns="http://www.w3.org/2000/svg"
              aria-hidden="true"
            >
              <path
                strokeLinecap="round"
                strokeLinejoin="round"
                strokeWidth={2}
                d="M18.364 5.636a9 9 0 010 12.728m0 0l-2.829-2.829m2.829 2.829L21 21M15.536 8.464a5 5 0 010 7.072m0 0l-2.829-2.829m-4.243 2.829a4.978 4.978 0 01-1.414-2.83m-1.414 5.658a9 9 0 01-2.167-9.238m7.824 2.167a1 1 0 111.414 1.414m-1.414-1.414L3 3m8.293 8.293l1.414 1.414"
              />
            </svg>
          </div>
          <CardTitle>You&apos;re {isOnline ? 'Online' : 'Offline'}</CardTitle>
          <CardDescription>
            {isOnline
              ? 'You are connected. Pending transactions can be broadcast.'
              : 'No internet connection detected. Signed transactions are queued and will broadcast once you reconnect.'}
          </CardDescription>
        </CardHeader>
        <CardContent className="flex flex-col gap-4">
          <Text variant="muted" className="text-sm text-center">
            FarmCredit works offline with cached data. Connect to the internet to access the latest
            information and perform transactions.
          </Text>

          {sorted.length > 0 && (
            <div className="flex flex-col gap-3">
              <div className="flex items-center justify-between">
                <Text className="text-sm font-medium">Pending Transactions ({sorted.length})</Text>
                <Button size="sm" onClick={broadcastAll} disabled={!isOnline || isBroadcasting}>
                  {isBroadcasting ? 'Broadcasting…' : 'Broadcast All'}
                </Button>
              </div>
              {sorted.map((tx) => (
                <TransactionRow
                  key={tx.id}
                  tx={tx}
                  onRetry={retry}
                  onCancel={cancel}
                  onReSign={handleReSign}
                />
              ))}
            </div>
          )}

          {resigningId && (
            <div className="flex flex-col gap-2 rounded-lg border border-stellar-purple/30 bg-stellar-purple/5 p-4">
              <Text className="text-sm font-medium text-stellar-purple">
                Re-sign transaction (tx_bad_seq)
              </Text>
              <Text variant="muted" className="text-xs">
                The sequence number has expired. Paste the newly signed XDR below re-broadcast.
              </Text>
              <textarea
                className="min-h-[80px] rounded border border-white/10 bg-black/30 p-2 text-xs text-white"
                placeholder="Paste signed XDR…"
                value={resignXdr}
                onChange={(e) => setResignXdr(e.target.value)}
              />
              <div className="flex gap-2">
                <Button
                  size="sm"
                  stellar="accent"
                  onClick={submitResign}
                  disabled={!resignXdr.trim()}
                >
                  Submit &amp; Broadcast
                </Button>
                <Button size="sm" variant="outline" onClick={() => setResigningId(null)}>
                  Cancel
                </Button>
              </div>
            </div>
          )}

          <div className="flex gap-2">
            <Button
              variant="default"
              size="lg"
              className="flex-1"
              onClick={() => window.location.reload()}
            >
              Try Again
            </Button>
            <Button
              variant="outline"
              size="lg"
              className="flex-1"
              onClick={() => (window.location.href = '/')}
            >
              Go to Home
            </Button>
          </div>
        </CardContent>
      </Card>
    </div>
  );
}
