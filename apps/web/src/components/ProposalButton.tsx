/**
 * Opens the A3 proposal for a quotation, in landscape or portrait. The last choice is remembered on this device.
 */
import { FileDown } from 'lucide-react';
import { useState } from 'react';
import { openPdf } from '../lib/api';
import { Button } from './ui';

type Layout = 'landscape' | 'portrait';
const KEY = 'proposalLayout';

export function ProposalButton({ quotationId, label = 'Proposal (A3)' }: { quotationId: string; label?: string }) {
  const [layout, setLayout] = useState<Layout>(() => (localStorage.getItem(KEY) === 'portrait' ? 'portrait' : 'landscape'));
  const pick = (v: Layout) => { setLayout(v); localStorage.setItem(KEY, v); };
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
