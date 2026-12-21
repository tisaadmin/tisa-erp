/**
 * Opens the A4 proposal for a quotation, in landscape or portrait. Starts from the layout in Settings → Quote Generator;
 * a different choice made here is remembered on this device.
 */
import { FileDown } from 'lucide-react';
import { useState } from 'react';
import { openPdf } from '../lib/api';
import { useGet } from '../lib/hooks';
import { Button } from './ui';

type Layout = 'landscape' | 'portrait';
const KEY = 'proposalLayout';

export function ProposalButton({ quotationId, label = 'Proposal (A4)' }: { quotationId: string; label?: string }) {
  const cfg = useGet<{ defaults: { layout: Layout } }>('/settings/quote-generator');
  const saved = localStorage.getItem(KEY);
  const [picked, setPicked] = useState<Layout | null>(saved === 'portrait' || saved === 'landscape' ? saved : null);
  const layout: Layout = picked ?? cfg.data?.defaults.layout ?? 'landscape';
  const pick = (v: Layout) => { setPicked(v); localStorage.setItem(KEY, v); };
  return (
    <div className="inline-flex items-stretch">
      <Button className="rounded-r-none" icon={<FileDown className="size-4" />} onClick={() => openPdf(`/quotations/${quotationId}/proposal?layout=${layout}`)}>{label}</Button>
      <select
        aria-label="Proposal orientation"
        title="Proposal orientation"
        className="-ml-px rounded-r-md border border-slate-300 bg-white px-2 text-sm text-slate-700 focus:outline-none focus:ring-2 focus:ring-orange-300"
        value={layout}
        onChange={(e) => pick(e.target.value as Layout)}
      >
        <option value="landscape">Landscape</option>
        <option value="portrait">Portrait</option>
      </select>
    </div>
  );
}
